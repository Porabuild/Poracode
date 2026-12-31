"""Wave 5F lifecycle checks on disposable roots. No real agents or remote services."""
import hashlib
import json
import socket
import sqlite3
import struct
import subprocess
import time
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from diff_common import http_req
from diff_integration_phase6_live import host


def eventually(fn):
    deadline = time.monotonic() + 8
    while True:
        result = fn()
        if result:
            return result
        assert time.monotonic() < deadline, fn
        time.sleep(.05)


def transfer_checks(c, root, raw, pid, git, *, strict):
    header_length = struct.unpack(">I", raw[8:12])[0]
    doc = json.loads(raw[12:12 + header_length])
    data = raw[12 + header_length:]
    assert len(doc["attachments"]) == 1, doc["attachments"]
    assert doc["attachments"][0]["fileName"] == "sample.txt"
    if not strict:
        return
    assert not any(path.is_dir() for path in (root / "cache/thread-transfers").iterdir())
    before = set((root / "worktrees").glob("*"))
    repo = root.parent / "folder"

    def branches():
        return subprocess.check_output(["git", "branch", "--format=%(refname)"], cwd=repo,
                                       env={"HOME": str(root.parent), "PATH": "/usr/bin:/bin"})

    initial = branches() if git else None
    # The attachment directory uses a shortened thread ID. Check the
    # entire private fixture for leftovers, including staging files.
    def attachments():
        return {p for p in (root / "attachments").rglob("*") if p.is_file()}

    originals = attachments()
    for scenario in ("duplicate", "count", "import"):
        changed = dict(doc)
        if scenario == "import":
            changed["transcript"] = dict(doc["transcript"], throughItemId="")
        else:
            changed["attachments"] = doc["attachments"] * (201 if scenario == "count" else 2)
        header = json.dumps(changed).encode()
        altered = raw[:8] + struct.pack(">I", len(header)) + header + data
        transfer = str(uuid.uuid4())
        sha = hashlib.sha256(altered).hexdigest()
        url = "/api/thread-transfers"
        for offset in range(0, len(altered), 4194304):
            path = f"{url}/{transfer}/package?offset={offset}&total={len(altered)}&sha256={sha}"
            status, _, reply = http_req(c.host, c.port, "POST", path,
                                        headers={**c.headers, "content-type": "application/octet-stream"},
                                        body=altered[offset:offset + 4194304])
            assert status == 200 and json.loads(reply)["received"] == min(offset + 4194304, len(altered))
        tid = str(uuid.uuid4())
        resp = c.call(url + "/command", dict(kind="commit", transferId=transfer, threadId=tid,
                                             projectId=pid, byteLength=len(altered), sha256=sha), 400)
        assert resp["error"]["code"] == "thread_transfer_invalid_package", resp
        assert attachments() == originals
        assert set((root / "worktrees").glob("*")) == before
        if git:
            assert branches() == initial
        assert c.call(url + "/command", dict(kind="abort", transferId=transfer)) == {"kind": "abort", "ok": True}


def loopback(op, issuer, root):
    def begin():
        start = op("begin")["result"]
        query = parse_qs(urlsplit(start["authorizationUrl"]).query)
        return start["flowId"], query["redirect_uri"][0] + "?code=example&state=" + query["state"][0]

    for suffix in ("", "&iss=" + issuer.base):
        flow, url = begin()
        done = op("complete", flowId=flow, callbackUrl=url + suffix)
        assert done["result"]["status"] == "error" and "expected authorization server" in done["result"]["message"], done
    flow, url = begin()
    url += "&iss=" + issuer.base + "/"
    parsed = urlsplit(url)
    with socket.create_connection(("127.0.0.1", parsed.port), timeout=5) as conn:
        conn.sendall(b"GET /call")
        time.sleep(.02)
        conn.sendall(f"back?{parsed.query} HTTP/1.1\r\nHost: {parsed.netloc}\r\n\r\n".encode())
        assert b"200" in conn.recv(512)
    wrong = op("complete", flowId=flow, callbackUrl=url.replace("state=", "state=x"))
    assert wrong["result"]["status"] == "error", wrong
    assert op("complete", flowId=flow, callbackUrl=url + "#end")["result"]["status"] == "authorized"
    assert "only-in-fixture" not in (root / "mcp-oauth.json").read_text()
    op("clear")


