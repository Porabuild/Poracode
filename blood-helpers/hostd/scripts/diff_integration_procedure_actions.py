"""Live workspace actions, journal replay, environment CAS and v19 events."""
from __future__ import annotations

import argparse
import json
import os
import re
import socket
import sqlite3
import subprocess
import sys
import tempfile
import traceback
import uuid
from contextlib import closing
from pathlib import Path

from diff_bridge_fixtures import fixture_agent, wait_for
from diff_common import ipc_recv, ipc_send
from diff_integration_phase6_live import host
from diff_integration_workspace import procedure

ROOT = Path(__file__).resolve().parents[3]


def inventory():
    ir = json.loads((ROOT / "protocol/remote/v3/generated/ir.json").read_text())
    rust = (ROOT / "native/hostd/src/http_v3/workspace.rs").read_text().split("fn remote_procedure_scope(")[1].split("\n}")[0]
    blood = (ROOT / "blood-helpers/hostd/http_v3/git_call.blood").read_text().split("\n}")[0]

    def scopes(source):
        result = {}
        for arm in source.split("=>")[:-1]:
            names = re.findall(r'"(\w+)"', arm)
            tail = source.split(arm + "=>", 1)[1]
            scope = re.match(r'\s*(?:Some\()?"([a-z:]+)"', tail)
            if scope:
                result.update(dict.fromkeys(names, scope[1]))
        return result

    reference, routes = scopes(rust), scopes(blood)
    names = {p["name"] for p in ir["procedures"]}
    assert names == set(reference), names ^ set(reference)
    for name in names & routes.keys():
        assert reference[name] == routes[name], (name, reference[name], routes[name])
    print(f"{len(names)} IR procedures, {len(names & routes.keys())} matching Blood scopes")
    print("Outside dispatcher:", " ".join(sorted(names - routes.keys())))
    hostd = ROOT / "blood-helpers/hostd"
    cli = (hostd / "core/cli_flags.blood").read_text().split("fn known_submode(")[1]
    submodes = set(re.findall(r'"(--[a-z0-9-]+)"', cli))
    main = (ROOT / "native/hostd/src/main.rs").read_text().split("#[cfg(test)]")[0]
    assert all(f'"{flag}"' in main for flag in submodes)
    entry = "".join((hostd / "bin" / f).read_text() for f in ["entry.blood", "ssh_cli.blood"])
    missing = [flag for flag in sorted(submodes) if f'"{flag}"' not in entry]
    print(f"{len(submodes)} recognized submodes, {len(missing)} absent from dispatch:", " ".join(missing))


