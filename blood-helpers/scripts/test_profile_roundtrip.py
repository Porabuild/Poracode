"""Switch a disposable profile between Rust and Blood twice, starting once on each backend."""
from __future__ import annotations

import argparse
import base64
import json
from pathlib import Path
import secrets
import shutil
import subprocess as sp
import sys

from executor import ROOT_ID, identity, service, unpack
from hostdb_cases_schedules import SCHEDULES, WATCH, WATCHES, task
from hostdb_fixtures import AT
from hostdb_writes_journal import out_, units
from lab import (BIN, ROOT, RUST, WINDOWS, compact, digest, executable, finish_input,
                 disposable, identical, isolated, line, require, running, supported)
from rpc import Client
from verify_credstore import invoke
from verify_execd import launch, stable_rows
from verify_git_helper import batch, exec_cmd, repo

sys.path.append(str(ROOT / "hostd/scripts"))
from diff_common import http_req


def host_session(images, profile, env, previous, archive_days, project, saved, failures):
    """Stop the owner before handing the database to the standalone writer."""
    args = [images["hostd"], "--serve", "--root", profile, "--host", "127.0.0.1",
            "--port", "0", "--mint-pairing-token", "--exit-on-stdin-eof"]
    for slot in ("credstore", "execd", "mcp-relay", "hostdb-writer"):
        args.extend(["--" + slot, images[slot]])
    with running(args, profile.parent, env) as child:
        ready = json.loads(line(child.stdout, timeout=45))
        require(ready["type"] == "ready" and ready["host"] == "127.0.0.1", "unexpected owner")
        backend = env["PORACODE_HELPER_BACKEND"]
        identical("host backend", backend, ready["experimentalRuntime"]["activeBackend"])
        client = Client(ready)

        if previous is None:
            linked = project.parent / "linked"
            git_command(images["git-helper"], project, env, "worktree", "add", "-qb", "topic", str(linked))
            location = dict(kind="windows" if WINDOWS else "posix", path=str(project))
            item = dict(id="p1", name="Fixture 🦊", createdAt=AT, location=location)
            thread = dict(id="t1", title="Review", projectId="p1", agentKind="claude",
                          config={"model": "fixture"}, status="inactive", attention="none",
                          presentationMode="terminal", worktreePath=str(linked), worktreeBranch="topic",
                          createdAt=AT, updatedAt=AT)
            for name, value in (("project", item), ("thread", thread)):
                response = client.post(f"/api/v1/{name}s", {name: value})
                identical("host-created " + name, value["id"], response[name]["id"])

        def api(path, body=None):
            headers = {"authorization": "Bearer " + client.token, "content-type": "application/json"}
            if path == "/api/settings" and body is None:
                headers["x-poracode-protocol-version"] = "17"
            status, _, data = http_req(ready["host"], ready["port"], "GET" if body is None else "PUT",
                                       path, headers=headers, body=body)
            require(status == 200, f"{path} HTTP {status}")
            return json.loads(data)

        require(any(item["id"] == "p1" and item["name"] == "Fixture 🦊"
                    for item in api("/api/projects")["projects"]), "project absent from host")
        if saved:
            rows, _ = saved
            thread, = api("/api/threads")["threads"]
            identical("host thread", ("t1", "Review", "p1"), (thread["id"], thread["title"], thread["projectId"]))
            transcript = api("/api/threads/t1/history")["terminalScrollback"]
            expected = base64.b64decode(rows[3]["utf16le"], validate=True)
            observed = transcript.encode("utf-16-le")
            if expected != observed:
                failures.append(f"{backend} host history returned {len(observed)} of {len(expected)} UTF-16 bytes")
            turns = api("/api/threads/t1/history/turns")["turns"]
            identical("host turns", rows[2], [{k: t[k] for k in ("startedAt", "endedAt", "anchorItemId")}
                                                for t in turns])
            identical("host schedules", rows[4], api("/api/schedules")["schedules"])
            watch, = api("/api/pr-watches")["prWatches"]
            identical("host watch", rows[5][0]["last_check_key"], watch["lastCheckKey"])

        def settings():
            response = api("/api/settings")
            # This read-only overlay describes the current process, not the saved profile.
            runtime = response["settings"].pop("experimentalRuntime", None)
            if runtime is not None:
                identical("reported backend", backend, runtime["activeBackend"])
            identical("settings revision", response["version"], response["settingsVersion"])
            return response

        current = settings()
        # The revision is local to the owner. Rust starts its sequence at
        # zero even on a populated profile. Compare the document across owners.
        settings_file = profile / "settings.json"
        if previous:
            view, document = previous
            require(current["settings"] == view, "settings API changed across owners")
            require(json.loads(settings_file.read_bytes()) == document, "saved settings changed across owners")
        if archive_days:
            version = current["version"]
            api("/api/settings", compact(dict(settings={"autoArchiveDoneAfterDays": archive_days}, expectedVersion=version)))
            current = settings()
            require(current["version"] == version + 1 and current["settings"]["autoArchiveDoneAfterDays"] == archive_days,
                    "settings update lost")
        finish_input(child, timeout=20)
        require(child.returncode == 0, "hostd shutdown failed")
    require((profile / "state.sqlite").is_file(), "host did not create its database")
    return current["settings"], json.loads(settings_file.read_bytes())


