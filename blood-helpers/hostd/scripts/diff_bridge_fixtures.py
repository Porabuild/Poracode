"""Loopback-only fixtures used by diff_live_bridges."""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

from diff_common import http_req
from bridge_regressions import transfer_checks, loopback, eventually


class Issuer(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_json(self, doc):
        data = json.dumps(doc).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        base = self.server.base
        if self.path.startswith("/.well-known/oauth-protected-resource"):
            self.send_json(dict(resource=base + "/mcp", authorization_servers=[base]))
        elif self.path.startswith("/.well-known/oauth-authorization-server"):
            self.send_json(dict(issuer=base + "/", authorization_response_iss_parameter_supported=True, registration_endpoint=base + "/register",
                                authorization_endpoint=base + "/authorize", token_endpoint=base + "/token",
                                code_challenge_methods_supported=["S256"], response_types_supported=["code"]))
        else:
            self.send_error(404)

    def do_POST(self):
        data = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/register":
            self.send_json(dict(client_id="fixture", token_endpoint_auth_method="none",
                                redirect_uris=json.loads(data)["redirect_uris"]))
        elif self.path == "/token" and parse_qs(data).get(b"code") == [b"example"]:
            assert len(parse_qs(data)[b"code_verifier"][0]) >= 43
            self.send_json(dict(access_token="only-in-fixture", token_type="Bearer", expires_in=600))
        else:
            self.send_error(400)


def oauth(c, pid, root):
    with HTTPServer(("127.0.0.1", 0), Issuer) as issuer:
        issuer.base = f"http://127.0.0.1:{issuer.server_port}"
        serving = threading.Thread(target=issuer.serve_forever)
        serving.start()
        try:
            server = dict(id="oauth1", name="fixture", enabled=True,
                          transport=dict(type="http", url=issuer.base + "/mcp"))
            c.call("/api/projects/command", dict(kind="update", projectId=pid, patch={"mcpServers": [server]}))

            def op(action, **kw):
                body = dict(scope=dict(kind="project", projectId=pid), kind="oauth-" + action, **kw)
                if action != "status":
                    body["serverId"] = server["id"]
                return c.call("/api/settings/mcp-servers/operation", body)

            loopback(op, issuer, root)
            start = op("begin")["result"]
            assert start["status"] == "redirect", start
            query = parse_qs(urlsplit(start["authorizationUrl"]).query)
            assert query["code_challenge_method"] == ["S256"]
            callback = query["redirect_uri"][0] + "?code=example&state="
            wrong = op("complete", flowId=start["flowId"], callbackUrl=callback + "not-the-state")
            assert wrong["result"]["status"] == "error", wrong
            done = op("complete", flowId=start["flowId"], callbackUrl=callback + query["state"][0] + "&iss=" + issuer.base + "/#fragment")
            assert done["result"]["status"] == "authorized", done
            assert "only-in-fixture" not in (root / "mcp-oauth.json").read_text()
            assert op("status")["authenticatedServerIds"] == ["oauth1"]
            op("clear")
            assert not op("status")["authenticatedServerIds"]
            return done
        finally:
            issuer.shutdown()
            serving.join()


def round_trip(c, tid, pid, git, root, strict):
    import base64
    import hashlib
    import uuid

    transfer = str(uuid.uuid4())
    target = str(uuid.uuid4())
    url = "/api/thread-transfers"

    def command(kind, **kwargs):
        return c.call(url + "/command", dict(kind=kind, transferId=transfer, **kwargs))

    package = command("export", threadId=tid, haves=[])
    length = package["byteLength"]
    if git:
        assert 4194304 < length < 2 * 4194304
    else:
        assert length <= 4194304
    raw = b"".join(base64.b64decode(command("read", offset=i, length=min(length - i, 4194304))["data"],
                                    validate=True) for i in range(0, length, 4194304))
    assert len(raw) == length
    sha = hashlib.sha256(raw).hexdigest()
    assert sha == package["sha256"]
    transfer_checks(c, root, raw, pid, git, strict=strict)
    split = length // 2
    for offset, chunk in [(0, raw[:split]), (split, raw[split:])]:
        path = f"{url}/{transfer}/package?offset={offset}&total={length}&sha256={sha}"
        status, _, data = http_req(c.host, c.port, "POST", path,
                                   headers={**c.headers, "content-type": "application/octet-stream"}, body=chunk)
        assert status == 200 and json.loads(data)["received"] == offset + len(chunk), (status, data)
    request = dict(threadId=target, projectId=pid, byteLength=length, sha256=sha)
    for replay in [False, True]:
        reply = command("commit", **request)
        assert reply["replayed"] == replay and reply["thread"]["id"] == target
        if git:
            from pathlib import Path
            assert (Path(reply["worktreePath"]) / "tick-ran").read_text() == "scheduled"
        assert reply["branchRenamed"] == git
        if strict:
            files = [p for p in (root / "attachments").rglob("*") if p.is_file()]
            source = root / "attachments/moving/sample.txt"
            assert len(files) == 2 and source in files
            assert next(p for p in files if p != source).read_bytes() == source.read_bytes()
    status, _, receipt = http_req(c.host, c.port, "POST", path,
                                  headers={**c.headers, "content-type": "application/octet-stream"}, body=chunk)
    assert status == 200 and json.loads(receipt)["received"] == length
    for changes in (dict(threadId=str(uuid.uuid4())), dict(sha256="0" * 64)):
        mismatch = c.call(url + "/command", dict(kind="commit", transferId=transfer, **{**request, **changes}), 409)
        assert mismatch["error"]["code"] == "thread_transfer_mismatch"
    assert command("release") == {"kind": "release", "ok": True}
    assert command("abort") == {"kind": "abort", "ok": True}
    return package["summary"]["itemCount"] > 0


def wait_for(predicate):
    deadline = time.monotonic() + 8
    while not predicate():
        assert time.monotonic() < deadline, "Expected host side effect did not arrive"
        time.sleep(.05)


def restart_case(binary, task, *, git=False, strict=False):
    import subprocess
    import platform
    import sqlite3
    import tempfile
    from contextlib import closing
    from datetime import datetime, timezone
    from pathlib import Path
    from diff_common import start_hostd, stop_hostd
    from diff_integration_phase6_live import Client

    fixture = json.loads((Path(__file__).resolve().parents[1] / "http_v3/providers/usage_scan_fixture.json").read_text())
    with tempfile.TemporaryDirectory(dir="/tmp" if strict else None) as tmp:
        base = Path(tmp)
        root = base / "profile"
        repo = base / "folder"
        repo.mkdir()
        root.mkdir()
        if strict:
            link = base / "profile-link"
            link.symlink_to(base, target_is_directory=True)
            root = link / "profile"
        binary = binary.resolve()
        env = dict(HOME=tmp, USERPROFILE=tmp, PATH="/usr/bin:/bin", SHELL="/bin/sh",
                   PORACODE_GIT_HELPER_BIN=str(binary.with_name("poracode-git-helper")))
        if git:
            for args in [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c",
                         "user.email=test@example.invalid", "commit", "-qm", "test", "--allow-empty"]]:
                subprocess.run(["git", *args], cwd=repo, env=env, check=True)
        flags = ["--execd", str(binary.with_name("poracode-execd"))]
        proc, ready = start_hostd(binary, root, flags, env={**env, "PORACODE_MOCK_AGENTS": "1"})
        try:
            c = Client(ready)
            pid = c.call("/api/projects/command", dict(kind="add-existing", path=str(repo), name="Folder"))["project"]["id"]
            schedule = c.call("/api/schedules/command", dict(kind="create", task=dict(
                task, projectId=pid, prompt="printf scheduled > tick-ran")))["schedule"]
        finally:
            stop_hostd(proc)
        stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        settings = {"usage": dict(showEstimatedCost=True, autoRefresh=True, disabledProviders=fixture["disabledProviders"])}
        attachment = root / "attachments/moving/sample.txt"
        attachment.parent.mkdir(parents=True, exist_ok=True)
        attachment.write_bytes(b"a" * 5_000_000 if git else b"attachment-content")
        with closing(sqlite3.connect(root / "state.sqlite")) as db, db:
            db.execute("INSERT OR REPLACE INTO app_state(key,value) VALUES ('shared-settings',?)", (json.dumps(settings),))
            db.execute("UPDATE scheduled_tasks SET next_run_at=?,enabled=1 WHERE id=?", (stamp, schedule["id"]))
            db.execute("""INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                       presentation_mode, sort_order, created_at, updated_at)
                       VALUES ('moving', ?, 'fixture', 'generic', '{"model":"fixture"}', 'idle', 'none', 'gui', 0, ?, ?)""",
                       (pid, stamp, stamp))
            db.execute("""INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload,streams)
                       VALUES ('moving','item',1,'assistant_message','completed','{}','{"assistant_text":"fixture"}')""")
            payload = dict(content=[dict(kind="file", path=str(attachment), name="sample.txt", source="attachment")])
            db.execute("UPDATE thread_runtime_items SET payload=? WHERE thread_id='moving'", (json.dumps(payload),))
        cache = root / "cache/usage-cache.json"
        cache.parent.mkdir(exist_ok=True)
        cache.write_text(json.dumps(dict(version=24, snapshots=[dict(providerId=fixture["providerId"],
            windows=[], status="ok", fetchedAt=1000)])))
        logs = base / fixture["home"] / "projects"
        logs.mkdir(parents=True)
        record = dict(timestamp=stamp, type="assistant", requestId="r", message=dict(
            id="m", model=fixture["model"], usage={"input_tokens": 40000, "output_tokens": 200}))
        (logs / "fixture.jsonl").write_text(json.dumps(record) + "\n")
        target = "darwin-universal" if platform.system() == "Darwin" else ("linux-arm64" if platform.machine().lower() in ("arm64", "aarch64") else "linux-x64")
        scanner = binary.with_name("poracode-usage-scanner")
        helper = base / "wsl-helpers" / "usage-scanner" / target / scanner.name
        helper.parent.mkdir(parents=True)
        helper.write_text('#!/bin/sh\nif [ "$1" = "--scan" ]; then echo scan > "$HOME/scanned"; fi\n'
                          f'exec "{scanner}" "$@"\n')
        helper.chmod(0o700)
        env.update(PORACODE_WSL_HELPERS_DIR=str(base / "wsl-helpers"), PORACODE_USAGE_SCANNER_BIN=str(helper))
        proc, ready = start_hostd(binary, root, flags, env=env)
        try:
            c = Client(ready)
            c.call("/api/provider-usage?refresh=true")
            wait_for(lambda: (repo / "tick-ran").is_file())
            wait_for(lambda: (base / "scanned").is_file())
            assert (repo / "tick-ran").read_text() == "scheduled"
            def totals():
                rows = c.call("/api/provider-usage")["snapshots"]
                return next((row for row in rows if row.get("tokens", {}).get("total") == 40200), None)
            usage = eventually(totals)
            assert usage["tokens"]["input"] == 40000 and usage["tokens"]["output"] == 200
            assert usage["cost"]["amount"] == .12, usage
            assert round_trip(c, "moving", pid, git, root, strict)
            return {"usage-total": usage["tokens"]["total"], "tick": True, "scanner": True, "transfer": True}
        finally:
            stop_hostd(proc)


