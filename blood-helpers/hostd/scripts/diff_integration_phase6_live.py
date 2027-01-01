"""Live supervisor contracts. Every child uses a disposable home and local Git repository."""
from __future__ import annotations

import json
import secrets
import subprocess as sp
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from diff_common import WsClient, http_req, pair, start_hostd, stop_hostd


class Client:
    def __init__(self, ready):
        self.ready = ready
        self.host = ready["host"]
        self.port = ready["port"]
        _, auth = pair(self.host, self.port, ready["pairingToken"])
        self.headers = {**auth, "content-type": "application/json",
                        "x-poracode-protocol-version": str(ready.get("remoteProtocolVersion", 17))}

    def call(self, path, body=None, expected=200):
        status, _, data = http_req(
            self.host, self.port, "GET" if body is None else "POST", path,
            headers={**self.headers, "x-poracode-command-id": str(uuid.uuid4())},
            body=None if body is None else json.dumps(body).encode(),
        )
        assert status in (expected if isinstance(expected, tuple) else (expected,)), (path, status, data[:500])
        return json.loads(data)

    def ws(self):
        ticket = self.call("/api/auth/websocket-ticket", {})["ticket"]
        ws = WsClient(self.host, self.port, f"/ws?ticket={ticket}")
        assert json.loads(ws.recv_frame()[1])["type"] == "ready"
        return ws


@contextmanager
def host(binary, *, agent=None, extra_env=None, flags=()):
    with tempfile.TemporaryDirectory(prefix="live-host-") as tmp:
        home = Path(tmp)
        repo = home / "repo"
        repo.mkdir()
        root = home / "profile"
        root.mkdir()
        env = {"HOME": tmp, "SHELL": "/bin/sh", "PATH": f"{tmp}:/usr/bin:/bin",
               "GIT_CONFIG_NOSYSTEM": "1", **(extra_env or {})}
        if agent:
            path = home / agent[0]
            path.write_text(agent[1])
            path.chmod(0o700)
        for args in [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c",
                     "user.email=test@example.invalid", "commit", "-qm", "test", "--allow-empty"]]:
            sp.run(["git", *args], cwd=repo, env=env, check=True)
        (repo / "untracked.txt").write_text("new")
        binary = binary.resolve()
        helper = binary.with_name("poracode-git-helper")
        executor = binary.with_name("poracode-execd")
        env.setdefault("PORACODE_GIT_HELPER_BIN", str(helper))
        proc, ready = start_hostd(binary, root, ["--execd", str(executor), *flags], env=env)
        try:
            client = Client(ready)
            project = client.call("/api/projects/command",
                                  {"kind": "add-existing", "path": str(repo), "name": "Demo"})["project"]
            yield client, project, root
        finally:
            stop_hostd(proc)


def event_until(ws, tid, predicate):
    output = ""
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        frame = json.loads(ws.recv_frame()[1])
        event = frame.get("event", frame)
        if event.get("threadId", event.get("id")) == tid:
            output += event.get("data", "") if isinstance(event.get("data"), str) else ""
            if predicate(event, output):
                return output
    raise AssertionError((tid, output[-150:]))


def expect_turn(ws, tid, reply, *, reject_replay=False):
    # Rust may coalesce the last delta and completion into the same frame.
    seen = False

    def completed(envelope, _):
        nonlocal seen
        batch = envelope.get("events", [envelope.get("event", envelope)])
        for event in batch:
            if reject_replay:
                assert not event.get("itemId", "").endswith(":0"), event
                if event.get("type") == "content.delta":
                    assert event["delta"] == reply and not seen, event
            if event.get("type") == "content.delta" and event.get("delta") == reply:
                seen = True
            if event.get("type") == "turn.completed":
                assert seen and event["state"] == "completed", batch
                return True
        return False

    event_until(ws, tid, completed)