def writer(binary, profile, env, requests):
    data = b"".join(compact(dict(id=i, op=op, params=params)) + b"\n"
                    for i, (op, params) in enumerate(requests))
    with running([binary, "--batch", "--database", profile / "state.sqlite"], profile, env) as child:
        stdout, stderr = child.communicate(input=data, timeout=30)
        require(child.returncode == 0 and not stderr, "writer failed")
    replies = [json.loads(row) for row in stdout.splitlines()]
    identical("writer response count", len(requests), len(replies))
    for i, reply in enumerate(replies):
        require(reply["id"] == i and reply["ok"], f"writer refused {requests[i][0]}")
    return [reply["result"] for reply in replies]


def git_command(binary, path, env, *args):
    request = exec_cmd(1, env, "git", *args, cwd=str(path))
    (reply,), _ = batch(binary, "--exec-v1", path, env, [request])
    require(reply["ok"], "git-helper failed: " + args[0])
    return reply["stdout"].strip()


OUTPUT = {"rust": "Rust 🦊", "blood": "Blood ✓"}


def drain_pty(peer, execution, marker):
    # ConPTY can wrap the child bytes in terminal initialization sequences.
    output = bytearray()
    for frame in peer.until("retired"):
        if frame["type"] != "output":
            continue
        identical("PTY generation", execution["executionGenerationId"], frame["executionGenerationId"])
        identical("PTY fromByte", len(output), frame["fromByte"])
        output.extend(unpack(frame["data"]))
        identical("PTY toByte", len(output), frame["toByte"])
    require(marker in output, "PTY marker missing")
    if not WINDOWS:
        identical("POSIX PTY bytes", marker, output)
    return bytes(output)


def snapshot(images, profile, env, project, keys, outputs):
    rows = writer(images["hostdb-writer"], profile, env, [
        ("read_project", {"id": "p1"}), ("read_thread", {"id": "t1"}),
        ("read_completed_turns", {"threadId": "t1"}), ("read_terminal_baseline", {"threadId": "t1"}),
        SCHEDULES, WATCHES, *[
            ("read_terminal_recovery", dict(threadId="t1", executionGenerationId=identity(i)["executionGenerationId"]))
            for i in range(1, len(keys) + 1)]])
    for i, recovery in enumerate(rows[6:], 1):
        identical("terminal commit", dict(rootId=ROOT_ID, streamGenerationId=identity(i)["streamGenerationId"],
                  highWaterByte=len(outputs[i - 1])), recovery["ledger"])
        identical("recovered transcript", rows[3]["utf16le"], recovery["utf16le"])
    worktree = Path(rows[1]["worktreePath"])
    require(worktree == project.parent / "linked" and worktree.is_dir(), "missing linked worktree")
    for record, key in keys.items():
        reply = invoke(images["credstore"], profile, env,
                       dict(op="unseal", service="fixture-roundtrip", recordId=record))
        require(reply == {"ok": True, "keyBase64": key}, "credential did not survive switch")
    return rows, git_command(images["git-helper"], worktree, env, "status", "--porcelain=v2", "--branch")