def git(repo, *args, check=True):
    return subprocess.run(["git", *args], cwd=repo, check=check, capture_output=True, text=True,
                          env={"PATH": os.environ["PATH"], "HOME": str(repo.parent),
                               "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})


def configure(repo):
    git(repo, "config", "user.name", "Fixture")
    git(repo, "config", "user.email", "fixture@example.invalid")


def actions(binary):
    with host(binary) as (c, project, root):
        loc = dict(projectLocation=project["location"])
        repo = Path(project["location"]["path"])
        configure(repo)
        file = repo / "untracked.txt"
        procedure(c, "gitCommit", dict(loc, message="all", addAll=True))
        assert git(repo, "log", "-1", "--format=%s").stdout.strip() == "all"
        file.write_text("second")
        git(repo, "add", file.name)
        file.write_text("third")
        batch = procedure(c, "getGitDiffBatch", loc)
        assert "+second" in batch["staged"][file.name] and "+third" in batch["unstaged"][file.name]
        procedure(c, "gitRevert", dict(loc, filePath=file.name))
        assert file.read_text() == "second" and git(repo, "show", ":" + file.name).stdout == "second"
        spare = repo / "untracked [1].txt"
        spare.write_text("discard")
        procedure(c, "gitRevert", dict(loc, filePath=spare.name))
        assert not spare.exists()
        new = procedure(c, "gitSwitchBranch", dict(loc, branch="other", createNew=True))
        assert new["created"] and new["branch"] == "other"
        git(repo, "commit", "-qm", "other")
        procedure(c, "gitSwitchBranch", dict(loc, branch="main"))
        file.write_text("conflict")
        git(repo, "commit", "-qam", "main")
        assert git(repo, "merge", "other", check=False).returncode == 1
        assert procedure(c, "gitAbortMerge", dict(worktreeLocation=project["location"])) == {}
        assert not (repo / ".git/MERGE_HEAD").exists() and file.read_text() == "conflict"
        procedure(c, "gitDeleteBranch", dict(loc, branch="other", force=True))
        assert git(repo, "branch", "--list", "other").stdout == ""
        assert procedure(c, "revertUntracked", dict(loc, filePath=file.name), 403) == "git_procedure_not_allowed"
        listing = procedure(c, "browseHostDirectory", {"path": str(repo)})
        assert any(e["name"] == file.name for e in listing["entries"])
        for method in ["getProviderUsage", "refreshProviderUsage"]:
            assert isinstance(procedure(c, method, {})["snapshots"], list)
        checkpoint(c, root, project)
        print(binary, "Git, directory, usage and checkpoint replay passed", flush=True)


def checkpoint(c, root, project, desktop_request=None):
    with closing(sqlite3.connect(root / "state.sqlite")) as db:
        db.execute("""INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                   presentation_mode, sort_order, created_at, updated_at) VALUES
                   ('t7', ?, 'Test', 'custom', '{}', 'idle', 'none', 'chat', 0,
                   '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')""", (project["id"],))
        db.execute("""INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload)
                      VALUES ('t7','u1',1,'user_message','completed','{}')""")
        db.execute("""INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload)
                      VALUES ('t7','cmd1',2,'command_execution','completed',?)""",
                   (json.dumps(dict(command="git status", exitCode=0, durationMs=12)),))
        db.commit()
    rel = "/api/threads/t7/"
    c.call(rel + "goal", {}, 400)
    result = c.call(rel + "item-presentations?notices=v1",
                    dict(version=1, items=[dict(itemId="missing", inputDigest="a"*64)]))
    assert result["items"][0]["status"] == "unavailable"
    # v1 digest includes the numeric exit code and duration in IEEE-754 form.
    command = dict(itemId="cmd1", inputDigest="9660648299525187295fcb61e1bae262f565a41c2f20e6b4bfd6a6de67b2bacc")
    result = c.call(rel + "item-presentations?notices=v1", dict(version=1, items=[command]))
    entry = result["items"][0]
    assert entry["status"] == "ready" and entry["header"]["durationMs"] == 12, entry
    assert entry["header"]["command"]["title"]["text"] == "git status"
    for key, code in (("maxBytes", "invalid_max_bytes"), ("maxDecodeBytes", "invalid_max_decode_bytes")):
        url = rel + f"item-presentations?notices=v1&{key}="
        for invalid in ("false", "-1", "0", "01", "9007199254740992"):
            rejected = c.call(url + invalid, dict(version=1, items=[command]), 400)
            assert rejected["error"]["code"] == code, rejected
        denied = c.call(url + "1", dict(version=1, items=[command]), 413)
        assert denied["error"]["code"] == "presentation_too_large", denied
    file = Path(project["location"]["path"]) / "extra"
    file.write_text("before")
    procedure(c, "createFileCheckpoint", dict(threadId="t7", checkpointItemId="u1", projectLocation=project["location"]))
    file.write_text("after")
    body = dict(operationKey=str(uuid.uuid4()), checkpointItemId="u1")
    if desktop_request:
        with closing(c.ws()) as peer:
            target = dict(body, threadId="t7", checkpointItemId=" u1 ")
            first = desktop_request("revert-checkpoint", dict(name="revertCheckpoint", payload=target))
            truncated = None
            for _ in range(32):
                notice = json.loads(peer.recv_frame()[1]).get("event", {})
                if notice.get("type") == "thread-runtime-event" and notice.get("threadId") == "t7":
                    truncated = notice["event"]
                if notice.get("type") == "remote-threads-changed" and "t7" in notice["threadIds"]:
                    break
            else:
                raise AssertionError("Missing thread invalidation")
            assert truncated == dict(type="runtime.truncated", threadId="t7", itemId="u1",
                                     removedCompletedTurnAnchors=first["removedCompletedTurnAnchors"]), truncated
    else:
        first = c.call(rel + "checkpoint-revert", body)
    assert first["filesPhase"] == "completed" and not first["replayed"], first
    assert file.read_text() == "before"
    file.write_text("later")
    replay = c.call(rel + "checkpoint-revert", body)
    assert replay["replayed"] and file.read_text() == "later", replay


def repositories(binary):
    _, kind, stub = fixture_agent()
    with host(binary, agent=(kind, stub)) as (c, _, root):
        folder = root.parent / "workspace"
        for path in [folder / "one", folder / "two", root.parent / "external"]:
            path.mkdir(parents=True)
            git(path, "init", "-qb", "main")
            configure(path)
            git(path, "commit", "-qm", "initial", "--allow-empty")
        project = c.call("/api/projects/command", dict(kind="add-existing", path=str(folder)))["project"]
        spec = dict(projectId=project["id"])
        view = procedure(c, "listProjectRepositories", dict(spec, refresh=True))
        assert view["layout"] == "folder" and [v["id"] for v in view["repositories"]] == ["one", "two"], view
        added = procedure(c, "addProjectRepository", dict(spec, path=str(root.parent / "external")))
        key = next(x["id"] for x in added["repositories"] if x["source"] == "added")
        assert key.startswith("added:")
        for name in ("one", "two"):
            script = "pwd > qa-setup" + ("; exit 17" if name == "two" else "")
            procedure(c, "updateProjectRepository", dict(spec, repositoryId=name, patch=dict(setupScript=script)))
        remaining = procedure(c, "removeProjectRepository", dict(spec, repositoryId=key))
        assert len(remaining["repositories"]) == 2 and (root.parent / "external/.git").is_dir()
        assert all(row["setupScript"].startswith("pwd") for row in remaining["repositories"])
        start = dict(**spec, kind="start", title="Fixture", agentKind=kind, config={"model": "default"},
                     presentationMode="gui", prompt="start", worktreeBranch="work",
                     repositories=[dict(repositoryId=name) for name in ("one", "two")])
        c.call(f"/api/threads/{uuid.uuid4()}/command", start)
        wait_for(lambda: len(list(root.parent.rglob("qa-setup"))) == 2)
        for marker in root.parent.rglob("qa-setup"):
            assert (marker.parent / ".git").is_file()
            assert Path(marker.read_text().strip()).resolve() == marker.parent.resolve()
        print(binary, "repository discovery, persistence and setup passed", flush=True)


def forge(binary):
    mock = ("gh", f"#!{sys.executable}\n" + r"""
import json, sys
from pathlib import Path
args = sys.argv[1:]
mark = Path(__file__).parent / "viewed"
if args[:2] == ["auth", "status"]:
    print(json.dumps({"hosts":{"github.com":[dict(login="tester", active=True, state="success")]}}))
elif args[:2] == ["auth", "token"]:
    print("fixture")
elif args[:2] == ["repo", "view"]:
    print(json.dumps(dict(nameWithOwner="acme/app", url="https://github.com/acme/app", viewerPermission="WRITE")))
elif "user" in args:
    print("tester")
elif args[:2] == ["pr", "diff"]:
    print("diff --git a/a.rs b/a.rs\n-a\n+b")
elif "graphql" in args:
    if "viewerViewedState" in str(args):
        state = "VIEWED" if mark.exists() else "UNVIEWED"
        print(json.dumps(dict(id="PR7", files=[dict(path="a.rs", viewerViewedState=state)])))
    else:
        assert "path=a.rs" in args and "id=PR7" in args
        if "unmarkFileAsViewed" in str(args):
            mark.unlink()
        else:
            assert "markFileAsViewed" in str(args)
            mark.touch()
        print("{}")
else:
    raise ValueError(args)
""")
    with tempfile.TemporaryDirectory(prefix="poracode-gh-") as tmp:
        shell = Path(tmp) / "sh"
        shell.write_text('#!/bin/sh\nexec /bin/sh -c "$4"\n')
        shell.chmod(0o700)
        with host(binary, agent=mock, extra_env={"SHELL": str(shell), "GH_CONFIG_DIR": tmp, "DIRENV_DISABLE": "1"}) as (c, project, _):
            exercise_forge(c, project)
    print(binary, "PR diff, mark, read and clear passed", flush=True)


def exercise_forge(c, project):
    git(Path(project["location"]["path"]), "remote", "add", "origin", "https://github.com/acme/app.git")
    spec = dict(projectLocation=project["location"], prNumber=7, forgeRepository="acme/app",
                forgeAccount=dict(forge="github", host="https://github.com", login="tester"))
    patch = procedure(c, "forgeGetPrDiff", spec)
    assert "-a\n+b" in patch["diff"], patch
    for method, fields, state in [
        ("forgeGetPrViewedFiles", {}, "UNVIEWED"),
        ("forgeSetPrFileViewed", dict(path="a.rs", fingerprint="VIEWED"), "VIEWED"),
        ("forgeGetPrViewedFiles", {}, "VIEWED"),
        ("forgeSetPrFileViewed", dict(path="a.rs", fingerprint=None), "UNVIEWED"),
    ]:
        result = procedure(c, method, dict(spec, **fields))
        assert result == dict(storage="forge", files=[dict(path="a.rs", fingerprint=state)]), result


def environments(binary):
    with host(binary) as (c, _, root):
        key = str(uuid.uuid4())
        item = "/api/environments/" + key
        record = dict(environmentId=key, revision=1, label="Lab", target="user@host", credentialRef="fixture-ref",
                      trust=dict(state="unknown"), runtime=dict(hash="a"*64), legacyConnectionIds=[],
                      desired="enabled", createdAt=1, updatedAt=2)
        path = root / "environments.json"
        path.write_text(json.dumps(dict(formatVersion=1, environments=[record])))
        original = path.read_bytes()
        same = c.call(item, dict(expectedRevision=1, patch=dict(label="Lab")))
        assert same["environment"]["revision"] == 1 and path.read_bytes() == original
        changed = c.call(item, dict(expectedRevision=1, patch=dict(label="New")))
        assert changed["environment"]["revision"] == 2 and "fixture-ref" not in str(changed)
        c.call(item, dict(expectedRevision=1, patch=dict(label="Stale")), 409)
        c.call(item + "/delete", dict(expectedRevision=2))
        c.call(item, None, 404)
        legacy = str(uuid.uuid4())
        legacy_path = root / "remote-environments.json"
        legacy_record = dict(id=legacy, revision=1, target="lab", label="Lab", childToken="private-token",
                             ssh=dict(host="lab", identityFile="private-path"))
        legacy_path.write_text(json.dumps(dict(formatVersion=1, environments={legacy: legacy_record})))
        public = c.call("/api/environments/" + legacy)["environment"]
        assert public["hasCredentials"] and public["ssh"] == {"host": "lab"} and "private-" not in str(public), public
        print(binary, "environment revision, redaction and deletion passed", flush=True)


def listener_close(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-loopback-") as home:
        env = dict(PATH=os.environ["PATH"], HOME=home, PORACODE_BASE_DIR=home, DO_NOT_TRACK="1")
        frame = dict(id=1, op="host.loopback.close", params=dict(id=str(uuid.uuid4())))
        result = subprocess.run([binary, "--shell-listeners-v1"], input=json.dumps(frame) + "\n",
                                capture_output=True, text=True, timeout=10, check=True, env=env)
        assert json.loads(result.stdout) == dict(id=1, ok=True, result=dict(closed=True))


def desktop(binary):
    # Interpose only in the disposable owner's PATH. The marker is created
    # inside Git, so the second request cannot win a race before work starts.
    wrapper = f"#!{sys.executable}\n" + r"""
import os, sys, time
from pathlib import Path
home = Path(__file__).parent
hold = home / "hold"
if hold.exists() and sys.argv[1] == hold.read_text():
    (home / "entered").touch()
    deadline = time.monotonic() + 8
    while hold.exists():
        if time.monotonic() >= deadline:
            sys.exit(71)
        time.sleep(.01)
os.execv("/usr/bin/git", ["git", *sys.argv[1:]])
"""
    flags = ["--desktop-ipc", "--helper-backend", "blood"]
    with host(binary, flags=flags, agent=("git", wrapper)) as (c, project, root):
        ipc = c.ready["desktopIpc"]
        with socket.create_connection((ipc["host"], ipc["port"]), timeout=8) as sock:
            hello = ipc_recv(sock)
            ipc_send(sock, {**hello, "role": "main", "token": ipc["token"]})
            events = []

            def send(op, body):
                ticket = str(uuid.uuid4())
                ipc_send(sock, dict(version=19, id=ticket, operation=op, payload=body))
                return ticket

            def receive(ticket):
                while True:
                    message = ipc_recv(sock)
                    if message.get("replyTo") == ticket:
                        assert message["ok"], message
                        return message["data"]
                    assert "replyTo" not in message, message
                    events.append(message)

            def request(op, body):
                return receive(send(op, body))

            def service(method, **payload):
                return request("call-service", dict(name=method, payload=payload))

            request("initialize", dict(baseDir=str(root), dbPath=str(root / "state.sqlite"), desktop={}, supervisor={}))
            request("start-supervisor", dict(extraEnv={}))
            c.call("/api/projects/command", dict(kind="add-existing", path=str(root / "absent")), 400)
            assert all(p["name"] != "absent" for p in c.call("/api/projects?reads=bounded-v1")["projects"])
            identity = service("getProfileIdentity")
            assert service("getProfileDevices")["currentDeviceId"] == identity["device"]["id"]
            for method in ["getProfileCoreStats", "getProfileTokenStats"]:
                result = service(method, utcOffsetMinutes=60, scope="device", window="7d")
                assert result["timezoneOffsetMinutes"] == 60 and result["device"]["id"] == identity["device"]["id"]
            changed = service("setProfileIdentity", name="Fixture", handle="fixture", avatarColor="blue")
            assert service("getProfileIdentity")["identity"]["name"] == changed["identity"]["name"] == "Fixture"
            assert c.call("/api/profile/core-stats", dict(utcOffsetMinutes=60, scope="device", window="7d"))["identity"]["name"] == "Fixture"
            def while_git_held(op, body):
                hold, entered = root.parent / "hold", root.parent / "entered"
                entered.unlink(missing_ok=True)
                hold.write_text("add" if op == "call-supervisor" else "for-each-ref")
                try:
                    pending = send(op, body)
                    wait_for(entered.exists)
                    assert service("getProfileIdentity")["device"]["id"] == identity["device"]["id"]
                    assert hold.exists()
                finally:
                    hold.unlink(missing_ok=True)
                # No further input should be required to flush the reply.
                return receive(pending)

            configure(Path(project["location"]["path"]))
            commit = dict(projectLocation=project["location"], message="ipc test", addAll=True)
            result = while_git_held("call-supervisor", dict(id=str(uuid.uuid4()), type="gitCommit", payload=commit))
            assert result["message"] == "ipc test" and result["hash"]
            checkpoint(c, root, project, while_git_held)
            # Direct desktop database truncation also has to identify the
            # target inside the event delivered to a paired subscriber.
            with closing(sqlite3.connect(root / "state.sqlite")) as db, db:
                db.execute("""INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload)
                              VALUES ('t7','later',2,'command_execution','completed','{}')""")
            with closing(c.ws()) as peer:
                target = dict(threadId="t7", itemId="u1")
                request("call-database", dict(name="dbTruncateThreadRuntimeAfter", payload=target))
                for _ in range(32):
                    notice = json.loads(peer.recv_frame()[1]).get("event", {})
                    if notice.get("type") == "thread-runtime-event" and notice.get("threadId") == "t7":
                        assert notice["event"] == dict(type="runtime.truncated", **target, removedCompletedTurnAnchors=[])
                        break
                else:
                    raise AssertionError("Missing desktop truncation event")
            for internal in ["repositorySetup", "applySavedStash", "revertUntracked", "reviewCommand"]:
                ticket = str(uuid.uuid4())
                ipc_send(sock, dict(version=19, id=ticket, operation="call-supervisor",
                                    payload=dict(id=str(uuid.uuid4()), type=internal, payload={})))
                while True:
                    message = ipc_recv(sock)
                    if message.get("replyTo") == ticket:
                        assert not message["ok"] and "Internal operation." in message["error"], message
                        break
                    events.append(message)
            service("refreshRemoteAccessPairing")
            service("getProfileIdentity")
            assert "remote-access-pairing-changed" in str(events), events
            print(binary, "desktop identity, stats, event delivery and non-blocking Git/revert passed", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rust", type=Path)
    parser.add_argument("--blood", type=Path)
    opts = parser.parse_args()
    inventory()
    failures = []
    for binary in (opts.rust, opts.blood):
        if not binary:
            continue
        cases = [actions, repositories, forge, environments, listener_close]
        if binary == opts.blood:
            cases.append(desktop)
        for case in cases:
            try:
                case(binary)
            except Exception:
                failures.append(f"{binary} {case.__name__}")
                traceback.print_exc()
    if failures:
        raise SystemExit("Failed: " + ", ".join(failures))