def git_case(binary):
    with host(binary) as (c, project, _):
        payload = {"projectLocation": project["location"]}
        reply = c.call("/api/git/call", {"procedure": "getGitStatus", "payload": payload})
        report = c.call("/api/git/call", {"procedure": "gitProjectSnapshot", "payload": payload})["result"]
        assert report["status"]["branch"] == report["branches"]["current"] == "main"
        assert report["worktrees"][0]["isMain"] and report["ghAvailable"] is None
        status = reply["result"]
        assert status["isRepo"] and status["branch"] == "main", status
        assert any(it["path"] == "untracked.txt" for it in status["unstaged"]), status
        c.call("/api/git/call", {"procedure": "unknown", "payload": payload}, 403)
        snapshot = c.call("/api/snapshot?reads=bounded-v1")
        assert isinstance(snapshot["gitState"]["revision"], int)
        c.call("/api/git/call", {"procedure": "gitStage", "payload": {**payload, "filePath": "untracked.txt"}})
        changed = c.call("/api/git/call", {"procedure": "getGitStatus", "payload": payload})["result"]
        assert [item["path"] for item in changed["staged"]] == ["untracked.txt"]
        listed = c.call("/api/git/call", {"procedure": "gitListWorktrees", "payload": payload})["result"]
        assert listed["worktrees"][0]["isMain"]
        return status["branch"]


def watch(ws, tid):
    token = str(uuid.uuid4())
    ws.send_text({"type": "terminal-watch", "id": tid, "cursorSync": {"version": 1, "watchId": token}})
    while True:
        message = json.loads(ws.recv_frame()[1])
        if message["type"] == "terminal-watch-result":
            assert message["id"] == tid and message["cursorSync"]["watchId"] == token
            result = message["cursorSync"]["result"]
            assert result["status"] == "ready" and result["processState"] == "running", result
            return result


def assert_stopped(c, tid):
    deadline = time.monotonic() + 5
    while True:
        reply = c.call("/api/git/call", {"procedure": "readTerminalSnapshot", "payload": {"threadId": tid}}, (200, 404))
        snapshot = reply.get("result")
        if not snapshot or snapshot.get("processState") == "exited":
            return
        assert time.monotonic() < deadline, "terminal still running after close"


def terminal_case(binary):
    with host(binary) as (c, project, _):
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}/terminal/"
        ws = c.ws()
        observer = c.ws()
        try:
            c.call("/api/terminal/start", {"shellId": tid, "projectLocation": project["location"],
                                            "initialSize": {"cols": 90, "rows": 24}})
            watch(ws, tid)
            c.call(path + "resize", {"cols": 101, "rows": 37})
            c.call(path + "write", {"data": "printf 'pty-%s\\n' ready; stty size\r"})
            event_until(ws, tid, lambda _, data: "pty-ready" in data and "37 101" in data)
            ws.close()
            ws = c.ws()
            baseline = watch(ws, tid)
            assert "pty-ready" in baseline["data"] and baseline["toCursor"] > 0
            c.call(path + "write", {"data": "printf 'back-%s\\n' online\r"})
            event_until(ws, tid, lambda _, data: "back-online" in data)
            c.call(path + "write", {"data": "exit 7\r"})
            event_until(ws, tid, lambda event, _: event["type"] == "thread-exited" and event["exitCode"] == 7)
            second = str(uuid.uuid4())
            c.call("/api/terminal/start", {"shellId": second, "projectLocation": project["location"],
                                            "initialSize": {"cols": 90, "rows": 24}})
            watch(ws, second)
            c.call(f"/api/threads/{second}/terminal/close", {})
            assert_stopped(c, second)
            observer.send_text({"type": "ping", "id": "barrier"})
            while True:
                notice = json.loads(observer.recv_frame()[1])
                assert notice["type"] != "terminal-output" and "pty-ready" not in json.dumps(notice)
                if notice["type"] == "pong":
                    break
        finally:
            observer.close()
            ws.close()


def listener_case(binary):
    frames = [
        {"id": 1, "op": "host.listener.bind",
         "params": {"id": "test", "host": "127.0.0.1", "port": 0, "applicationProtocol": 1,
                    "secret": list(secrets.token_bytes(32)), "plaintextLanAcknowledged": False, "pipe": "fixture"}},
        {"id": 2, "op": "host.listener.close", "params": {"id": "test"}},
    ]
    with tempfile.TemporaryDirectory() as home:
        child = sp.run([binary, "--shell-listeners-v1"], timeout=8, capture_output=True,
                       input="".join(json.dumps(f) + "\n" for f in frames),
                       env={"HOME": home, "PORACODE_BASE_DIR": home, "PATH": "/usr/bin:/bin"}, text=True)
    assert child.returncode == 0, child.stderr
    replies = list(map(json.loads, child.stdout.splitlines()))
    assert [r["id"] for r in replies] == [1, 2] and all(r["ok"] for r in replies), replies
    assert replies[0]["result"]["port"] > 0