def mutate(images, profile, env, project, keys, epoch, execution, outputs, backend):
    linked = project.parent / "linked"
    label = backend.capitalize()
    if epoch == 2:
        (linked / "review.txt").write_text(OUTPUT[backend] + "\n", encoding="utf-8")
        git_command(images["git-helper"], linked, env, "add", "review.txt")
    key = base64.b64encode(secrets.token_bytes(32)).decode()
    reply = invoke(images["credstore"], profile, env, dict(op="seal", service="fixture-roundtrip",
                   recordId=label, keyBase64=key, createIfAbsent=True))
    require(reply == {"ok": True, "created": True}, "credential creation failed")
    keys[label] = key
    start, end = [f"2026-01-0{epoch}T12:00:0{i}.000Z" for i in (0, 1)]
    expected = b"".join(outputs).decode()
    # The PTY has retired. Persist a stopped thread and a disabled watch
    # without an active worker, just as a clean shutdown would leave them.
    ops = [
        ("persist_thread_state", dict(threadId="t1", status="working", attention="none", now=start)),
        ("persist_thread_state", dict(threadId="t1", status="inactive", attention="none", now=end)),
        ("upsert_schedule", dict(task=task(name=label, enabled=False))),
        ("upsert_pr_watch", dict(watch=dict(WATCH, worktreePath=str(linked), watchEnabled=False, activeThreadId=None,
                                             headBranch="topic", lastCheckKey=label))),
        out_(outputs[-1].decode(), units(expected), streamCommit=dict(
             rootId=ROOT_ID, scopeKey="t1", executionGenerationId=execution["executionGenerationId"],
             streamGenerationId=execution["streamGenerationId"], highWaterByte=len(outputs[-1]), committedAt=end))]
    writer(images["hostdb-writer"], profile, env, ops)
    result = snapshot(images, profile, env, project, keys, outputs)
    rows, status = result
    saved, thread, turns, terminal, schedules, watches = rows[:6]
    require(saved["name"] == "Fixture 🦊" and thread["title"] == "Review" and "branch.head topic" in status,
            "project or worktree missing")
    require(thread["status"] == "inactive" and watches[0]["active_thread_id"] is None,
            "stopped profile still references an active worker")
    if epoch == 2:
        identical("staged blob", OUTPUT[backend], git_command(images["git-helper"], linked, env, "show", ":review.txt"))
    identical("completed turns", [dict(startedAt=f"2026-01-0{i}T12:00:00.000Z",
                                       endedAt=f"2026-01-0{i}T12:00:01.000Z", anchorItemId=None)
                                   for i in range(1, epoch + 1)], turns)
    require(schedules[0]["name"] == watches[0]["last_check_key"] == label, "automation mutation lost")
    identical("PTY scrollback", expected.encode("utf-16-le"), base64.b64decode(terminal["utf16le"], validate=True))
    identical("PTY cursors", (0, units(expected)), (terminal["fromCursor"], terminal["toCursor"]))
    return result


def roundtrip(stacks, order, root, env):
    profile = root / "profile.host-v1"
    settings = saved = store = None
    keys = {}
    outputs = []
    failures = []
    with repo() as (_, git_env, project):
        env["GIT_CEILING_DIRECTORIES"] = git_env["GIT_CEILING_DIRECTORIES"]
        for epoch, (backend, archive_days) in enumerate(zip(order, (7, 14, None), strict=True), 1):
            images = stacks[backend]
            launch_env = dict(env, PORACODE_HELPER_BACKEND=backend)
            settings = host_session(images, profile, launch_env, settings, archive_days, project, saved, failures)
            if saved:
                identical("profile after restart", saved, snapshot(images, profile, env, project, keys, outputs))
            with service(images["execd"], profile / "roundtrip-custody", env, 6, create=epoch == 1) as owner:
                if store:
                    identical("executor store", store, owner.ready["executorStoreId"])
                store = owner.ready["executorStoreId"]
                peer = owner.connect(epoch=epoch)
                rows = stable_rows(peer.open())
                expected = [identity(i)["executionGenerationId"] for i in range(1, epoch)]
                identical("retired inventory", expected, [row["executionGenerationId"] for row in rows])
                require(all(row["state"] == "retired" and row["scopeKey"] == "t1" for row in rows),
                        "incomplete custody inventory")
                if archive_days:
                    data = OUTPUT[backend].encode()
                    execution, _ = launch(peer, project, env, "once", data.hex(), transport="pty", key="t1", seq=epoch)
                    outputs.append(drain_pty(peer, execution, data))
                    saved = mutate(images, profile, env, project, keys, epoch, execution, outputs, backend)
                    peer.send("output-ack", execution, committedHighWaterByte=len(outputs[-1]))
                peer.shutdown()
            print(f"Owner {epoch}: verified {len(keys)} stored turn(s) and vault record(s)", flush=True)
    require(not failures, ", ".join(failures))
    print(" -> ".join(order), "profile passed")


