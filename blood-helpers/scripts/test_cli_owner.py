"""Loopback-only CLI/owner regressions. Run with the built CLI, owner and helper directory."""
import argparse
import json
import os
from pathlib import Path
import signal
import sqlite3
from contextlib import closing
import statistics
import subprocess as sp
import sys
import tempfile
import time

AGENT = r'''
import json, os, sys, time, uuid
if "--version" in sys.argv:
    print("codex-cli 0.130.0")
    sys.exit()

def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)

thread = str(uuid.uuid4())
for line in sys.stdin:
    msg = json.loads(line)
    op = msg.get("method")
    params = msg.get("params", {})
    result = {}
    if op == "initialize":
        marker = os.path.join(os.environ["HOME"], "reject-start")
        if os.path.exists(marker):
            assert os.path.isfile(".git") and os.path.isfile("api/.git")
            with open(marker, "w") as evidence:
                evidence.write(os.getcwd())
            sys.exit(1)
        if "--acp" in sys.argv:
            result = dict(protocolVersion=1, agentCapabilities=dict(loadSession=True), authMethods=[])
        else:
            result = dict(userAgent="fixture", codexHome=os.getcwd(), platformFamily="unix", platformOs="macos")
    elif op == "session/new":
        result = dict(sessionId=thread)
    elif op == "session/prompt":
        update = dict(sessionUpdate="agent_message_chunk", content=dict(type="text", text="answer demo"))
        send(method="session/update", params=dict(sessionId=thread, update=update))
        with open(os.path.join(os.environ["HOME"], "completed"), "w") as marker:
            marker.write(str(time.monotonic_ns()))
        result = dict(stopReason="end_turn")
    elif op == "model/list":
        result = dict(data=[dict(id="default", model="default", displayName="Default", isDefault=True,
                                 hidden=False, supportedReasoningEfforts=[], defaultReasoningEffort="medium")])
    elif op == "account/read":
        result = dict(account=dict(type="apiKey"), requiresOpenaiAuth=False)
    elif op in ("thread/start", "thread/resume"):
        thread = params.get("threadId", thread)
        result = dict(thread=dict(id=thread, turns=[]))
    elif op == "turn/start":
        turn = dict(id=str(uuid.uuid4()), status="inProgress", items=[])
        item = str(uuid.uuid4())
        send(id=msg["id"], result=dict(turn=turn))
        send(method="turn/started", params=dict(threadId=thread, turn=turn))
        message = params["input"][0]["text"]
        if message.startswith("<poracode_repositories>"):
            note, message = message.split("</poracode_repositories>\n\n", 1)
            for name in ("api", "web"):
                assert f"- {name}: folder " in note and os.path.exists(os.path.join(os.getcwd(), name, ".git"))
        else:
            assert message != "multi"
        text = "answer " + message
        if message == "large":
            text = "X" * 70000 + " final"
        for i in range(0, len(text), 3000):
            send(method="item/agentMessage/delta", params=dict(threadId=thread, turnId=turn["id"],
                 itemId=item, delta=text[i:i+3000]))
        send(method="item/completed", params=dict(threadId=thread, turnId=turn["id"],
             item=dict(id=item, type="agentMessage", text=text)))
        turn["status"] = "completed"
        send(method="turn/completed", params=dict(threadId=thread, turn=turn))
        continue
    if "id" in msg:
        send(id=msg["id"], result=result)
'''