def agent_case(binary):
    agent = ("qwen", """#!/bin/sh
if [ "$1" = --version ]; then echo 1.2.3; exit; fi
while IFS= read -r line; do printf 'response:%s\\n' "$line"; done
""")
    with host(binary, agent=agent) as (c, project, root):
        tid = str(uuid.uuid4())
        endpoint = f"/api/threads/{tid}/command"
        base = {"agentKind": agent[0], "projectId": project["id"], "config": {"model": "default"},
                "presentationMode": "terminal", "title": "Agent smoke"}
        c.call(endpoint, {**base, "kind": "create"})
        launch = {**base, "threadId": tid, "projectLocation": project["location"], "prompt": "",
                  "initialSize": {"cols": 90, "rows": 24}}
        c.call("/api/threads/start", {**launch, "commandOverride": "/bin/false"}, 400)
        ws = c.ws()
        try:
            c.call("/api/threads/start", launch)
            watch(ws, tid)
            c.call(f"/api/threads/{tid}/terminal/write", {"data": "hello-agent\r"})
            event_until(ws, tid, lambda _, data: "response:hello-agent" in data)
            c.call(f"/api/threads/{tid}/terminal/close", {})
            assert_stopped(c, tid)
        finally:
            ws.close()
        import sqlite3
        from contextlib import closing
        with closing(sqlite3.connect(root / "state.sqlite")) as db:
            row = db.execute("SELECT output_length FROM thread_terminal_scrollback WHERE thread_id=?", (tid,)).fetchone()
            assert row and row[0] >= len("response:hello-agent"), row
        history_path = f"/api/threads/{tid}/history"
        history = c.call(history_path)
        assert "response:hello-agent" in history.get("terminalScrollback", ""), history.keys()
        assert not c.call(history_path + "?omitScrollback=1").get("terminalScrollback")


def acp_case(binary, *, resume=False):
    import sys
    agent = ("qwen", f"#!{sys.executable}\n" + r"""
import json,sys
if "--version" in sys.argv:
    print("1.2.3")
    sys.exit(0)
assert "--acp" in sys.argv
loaded = False
def send(**msg):
    print(json.dumps(dict(jsonrpc="2.0", **msg)), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    op = msg["method"]
    if op == "initialize":
        result = {"protocolVersion":1,"agentCapabilities":{"loadSession":True},"authMethods":[]}
    elif op == "session/new":
        result = {"sessionId":"fixture"}
    elif op == "session/load":
        assert msg["params"]["sessionId"] == "fixture"
        loaded = True
        send(method="session/update", params={"sessionId":"fixture", "update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"old-replay"}}})
        result = {}
    elif op == "session/prompt":
        assert msg["params"]["prompt"][0]["text"] == ("continue" if loaded else "say hello")
        send(method="session/update", params={"sessionId":"fixture", "update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"fresh-response" if loaded else "fixture-response"}}})
        result = {"stopReason":"end_turn"}
    else:
        continue
    send(id=msg["id"], result=result)
""")
    with host(binary, agent=agent) as (c, project, root):
        tid = str(uuid.uuid4())
        completion = c.ws()
        try:
            statuses = c.call("/api/agent-statuses")
            deadline = time.monotonic() + 8
            while statuses.get("detecting") and time.monotonic() < deadline:
                message = json.loads(completion.recv_frame()[1])
                if "statuses" in json.dumps(message):
                    statuses = c.call("/api/agent-statuses")
        finally:
            completion.close()
        assert any(it["kind"] == agent[0] and it["installed"] for it in statuses["windows"]), statuses
        assert (root / "cache/agent-status-cache.json").exists()
        assert c.call(f"/api/agents/{agent[0]}/slash-commands")["kind"] == agent[0]
        base = {"agentKind": agent[0], "projectId": project["id"], "config": {"model": "default"},
                "presentationMode": "gui", "title": "Agent smoke"}
        endpoint = f"/api/threads/{tid}/command"
        c.call(endpoint, {**base, "kind": "create"})
        ws = c.ws()
        try:
            c.call("/api/threads/start", {**base, "threadId": tid, "prompt": "say hello", "initialSize": {"cols": 90, "rows": 24},
                                          "projectLocation": project["location"]})
            expect_turn(ws, tid, "fixture-response")
            c.call(f"/api/threads/{tid}/close", {})
            if resume:
                import sqlite3
                from contextlib import closing
                event_until(ws, tid, lambda e, _: e["type"] == "thread-exited")
                c.call(endpoint, {**base, "kind": "start", "prompt": "continue",
                                  "worktreePath": project["location"]["path"]})
                expect_turn(ws, tid, "fresh-response", reject_replay=True)
                c.call(f"/api/threads/{tid}/close", {})
                event_until(ws, tid, lambda e, _: e["type"] == "thread-exited")
                history = json.dumps(c.call(f"/api/threads/{tid}/history"))
                assert "old-replay" not in history and "fresh-response" in history
                with closing(sqlite3.connect(root / "state.sqlite")) as db:
                    rows = db.execute("SELECT item_id, state FROM thread_runtime_items "
                                      "WHERE thread_id=? AND type='assistant_message'", (tid,)).fetchall()
                    assert len(rows) == 2 and all(not item.endswith(":0") and state == "completed"
                                                  for item, state in rows), rows
        finally:
            ws.close()