def plans(hosts, resources, env):
    results = []
    for host in hosts:
        output = sp.check_output([host, "--helper-plan-v1", resources], cwd=resources, env=env, timeout=20)
        result = json.loads(output)
        status = result["status"]
        results.append((status["activeBackend"], status.get("failedHelper"), status.get("fallbackReason"),
                        {slot: Path(path) for slot, path in result["paths"].items()}))
    identical("host resolver decisions", *results)
    return results[0]


def check_fallback(stage, root, env, rust, blood):
    """Corrupt only disposable copies. Exercise each path selected by both real resolvers."""
    resources = root / "resources"
    candidate = resources / "blood-helpers"
    require(not root.is_relative_to(stage) and (stage / "execd/manifest.json").is_file(), "invalid resource set")
    require(not any(p.is_symlink() for p in stage.rglob("*")), "linked resource in candidate set")
    shutil.copytree(stage, candidate)
    for helper in ("hostd", "hostdb-writer"):
        path, = (candidate / helper).glob("*/" + blood[helper].name)
        blood[helper] = path
    hosts = [rust["hostd"], blood["hostd"]]
    active = plans(hosts, resources, env)
    identical("healthy package", ("blood", None, None), active[:3])
    paths = active[3]
    slots = {"relay" if h == "relay-server" else h: h for h in supported()
             if h not in ("poracode-cli", "hostdb-writer")}
    identical("all selectable programs", set(slots), set(paths))
    fallback = {}
    for slot, path in paths.items():
        relative = path.resolve(strict=True).relative_to(candidate.resolve(strict=True))
        target = resources / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(rust[slots[slot]], target)
        fallback[slot] = target
        blood[slots[slot]] = path
    for slot, path in paths.items():
        original = path.read_bytes()
        try:
            path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
            identical("fail closed on " + slot, ("rust", slot, "invalid", fallback), plans(hosts, resources, env))
        finally:
            path.write_bytes(original)
    identical("restored package", active, plans(hosts, resources, env))
    for slot, path in fallback.items():
        rust[slots[slot]] = path
    print(f"Both owners fell back to Rust for each of {len(paths)} damaged helpers", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--resources", type=Path, required=True, help="staged Blood helper resource directory")
    args = parser.parse_args()
    require(__debug__, "assertions are required")
    helpers = [h for h in (*supported(), "hostd") if h != "poracode-cli"]
    rust, blood = [{h: executable(folder, h) for h in helpers} for folder in (RUST, BIN)]
    scratch = ROOT.parent / "tmp"
    scratch.mkdir(exist_ok=True)
    with disposable(scratch, "roundtrip-") as root:
        env = isolated(root)
        env.update(CFFIXED_USER_HOME=env["HOME"], ZDOTDIR=env["HOME"])
        check_fallback(args.resources.resolve(strict=True), root, env, rust, blood)
        for helper in helpers:
            require(digest(rust[helper]) != digest(blood[helper]), "identical arms: " + helper)
        stacks = {"rust": rust, "blood": blood}
        failures = []
        for order in (("rust", "blood", "rust"), ("blood", "rust", "blood")):
            try:
                with disposable(scratch, "profile-") as home:
                    private = isolated(home)
                    private.update(CFFIXED_USER_HOME=private["HOME"], ZDOTDIR=private["HOME"],
                                   PORACODE_HELPER_RESOURCES=str(root / "resources"))
                    roundtrip(stacks, order, home, private)
            except Exception as error:
                error.add_note(" -> ".join(order))
                failures.append(error)
        if failures:
            raise ExceptionGroup("profile handoff failed", failures)


if __name__ == "__main__":
    main()