def desktop_browser(binary, *, strict=False):
    import socket
    import uuid
    from concurrent.futures import ThreadPoolExecutor
    from diff_common import ipc_recv, ipc_send
    import tempfile
    from contextlib import ExitStack
    from pathlib import Path
    from diff_common import start_hostd, stop_hostd
    from diff_integration_phase6_live import Client

    with ExitStack() as stack:
        tmp = stack.enter_context(tempfile.TemporaryDirectory())
        root = Path(tmp) / "profile"
        root.mkdir()
        proc, ready = start_hostd(binary, root, ["--desktop-ipc", "--host-mode", "desktop"],
                                  env={"HOME": tmp, "USERPROFILE": tmp, "PORACODE_MOCK_AGENTS": "1"})
        stack.callback(stop_hostd, proc)
        ipc = ready["desktopIpc"]
        with socket.create_connection((ipc["host"], ipc["port"]), timeout=8) as sock:
            hello = ipc_recv(sock)
            ipc_send(sock, {**hello, "role": "main", "token": ipc["token"]})

            def send(operation, payload):
                ticket = str(uuid.uuid4())
                ipc_send(sock, dict(version=19, id=ticket, operation=operation, payload=payload))
                while True:
                    message = ipc_recv(sock)
                    if message.get("replyTo") == ticket:
                        assert message["ok"], message
                        return message.get("data")

            send("initialize", dict(baseDir=str(root), dbPath=str(root / "state.sqlite"), desktop=dict(
                channel="stable", settingsPath=str(root / "settings.json")), supervisor=dict(
                appVersion="2.0.0-test", isDev=True, supervisorPath=str(root / "fixture.cjs"),
                wslHelpersDir=str(root / "wsl"), secretStorageKey="BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=")))
            bootstrap = send("call-service", dict(name="getManagedLoopbackBootstrap", payload={}))
            ready["pairingToken"] = bootstrap["pairingUrl"].rsplit("token=", 1)[1]
            c = Client(ready)
            state = {"tabs": [], "activeTabId": None}
            with ThreadPoolExecutor(max_workers=1) as pool:
                for op, body in [("state", None), ("command", {"kind": "create-tab"})]:
                    reply = pool.submit(c.call, "/api/browser/" + op, body)
                    while True:
                        frame = ipc_recv(sock)
                        if frame.get("kind") == "native-request":
                            break
                    assert frame["request"]["operation"] == "browser-" + op
                    assert frame["request"]["payload"] == (body or {})
                    send("resolve-native-request", dict(requestId=frame["id"], ok=True, data=state))
                    assert reply.result() == {"state": state}
                if strict:
                    from bridge_regressions import ipc_overlap
                    ipc_overlap(c, sock, root, pool)
                    return True
            send("dispose", {})
            return True