def manual_retry(c, project, task):
    path = "/api/schedules/command"
    definition = dict(task, projectId=project["id"], prompt="printf run")
    definition["automation"] = dict(task["automation"], maxIterations=1)
    sid = c.call(path, dict(kind="create", task=definition))["schedule"]["id"]

    def runs():
        return c.call("/api/schedules/runs?id=" + sid)["runs"]

    for i in [1, 2]:
        c.call(path, dict(kind="run", id=sid))
        eventually(lambda: len(runs()) == i and runs()[0]["status"] != "running")
        assert runs()[0]["status"] == "succeeded" and runs()[0]["iteration"] == 1, runs()
    return len(runs())


def retry_settlement(c, project, task, edit):
    cmd = "/api/schedules/command"
    policy = dict(kind="fixed", maxAttempts=2, delaySeconds=300)
    definition = dict(task, projectId=project["id"], prompt="false\nprintf unreachable",
                      automation=dict(task["automation"], retryPolicy=policy))
    sid = c.call(cmd, dict(kind="create", task=definition))["schedule"]["id"]
    c.call(cmd, dict(kind="run", id=sid))

    def latest():
        return c.call("/api/schedules/runs?id=" + sid)["runs"][0]

    eventually(lambda: latest()["status"] != "running")
    assert latest()["result"]["stopReason"] == "retry-pending", latest()
    if edit:
        c.call(cmd, dict(kind="update", id=sid, task=dict(definition, name="edited")))
    else:
        assert c.call("/api/schedules/runs/command", dict(kind="cancel", id=latest()["id"]))["cancelled"]
    schedule = next(s for s in c.call("/api/schedules")["schedules"] if s["id"] == sid)
    assert latest()["status"] == "cancelled" and schedule["lastStatus"] != "running", (latest(), schedule)


def database_rows(root, sql, args=()):
    with closing(sqlite3.connect(root / "state.sqlite")) as db:
        return db.execute(sql, args).fetchall()


def executor_loss(binary, task):
    import os
    import signal
    from diff_live_bridges import experiment

    with host(binary) as (c, project, root):
        pid = project["id"]
        candidate = "candidate-0"
        c.call("/api/terminal/start", dict(shellId=candidate, projectLocation=project["location"],
                                           initialSize={"cols": 90, "rows": 24}))
        command = "/api/schedules/command"
        policy = dict(kind="fixed", maxAttempts=2, delaySeconds=1)
        definition = dict(task, projectId=pid, prompt="echo started > running; sleep 6",
                          automation=dict(task["automation"], retryPolicy=policy))
        sid = c.call(command, dict(kind="create", task=definition))["schedule"]["id"]
        c.call(command, dict(kind="run", id=sid))
        eventually((root.parent / "repo/running").is_file)
        processes = subprocess.check_output(["ps", "-axo", "pid=,command="], text=True)
        suffix = f" --serve {root.resolve()}/execd-state"
        children = [int(line.split()[0]) for line in processes.splitlines()
                    if str(binary.resolve().with_name("poracode-execd")) in line and line.endswith(suffix)]
        assert len(children) == 1, children
        os.kill(children[0], signal.SIGKILL)

        def run():
            rows = c.call("/api/schedules/runs?id=" + sid)["runs"]
            assert len(rows) == 1
            return rows[0]

        eventually(lambda: run()["status"] == "failed")
        assert run()["result"]["stopReason"] != "retry-pending"
        experiment(c, pid, uncertain=True)
        assert database_rows(root, "SELECT id FROM threads WHERE id=?", (candidate,))