def exercise(cli, owner, helpers, serve, private=False):
    with tempfile.TemporaryDirectory(prefix="poracode-cli-admin-", dir="/tmp") as name:
        home = Path(name)
        repo = home / "project"
        repo.mkdir()
        (home / "index.html").write_text("fixture")
        agent = home / ("qwen" if private else "codex")
        agent.write_text(f"#!{sys.executable}\n" + AGENT)
        agent.chmod(0o700)
        profile = home / "profile"
        env = dict(PATH=f"{home}:/usr/bin:/bin", HOME=name, TMPDIR=name, SHELL="/bin/sh",
                   PORACODE_BASE_DIR=str(profile), PORACODE_WEB_ROOT=name, PORACODE_HOSTD_BIN=str(owner),
                   PORACODE_CREDSTORE_TEST_VAULT_DIR=str(home / "vault"), PORACODE_TELEMETRY_ENABLED="0",
                   DO_NOT_TRACK="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        env["NODE_EXTRA_CA_CERTS"] = str(home / "unavailable-test-roots.pem")
        for helper in ("execd", "hostdb-writer", "git-helper", "mcp-relay"):
            env["PORACODE_" + helper.replace("-", "_").upper() + "_BIN"] = str(helpers / ("poracode-" + helper))

        def call(*args, expected=0):
            p = sp.run([cli, *args], env=env, cwd=repo, capture_output=True, timeout=40, text=True)
            assert p.returncode == expected, (args, p.returncode, p.stdout[:500], p.stderr[:500])
            return p.stdout

        target = ["--provider", agent.name, "--directory", str(repo)]
        flags = [*target, "--model", "default", "--approval-policy", "on-request", "--sandbox", "read-only"]
        if private:
            start = time.monotonic_ns()
            text = call("run", "--standalone", *target, "--model", "default", "demo")
            end = time.monotonic_ns()
            assert text == "answer demo\n", text[:100]
            return (end - start) / 1e6, (end - int((home / "completed").read_text())) / 1e6

        server = sp.Popen([serve, "serve", "--no-open", "--host", "127.0.0.1", "--port", "0",
                           "--", "--exit-on-stdin-eof"], env=env, cwd=repo, stdin=sp.PIPE,
                          stdout=sp.DEVNULL, stderr=sp.PIPE, start_new_session=True)
        try:
            until = time.monotonic() + 15
            while not (home / "profile.host-v1/host-control.json").exists():
                assert server.poll() is None, server.stderr.read()[:400]
                assert time.monotonic() < until, "no discovery record"
                time.sleep(.005)
            assert json.loads(call("--data-dir", str(profile.resolve()), "projects", "list", "--json"))["scope"] == "persisted-profile"
            project = json.loads(call("projects", "add", str(repo), "--json"))["project"]
            again = json.loads(call("projects", "add", str(repo.resolve()), "--json"))
            assert not again["created"] and again["project"]["id"] == project["id"]
            for args in (["auth", "list"], ["providers", "list", "--refresh"], ["auth", "methods", agent.name],
                         ["plugins", "list"], ["plugins", "catalogs", "list"]):
                assert json.loads(call(*args, "--json"))
            if serve == cli:
                cache = home / "profile.host-v1/cache/acp-registry.json"
                cache.parent.mkdir(exist_ok=True)
                cache.write_text(json.dumps({"agents": [{"id": "test", "name": "Fixture", "environment": "private"}]}))
                catalog = json.loads(call("providers", "catalog", "--json"))
                assert catalog == {"agents": [{"id": "test", "name": "Fixture", "description": ""}]}, catalog
            failure = json.loads(call("auth", "accounts", agent.name, "--json", expected=1))
            assert "does not support credential management" in failure["error"], failure
            options = json.loads(call("run", "--options", *target, "--format", "json"))
            assert options["scope"] == "controlled-run-options" and options["projectId"] == project["id"]
            assert options["models"][0]["id"] == "default"
            assert "read-only" in [mode["id"] for mode in options["sandboxModes"]]
            assert "on-request" in [policy["id"] for policy in options["approvalPolicies"]]
            print("inventory and run options passed", flush=True)
            events = [json.loads(row) for row in call("-p", "demo", *flags, "--format", "json").splitlines()]
            assert events[-1]["state"] == "completed" and events[-1]["historyCommitted"] and events[-1]["retirementConfirmed"]
            assert all(e["formatVersion"] == 2 for e in events)
            assert "".join(e["text"] for e in events if e["type"] == "text.delta") == "answer demo"
            tid = events[-1]["threadId"]
            assert json.loads(call("sessions", "inspect", tid, "--json"))["session"]["title"] == "demo"
            assert call("run", "--session", tid, "again") == "answer again\n"
            for change in ("stop", "done", "archive"):
                assert json.loads(call("sessions", change, tid, "--yes", "--json"))
            assert call("run", *flags, "large") == "X" * 70000 + " final\n"
            sessions = json.loads(call("sessions", "list", "--json"))["sessions"]
            tid = next(s["id"] for s in sessions if s["title"] == "large")
            dest = home / "history.json"
            export = ["sessions", "export", tid, "--output"]
            call(*export, str(home / "missing/out"), expected=1)
            with sp.Popen([cli, *export, "-"], env=env, cwd=repo, stdout=sp.PIPE, stderr=sp.PIPE) as sink:
                sink.stdout.close()
                assert sink.wait(timeout=10) == 1
                assert b"cleanup could not" not in sink.stderr.read()
            call(*export, str(dest))
            data = dest.read_text()
            assert len(data) > 65536 and "X final" in data and json.loads(data)["session"]["title"] == "large"
            assert json.loads(call(*export, "-"))["session"]["title"] == "large"
            print("prompt, retirement, export and abort passed", flush=True)
            workspace = home / "workspace"
            for part in ("api", "web"):
                path = workspace / part
                path.mkdir(parents=True)
                for line in (["init", "-b", "main"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                                    "commit", "--allow-empty", "-m", "initial"]):
                    sp.run(["git", *line], cwd=path, env=env, stdout=sp.DEVNULL, check=True, timeout=10)
            multi = [*flags]
            multi[multi.index(str(repo))] = str(workspace)
            reply = call("run", *multi, "--repo", "api", "--repo", "web", "multi")
            assert reply == "answer multi\n", repr(reply)[:1600]
            print("multi-repository run passed", flush=True)
            if serve == cli:
                # A nested checkout requested first must still be added after the root.
                for line in (["init", "-b", "main"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                                    "commit", "--allow-empty", "-m", "root"]):
                    sp.run(["git", *line], cwd=workspace, env=env, stdout=sp.DEVNULL, check=True, timeout=10)

                def snapshot():
                    views = [sp.check_output(["git", *cmd], cwd=path, env=env, timeout=10)
                             for path in (workspace, workspace / "api")
                             for cmd in (["worktree", "list", "--porcelain"], ["branch", "--list"])]
                    uri = (home / "profile.host-v1/state.sqlite").as_uri() + "?mode=ro"
                    with closing(sqlite3.connect(uri, uri=True)) as db:
                        rows = db.execute("SELECT worktree_path, repository_id FROM worktree_repositories ORDER BY 1,2").fetchall()
                    return views, rows

                before = snapshot()
                marker = home / "reject-start"
                marker.touch()
                source=home / "REPORT.PDF"
                source.write_text("fixture")
                attachments=home/"profile.host-v1/attachments"
                existing={file for file in attachments.rglob("*") if file.is_file()}
                call("run", *multi, "--repo", "api", "--repo", ".", "--file", str(source), "reject", expected=1)
                assert {file for file in attachments.rglob("*") if file.is_file()} == existing
                assert source.read_text()=="fixture"
                failed_folder = marker.read_text()
                assert failed_folder and not Path(failed_folder).exists(), failed_folder
                assert snapshot() == before, "failed launch left worktrees, branches or rows behind"
                print("failed superproject launch rolled back", flush=True)
        finally:
            server.stdin.close()
            try:
                server.wait(timeout=10)
            except sp.TimeoutExpired:
                os.killpg(server.pid, signal.SIGTERM)
                server.wait(timeout=5)
                raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ["cli", "owner", "helpers"]:
        parser.add_argument(key, type=Path)
    parser.add_argument("--serve-cli", type=Path)
    parser.add_argument("--private", type=int, default=0)
    args = parser.parse_args()
    binaries = [p.resolve() for p in (args.cli, args.owner, args.helpers, args.serve_cli or args.cli)]
    exercise(*binaries)
    if args.private:
        samples = [exercise(*binaries, private=True) for _ in range(args.private)]
        print("private ACP median total, completion to CLI exit (ms)",
              [round(statistics.median(col), 1) for col in zip(*samples)])