def fixture_agent():
    import sys
    from pathlib import Path
    fixture = json.loads((Path(__file__).resolve().parents[1] / "http_v3/providers/session_fixture.json").read_text())
    kind = fixture["agent"]
    stub = f"#!{sys.executable}\n" + r"""
import json,sys
from pathlib import Path
if "--version" in sys.argv:
    print("1.2.3")
    sys.exit(0)
for raw in sys.stdin:
    msg=json.loads(raw)
    method=msg.get("method")
    if method=="initialize":
        response={"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}
    elif method=="session/new":
        response={"sessionId":"fixture"}
    elif method=="session/prompt":
        (Path.cwd()/"agent-ran").write_text("ran")
        print(json.dumps(dict(jsonrpc="2.0",method="session/update",params={"sessionId":"fixture","update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}})),flush=True)
        response={"stopReason":"end_turn"}
    else:
        continue
    print(json.dumps(dict(jsonrpc="2.0",id=msg["id"],result=response)), flush=True)
"""
    return fixture, kind, stub


def reviewed_forge(binary, *, strict=False):
    import subprocess
    import sys
    from diff_integration_phase6_live import host

    gh = f"#!{sys.executable}\n" + r"""
import json, sys
from pathlib import Path
base = Path(__file__).parent
args = sys.argv[1:]
pr = dict(number=7, headRefName="main", headRefOid=(base/"head").read_text(),
          state=(base/"pr-state").read_text(), title="Fixture", isCrossRepository=False, isDraft=False, baseRefName="other",
          url="https://github.com/acme/app/pull/7", updatedAt="2026-03-01T10:00:00Z",
          commits={"nodes":[{"commit":{"oid":(base/"head").read_text(),"statusCheckRollup":{"state":"FAILURE","contexts":{"nodes":[{"name":"unit","status":"COMPLETED","conclusion":"FAILURE"}]}}}}]},
          reviewThreads={"nodes":[]}, mergeable="MERGEABLE", mergeStateStatus="BLOCKED",
          statusCheckRollup=[{"__typename":"CheckRun", "status":"COMPLETED", "name":"unit", "conclusion":"FAILURE"}])
repo = dict(nameWithOwner="acme/app", viewerPermission="WRITE", url="https://github.com/acme/app")
if args[:2] == ["auth","status"]:
    print("github.com\n  ✓ Logged in to github.com account tester (keyring)\n  - Active account: true")
elif args[:2] == ["auth", "token"]:
    print("local-fixture")
elif args[:2] == ["api", "user"]:
    print("tester")
elif args[:2] == ["repo", "view"]:
    print(json.dumps(repo))
elif args[:2] == ["pr", "list"]:
    (base/"queried").touch()
    print(json.dumps([pr]))
elif args[:2] == ["pr","view"]:
    print(json.dumps(dict(pr, commits=[{"oid":pr["headRefOid"]}])))
elif "graphql" in args:
    if "--input" in args:
        request = json.load(sys.stdin)
        assert request["variables"] == dict(org="acme",repo="app",number=7)
        assert "isMergeQueueEnabled" in request["query"]
        (base/"queried").touch()
    print(json.dumps(dict(data=dict(viewer={"login":"tester"},repository=dict(**repo,pullRequest=pr)))))
else:
    print("{}")
"""
    # Keep macOS login-shell PATH and direnv from replacing the local fixture.
    _, kind, stub = fixture_agent()
    with host(binary, agent=(kind, stub), extra_env={"DIRENV_DISABLE": "1", "SHELL": "/bin/false"}) as (c, project, root):
        repo = root.parent / "repo"
        state_file = root.parent / "pr-state"
        state_file.write_text("OPEN")
        helper = root.parent / "gh"
        helper.write_text(gh)
        helper.chmod(0o700)
        env = dict(HOME=str(root.parent), PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1")
        subprocess.run(["git", "remote", "add", "origin", "https://github.com/acme/app.git"],
                       cwd=repo, env=env, check=True)
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, env=env, text=True).strip()
        (root.parent / "head").write_text(head)
        account = dict(forge="github", host="https://github.com", login="tester")
        scope = dict(version=1, forge="github", host=account["host"], repository="acme/app", account=account)
        key = dict(projectId=project["id"], prNumber=7)
        body = dict(**key, headBranch="main", watchEnabled=True, autoMerge=False, reviewScope=scope,
                    agentKind=kind, config={"model": "default"})
        wait_for(lambda: not c.call("/api/agent-statuses").get("detecting"))
        watch = c.call("/api/pr-watches/scoped", body)["watch"]
        assert watch["reviewScope"] == scope
        queried = root.parent / "queried"
        queried.unlink()
        assert c.call("/api/pr-watches/check", key)["ok"]
        wait_for(queried.is_file)
        wait_for((repo / "agent-ran").is_file)
        def settled():
            current = c.call("/api/pr-watches?prNumber=7&projectId=" + project["id"])["watch"]
            return current.get("lastCheckKey") and not current.get("activeThreadId")
        wait_for(settled)
        current = c.call("/api/pr-watches?prNumber=7&projectId=" + project["id"])["watch"]
        assert json.loads(current["lastCheckKey"]) == [head, None, [["unit", "COMPLETED", "FAILURE", ""]], [], []]
        if strict:
            for state in ("CLOSED", "MERGED"):
                state_file.write_text(state)
                if state == "MERGED":
                    c.call("/api/pr-watches/scoped", body)
                c.call("/api/pr-watches/check", key)
                wait_for(lambda: not c.call("/api/pr-watches?prNumber=7&projectId=" + project["id"])["watch"])
        return watch["reviewScope"]