def scheduled_repositories(c, root, group, task):
    selection = [{"repositoryId": x} for x in ["two", "one"]]
    definition = dict(task, projectId=group["id"], prompt="test -f one/.git && test -f two/.git && printf grouped",
                      repositories=selection)
    cmd = "/api/schedules/command"
    sid = c.call(cmd, dict(kind="create", task=definition))["schedule"]["id"]
    c.call(cmd, dict(kind="run", id=sid))

    def run():
        return c.call("/api/schedules/runs?id=" + sid)["runs"][0]
    eventually(lambda: run()["status"] != "running")
    assert run()["summary"] == "grouped", run()
    failed = dict(kind="start", agentKind="missing-fixture", config={"model": "default"}, title="Failure",
                  presentationMode="gui", prompt="start", projectId=group["id"], repositories=selection)
    for partial in [True, False]:
        tid = str(uuid.uuid4())
        branch = "rollback-" + tid
        folder = root.parent / "collection"

        def branches(name):
            return subprocess.check_output(["git", "branch", "--format=%(refname)"], cwd=folder / name,
                                           env={"HOME": str(root.parent), "PATH": "/usr/bin:/bin"})

        if partial:
            subprocess.run(["git", "branch", branch], cwd=folder / "two", check=True)
        before = [branches(name) for name in ("one", "two")]
        prior_folders = set((root / "worktrees").iterdir())
        c.call(f"/api/threads/{tid}/command", dict(failed, worktreeBranch=branch), (400, 422, 503))
        assert not database_rows(root, "SELECT id FROM threads WHERE id=?", (tid,))
        assert not database_rows(root, "SELECT name FROM worktree_repositories WHERE operation_key=?", (tid,))
        assert [branches(name) for name in ("one", "two")] == before
        assert set((root / "worktrees").iterdir()) == prior_folders


def closed_heartbeat(c, root, tid, base, checkout):
    from diff_phase_v3_routes import TASK
    from diff_live_bridges import task
    c.call(f"/api/threads/{tid}/close", {})
    eventually(lambda: database_rows(root, "SELECT status FROM threads WHERE id=?", (tid,)) == [("inactive",)])
    (checkout / "agent-ran").unlink()
    automation = dict(task()["automation"], mode=dict(kind="heartbeat", targetThreadId=tid))
    automation.pop("action")
    definition = dict(TASK, **base, automation=automation)
    cmd = "/api/schedules/command"
    sid = c.call(cmd, dict(kind="create", task=definition))["schedule"]["id"]
    c.call(cmd, dict(kind="run", id=sid))

    def run():
        return c.call("/api/schedules/runs?id=" + sid)["runs"][0]
    eventually(lambda: run()["status"] != "running")
    assert run()["status"] == "succeeded" and (checkout / "agent-ran").is_file(), run()


def ipc_overlap(c, sock, root, pool):
    import sys
    from diff_common import ipc_send, ipc_recv

    def send(ticket, method, params):
        ipc_send(sock, dict(version=19, id=ticket, operation="call-supervisor",
                            payload=dict(id=ticket, type=method, payload=params)))

    for op in ("browser-command", "browser-state", "retireConfirmed", "watchOrigin", "forgeGetPrForBranch",
               "xferRemoveWorktree", "importTransfer", "addRepositoryCheckout", "resolveRepositoryBase"):
        ticket = str(uuid.uuid4())
        send(ticket, op, {})
        frame = ipc_recv(sock)
        assert frame.get("replyTo") == ticket and not frame["ok"] and frame["error"] == "Internal operation.", frame
    script = root / "slow.py"
    script.write_text("""import time
from pathlib import Path
base=Path(__file__).parent
(base/'opened').touch()
while not (base/'release').exists(): time.sleep(.02)
""")
    send("slow", "probeMcpServer", dict(server=dict(id="s", name="fixture", enabled=True,
         transport=dict(type="stdio", command=sys.executable, args=[str(script)]))))
    eventually((root / "opened").exists)
    path = "/api/browser/command"
    state = {"tabs": [], "activeTabId": None}
    reply = pool.submit(c.call, path, {"kind": "create-tab"})
    try:
        frame = ipc_recv(sock)
        assert frame["kind"] == "native-request", frame
        ipc_send(sock, dict(version=19, id="resolution", operation="resolve-native-request",
                            payload=dict(requestId=frame["id"], ok=True, data=state)))
        assert ipc_recv(sock)["replyTo"] == "resolution"
        assert reply.result() == {"state": state}
    finally:
        (root / "release").touch()
    assert ipc_recv(sock)["replyTo"] == "slow"
    reply = pool.submit(c.call, path, {"kind": "create-tab"}, 502)
    assert ipc_recv(sock)["kind"] == "native-request"
    sock.shutdown(socket.SHUT_RDWR)
    assert reply.result()["error"]["code"] == "browser_command_failed"