def desktop_preferences(request, client):
    import hashlib
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    def snapshot():
        return request("call-service", dict(name="settingsTransactionSnapshot", payload={}))

    def apply(authority, *edits, reject=False):
        mutation = dict(version=1, authorityId=authority, edits=list(edits))
        return request("call-service", dict(name="settingsTransactionMutate", payload=mutation), reject=reject)

    original = snapshot()
    authority = original["authorityId"]
    edit = dict(subject=dict(kind="field", field="codeWordWrap"), operation="set",
                expectedRevision="missing", value=True)
    stale = str(uuid.uuid4())
    missing = dict(subject=edit["subject"], revision="missing")
    conflict = apply(stale, edit)
    assert conflict["status"] == "conflict" and conflict["reason"] == "authority-changed"
    assert conflict["current"] == [missing] and conflict["authorityId"] == authority
    apply(stale, edit, edit, reject=True)
    for invalid in (dict(edit, value="true"), dict(edit, expectedRevision="invalid"),
                    dict(edit, subject=dict(kind="field", field="privacy"))):
        apply(stale, invalid, reject=True)
    assert snapshot() == original
    assert apply(authority, edit)["status"] == "committed"
    field = '["field","codeWordWrap"]'
    pair = json.dumps([field, True], separators=(",", ":")).encode()
    revision = "s1:" + hashlib.sha256(pair).hexdigest()
    assert snapshot()["revisions"][field] == revision
    tools = dict(subject=dict(kind="entry", field="disabledBuiltInMcpTools", key="browser"),
                 operation="set", expectedRevision="missing", value=["api"])
    conflict = apply(authority, tools, edit)
    assert conflict["status"] == "conflict" and conflict["reason"] == "revision-changed"
    assert conflict["current"] == [dict(subject=tools["subject"], revision="missing"),
                                   dict(subject=edit["subject"], revision=revision, value=True)]
    assert "disabledBuiltInMcpTools" not in snapshot()["settings"]
    assert apply(authority, tools)["status"] == "committed"
    assert apply(authority, dict(edit, expectedRevision=revision, value=False))["status"] == "committed"
    # The desktop has one IPC reader. Race that writer against the independent
    # paired HTTP worker sharing the same settings authority.
    barrier = Barrier(2)

    def remote():
        barrier.wait(timeout=5)
        return client.call("/api/settings", {"autoArchiveDoneAfterDays": 14})

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(remote)
        barrier.wait(timeout=5)
        news = dict(edit, subject=dict(kind="field", field="newsLineEnabled"), value=False)
        assert apply(authority, news)["status"] == "committed"
        assert future.result()["settings"]["autoArchiveDoneAfterDays"] == 14
    saved = snapshot()["settings"]
    assert saved["newsLineEnabled"] is False and saved["autoArchiveDoneAfterDays"] == 14
    assert saved["codeWordWrap"] is False and saved["disabledBuiltInMcpTools"] == {"browser": ["api"]}