def agent_bridges(binary, *, strict=False):
    import subprocess
    import uuid
    from diff_phase_v3_routes import TASK
    from diff_integration_phase6_live import host

    fixture, kind, stub = fixture_agent()
    with host(binary, agent=(kind, stub)) as (c, project, root):
        home, repo = root.parent, root.parent / "repo"
        pid = project["id"]
        base = dict(projectId=pid, agentKind=kind, config={"model": "default"})
        cmd = "/api/schedules/command"
        schedule = c.call(cmd, dict(kind="create", task=dict(TASK, **base)))["schedule"]
        c.call(cmd, dict(kind="run", id=schedule["id"]))

        def latest():
            return c.call("/api/schedules/runs?id=" + schedule["id"])["runs"][0]

        wait_for(lambda: latest()["status"] != "running")
        row = latest()
        assert row["status"] == "succeeded", row
        assert (repo / "agent-ran").is_file()
        if strict:
            assert row["summary"] == "done", row
        path = home / fixture["folder"] / "local" / "example.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(type="user", message={"content": "imported transcript proof"})) + "\n")
        imported = dict(kind="import-session", agentKind=fixture["import"], title="Saved", projectId=pid,
                        model="example", path=str(path), providerSessionId="example")
        imported_id = str(uuid.uuid4())
        c.call(f"/api/threads/{imported_id}/command", imported)
        assert "imported transcript proof" in json.dumps(c.call(f"/api/threads/{imported_id}/history"))
        checkout = home / "checkout"
        c.call("/api/git/call", {"procedure": "gitAddWorktree", "payload": {
            "projectLocation": project["location"], "branch": "checkout", "path": str(checkout), "createBranch": True}})
        start = dict(**base, kind="start", title="Fixture", presentationMode="gui", prompt="start",
                     worktreePath=str(checkout), worktreeBranch="checkout", isNewWorktree=True)
        linked_id = str(uuid.uuid4())
        c.call(f"/api/threads/{linked_id}/command", start)
        wait_for(lambda: (checkout / "agent-ran").is_file())
        if strict:
            from bridge_regressions import closed_heartbeat
            closed_heartbeat(c, root, linked_id, base, checkout)
        folder = home / "collection"
        folder.mkdir()
        for name in ["one", "two"]:
            child = folder / name
            child.mkdir()
            env = dict(HOME=str(home), PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1")
            for args in [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c",
                         "user.email=test@example.invalid", "commit", "-qm", "test", "--allow-empty"]]:
                subprocess.run(["git", *args], cwd=child, env=env, check=True)
        group = c.call("/api/projects/command", dict(kind="add-existing", path=str(folder), name="Group"))["project"]
        start.pop("worktreePath")
        start.pop("isNewWorktree")
        start.update(projectId=group["id"], repositories=[{"repositoryId": x} for x in ["one", "two"]])
        c.call(f"/api/threads/{uuid.uuid4()}/command", start)
        wait_for(lambda: any((file.parent / "one/.git").is_file() and (file.parent / "two/.git").is_file()
                             for file in home.rglob("agent-ran")))
        if strict:
            from bridge_regressions import scheduled_repositories
            from diff_live_bridges import task
            scheduled_repositories(c, root, group, task())
        return {"scheduled-agent": row["status"], "import-session": True, "worktree": True, "multi": True}