def additional_checks(binary, task):
    with host(binary) as (c, project, _):
        for edit in (False, True):
            retry_settlement(c, project, task, edit)
    executor_loss(binary, task)
    shutdown_and_removal(binary, task)
    registered_folders(binary)


def shutdown_and_removal(binary, task):
    import tempfile
    from diff_common import start_hostd, stop_hostd
    from diff_integration_phase6_live import Client
    from diff_live_bridges import experiment

    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        profile = base / "profile"
        repo = base / "repo"
        profile.mkdir()
        repo.mkdir()
        env = dict(HOME=tmp, USERPROFILE=tmp, PATH="/usr/bin:/bin", SHELL="/bin/sh")
        args = ["--execd", str(binary.resolve().with_name("poracode-execd"))]
        proc, ready = start_hostd(binary, profile, args, env=env)
        try:
            c = Client(ready)
            pid = c.call("/api/projects/command", dict(kind="add-existing", path=str(repo), name="Project"))["project"]["id"]
            experiment(c, pid, keep=True)
            cmd = "/api/schedules/command"
            definition = dict(task, projectId=pid, enabled=True, prompt="echo ready > live; sleep 6",
                              automation=dict(task["automation"], stopOnError=True))
            sid = c.call(cmd, dict(kind="create", task=definition))["schedule"]["id"]
            c.call(cmd, dict(kind="run", id=sid))
            eventually((repo / "live").exists)
        finally:
            stop_hostd(proc)
        with closing(sqlite3.connect(profile / "state.sqlite")) as db, db:
            db.execute("""CREATE TRIGGER refuse_cleanup BEFORE INSERT ON app_state
                        WHEN NEW.key='poracode-experiments-v1' BEGIN SELECT RAISE(ABORT,'test refusal'); END""")
        proc, ready = start_hostd(binary, profile, args, env=env)
        try:
            c = Client(ready)
            rows = c.call("/api/schedules/runs?id=" + sid)["runs"]
            assert rows[0]["status"] == "interrupted", rows
            assert c.call("/api/schedules")["schedules"][0]["enabled"]
            c.call("/api/projects/command", dict(kind="remove", projectId=pid), 500)
            assert database_rows(profile, "SELECT id FROM projects WHERE id=?", (pid,))
            assert "example" in c.call("/api/experiments")["experiments"]
        finally:
            stop_hostd(proc)