def desktop_case(binary):
    import socket
    from diff_common import ipc_recv, ipc_send

    with host(binary, flags=["--desktop-ipc", "--helper-backend", "blood"]) as (c, project, root):
        ipc = c.ready["desktopIpc"]
        with socket.create_connection((ipc["host"], ipc["port"]), timeout=8) as sock:
            hello = ipc_recv(sock)
            assert hello["role"] == "supervisor"
            ipc_send(sock, {**hello, "role": "main", "token": ipc["token"]})

            def request(op, body, *, reject=False):
                ticket = str(uuid.uuid4())
                ipc_send(sock, {"version": 19, "id": ticket, "operation": op, "payload": body})
                while True:
                    msg = ipc_recv(sock)
                    if msg.get("replyTo") == ticket:
                        if reject:
                            assert msg["ok"] is False, msg
                            if op == "call-supervisor":
                                assert "Internal operation." in str(msg), msg
                            return
                        assert msg["ok"], msg
                        return msg["data"]

            def supervisor(name, body):
                return request("call-supervisor", {"id": str(uuid.uuid4()), "type": name, "payload": body})

            request("initialize", {"baseDir": str(root), "dbPath": str(root / "state.sqlite"),
                                   "desktop": {}, "supervisor": {}})
            request("start-supervisor", {"extraEnv": {}})
            for operation in ("checkpointWrite", "checkpointList", "checkpointDiff", "checkpointPrefix",
                              "checkpointVerify", "checkpointClean", "checkpointHead", "checkpointFolder",
                              "checkpointUnstage", "checkpointRestore", "checkpointReset", "checkpointTree",
                              "checkpointEmpty", "checkpointConflicts", "checkpointClearConflicts", "catalogClone",
                              "catalogHead", "reviewCommand", "reviewOrigin", "startAdminLogin",
                              "adminLoginRead", "adminLoginWrite", "adminLoginClose", "closeThreadConfirmed",
                              "futurePrivateCommand"):
                request("call-supervisor", dict(id=str(uuid.uuid4()), type=operation, payload={}), reject=True)
            desktop_preferences(request, c)
            memory = request("call-database", {"name": "memoryCommand", "payload": {"action": "status"}})
            assert memory["enabled"] is False and memory["learning"] is True
            assert memory["syncEnabled"] is True and memory["captureTiming"] == "settle-2m"
            assert memory["entryCount"] == memory["pendingCandidates"] == 0
            loc = {"projectLocation": project["location"]}
            assert supervisor("getGitStatus", loc)["branch"] == "main"
            report = supervisor("gitProjectSnapshot", loc)
            assert report["status"]["branch"] == report["branches"]["current"] == "main"
            assert report["worktrees"][0]["isMain"] and report["ghAvailable"] is None
            assert report == c.call("/api/git/call", dict(procedure="gitProjectSnapshot", payload=loc))["result"]
            tid = str(uuid.uuid4())
            supervisor("startShell", {**loc, "shellId": tid, "initialSize": {"cols": 90, "rows": 24}})
            ws = c.ws()
            try:
                watch(ws, tid)
                supervisor("writeTerminal", {"threadId": tid, "data": "printf 'ipc-%s\\n' active\r"})
                event_until(ws, tid, lambda _, data: "ipc-active" in data)
                assert "ipc-active" in supervisor("readTerminalScrollback", {"threadId": tid})
                supervisor("closeThread", {"threadId": tid})
                assert_stopped(c, tid)
            finally:
                ws.close()
            request("dispose", {})


def fallback_case(binary, rust):
    """The failed candidate must never see a Git request after hello."""
    import shutil
    import platform
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        candidate = base / "candidate"
        rejected = base / "rejected"
        candidate.write_text(f"""#!/bin/sh
if [ "$1" = --hello ]; then
    echo invalid >"{rejected}"
    echo '{{}}'
    exit 0
fi
echo called >"{rejected}"
exit 1
""")
        candidate.chmod(0o700)
        target = "darwin-universal" if platform.system() == "Darwin" else (
            "linux-arm64" if platform.machine() == "aarch64" else "linux-x64")
        git = base / "wsl-helpers" / "git-helper" / target / "poracode-git-helper"
        git.parent.mkdir(parents=True)
        shutil.copy2(rust.resolve().with_name("poracode-git-helper"), git)
        env = {"PORACODE_HELPER_RESOURCES": str(base), "PORACODE_GIT_HELPER_BIN": str(candidate),
               "PORACODE_DESKTOP_HELPER_BACKEND": "blood"}
        with host(binary, extra_env=env) as (c, project, _):
            status = c.call("/api/git/call", {"procedure": "getGitStatus",
                                               "payload": {"projectLocation": project["location"]}})
            assert status["result"]["branch"] == "main" and rejected.read_text().strip() == "invalid"


def worktree_case(binary):
    with host(binary) as (c, project, root):
        checkout = root.parent / "checkout with spaces"
        location = project["location"]
        c.call("/api/git/call", {"procedure": "gitAddWorktree", "payload": {
            "projectLocation": location, "branch": "feature/test", "path": str(checkout), "createBranch": True}})
        assert (checkout / ".git").is_file()
        tid = str(uuid.uuid4())
        c.call(f"/api/threads/{tid}/command", {"kind": "prepare-worktree", "projectId": project["id"],
                                                 "worktreePath": str(checkout)})
        moved = root.parent / "moved"
        Path(location["path"]).rename(moved)
        result = c.call("/api/projects/command", {"kind": "relocate", "path": str(moved), "projectId": project["id"]})
        assert Path(result["project"]["location"]["path"]).samefile(moved)
        assert str(moved.resolve()) in (checkout / ".git").read_text()


def sidecar_case(binary, *, expect_exit_event=True):
    import shutil
    node = shutil.which("node")
    assert node, "Node is required for the lazy sidecar fixture"
    with tempfile.TemporaryDirectory() as tmp:
        script = Path(tmp) / "fixture.cjs"
        marker = Path(tmp) / "pid"
        script.write_text("""
const fs = require("node:fs");
fs.writeFileSync(__dirname + "/pid", String(process.pid));
const send = msg => console.log(JSON.stringify(msg));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { type, sessionId, turnId, prompt } = JSON.parse(line);
  if (type === "hello") send({type, protocolVersion:6, sidecarVersion:"test"});
  if (type === "start_session" && JSON.parse(line).providerId !== "cursor") process.exit(2);
  if (type === "start_session") send({type:"session_started", sessionId});
  if (type === "send_prompt") {
    send({type:"runtime_event", sessionId, event:{type:"item.started", itemId:"fixture", itemType:"assistant_message"}});
    send({type:"runtime_event", sessionId, event:{type:"content.delta", itemId:"fixture", stream:"assistant_text", delta:prompt + "-reply"}});
    send({type:"runtime_event", sessionId, event:{type:"turn.completed", turnId, state:"completed"}});
    send({type:"turn_completed", sessionId, turnId, stopReason:"end_turn"});
  }
  if (type === "end_session") process.exit(0);
});
""")
        flags = ["--supervisor-executable", node, "--supervisor-entry", str(script)]
        with host(binary, flags=flags, extra_env={"PORACODE_NODE_PATH": node, "PORACODE_SIDECAR_PATH": str(script)}) as (c, project, _):
            tid = str(uuid.uuid4())
            base = {"agentKind": "grok", "projectId": project["id"],
                    "config": {"model": "default", "runtimeVariant": "sdk"},
                    "presentationMode": "gui", "title": "SDK smoke"}
            endpoint = f"/api/threads/{tid}/command"
            c.call(endpoint, {**base, "kind": "create"})
            assert not marker.exists()
            ws = c.ws()
            try:
                payload = {**base, "threadId": tid, "projectLocation": project["location"],
                           "prompt": "sidecar", "initialSize": {"cols": 90, "rows": 24}}
                c.call("/api/v1/thread-runtime/start", payload)
                assert marker.exists()
                expect_turn(ws, tid, "sidecar-reply")
                c.call("/api/v1/thread-runtime/procedure",
                       {"procedure": "ensureThreadRunning", "payload": {**payload, "prompt": ""}})
                from diff_integration_phase6_regressions import expect_sidecar_close
                expect_sidecar_close(c, ws, tid, int(marker.read_text()), expect_exit_event)
            finally:
                ws.close()