def registered_folders(binary):
    import tempfile
    from diff_common import start_hostd, stop_hostd
    from diff_integration_phase6_live import Client
    from diff_bridge_fixtures import fixture_agent

    _, agent, stub = fixture_agent()
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        profile = base / "profile"
        repo = base / "collection"
        outside = base / "custom-checkout"
        for folder in (profile, repo, outside):
            folder.mkdir()
        (base / agent).write_text(stub)
        (base / agent).chmod(0o700)
        env = dict(HOME=tmp, USERPROFILE=tmp, PATH=tmp + ":/usr/bin:/bin", SHELL="/bin/sh", GIT_CONFIG_NOSYSTEM="1")
        args = ["--execd", str(binary.resolve().with_name("poracode-execd"))]
        proc, ready = start_hostd(binary, profile, args, env=env)
        try:
            c = Client(ready)
            pid = c.call("/api/projects/command", dict(kind="add-existing", path=str(repo), name="Project"))["project"]["id"]
            cached = next(row for row in c.call("/api/agent-statuses")["windows"] if row["kind"] == agent)
        finally:
            stop_hostd(proc)
        variants = {"fixture": {"presentationMode": "gui", "installed": True, "capabilities": {"approvalPolicies": ["never"]}}}
        cached["runtimeVariants"] = variants
        (profile / "cache/agent-status-cache.json").write_text(json.dumps(dict(version=100, windows=[cached])))
        stamp = "2026-03-01T10:00:00.000Z"
        with closing(sqlite3.connect(profile / "state.sqlite")) as db, db:
            db.execute("""INSERT INTO worktree_repositories
                        (worktree_path,repository_id,project_id,name,location_kind,source_path,checkout_path,branch,
                         created_by_us,state,operation_key,created_at,updated_at)
                        VALUES (?,?,?,?,'posix',?,?,'ready',1,'ready','older-owner',?,?)""",
                       (str(outside), "one", pid, "one", str(repo), str(outside), stamp, stamp))
            paths = {"added:left": base / "left/duplicate", "added:right": base / "right/duplicate",
                     "added:packages": base / "extra/packages", "duplicate": repo / "duplicate",
                     "packages/api": repo / "packages/api"}
            for name, child in paths.items():
                child.mkdir(parents=True)
                for params in [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c",
                               "user.email=test@example.invalid", "commit", "-qm", "test", "--allow-empty"]]:
                    subprocess.run(["git", *params], cwd=child, env=env, check=True)
                if not name.startswith("added:"):
                    continue
                db.execute("""INSERT INTO project_repositories(project_id,repository_id,source,path,created_at,updated_at)
                              VALUES (?,?,'added',?,?,?)""", (pid, name, str(child), stamp, stamp))
        proc, ready = start_hostd(binary, profile, args, env=env)
        try:
            c = Client(ready)
            hydrated = next(row for row in c.call("/api/agent-statuses")["windows"] if row["kind"] == agent)
            assert hydrated["runtimeVariants"] == variants
            start = dict(kind="start", title="Fixture", agentKind=agent, config={"model": "default"},
                         projectId=pid, presentationMode="gui", prompt="start")
            c.call(f"/api/threads/{uuid.uuid4()}/command", dict(start, worktreePath=str(outside),
                                                               worktreeBranch="ready", isNewWorktree=True))
            eventually((outside / "agent-ran").is_file)
            members = [{"repositoryId": key} for key in paths]
            tid = str(uuid.uuid4())
            c.call(f"/api/threads/{tid}/command", dict(start, repositories=members))
            rows = database_rows(profile, "SELECT repository_id,checkout_path,worktree_path FROM worktree_repositories WHERE operation_key=?", (tid,))
            names = {key: Path(path).relative_to(folder).as_posix() for key, path, folder in rows}
            assert names == {"duplicate": "duplicate", "packages/api": "packages/api", "added:left": "duplicate-2",
                             "added:right": "duplicate-3", "added:packages": "packages-2"}, names
            assert all((Path(path) / ".git").is_file() for _, path, _ in rows)
            # A formerly registered path cannot be replaced by a link.
            outside.rename(base / "moved")
            outside.symlink_to(base / "moved", target_is_directory=True)
            c.call(f"/api/threads/{uuid.uuid4()}/command", dict(kind="prepare-worktree", projectId=pid,
                                                               worktreePath=str(outside)), (400, 422))
        finally:
            stop_hostd(proc)
        real = profile / "worktrees"
        real.rename(base / "old")
        real.symlink_to(outside, target_is_directory=True)
        proc, ready = start_hostd(binary, profile, args, env=env)
        try:
            c = Client(ready)
            before = list(outside.iterdir())
            c.call(f"/api/threads/{uuid.uuid4()}/command", dict(start, repositories=members), 400)
            assert before == list(outside.iterdir())
        finally:
            stop_hostd(proc)
