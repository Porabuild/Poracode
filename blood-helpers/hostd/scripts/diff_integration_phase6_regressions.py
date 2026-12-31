"""Owner admission, command receipt and paired WS regression cases for the Blood host."""
import json
import sqlite3
import struct
import uuid
from contextlib import closing
from pathlib import Path

from diff_common import WsClient, err_code, http_req
from diff_integration_phase6_live import host, watch, event_until


def websocket_case(binary):
    with host(binary) as (c, _, _):
        for frame, expected in [(b"\x80\x81\0\0\0\0a", 1002), (b"\x81\x81\0\0\0\0\xff", 1007)]:
            with closing(c.ws()) as ws:
                ws.sock.sendall(frame)
                op, data = ws.recv_frame()
                assert op == 8 and struct.unpack(">H", data[:2])[0] == expected
        ticket = c.call("/api/auth/websocket-ticket", {})["ticket"]
        query = "epoch=&lastSeenEpoch=wrong&afterSeq=&lastSeenSeq=1"
        with closing(WsClient(c.host, c.port, f"/ws?ticket={ticket}&{query}")) as ws:
            assert json.loads(ws.recv_frame()[1])["type"] == "ready"
            frame = json.loads(ws.recv_frame()[1])
            assert frame["type"] == "resync-required" and frame["reason"] == "epoch_mismatch", frame


def relocation_case(binary):
    with host(binary) as (c, project, root):
        moved = root.parent / "moved"
        Path(project["location"]["path"]).rename(moved)
        command = {"kind": "relocate", "path": str(moved), "projectId": project["id"],
                   "newLocation": project["location"]}
        headers = {**c.headers, "x-poracode-project-command-result": "bounded-v1"}

        def post():
            status, _, raw = http_req(c.host, c.port, "POST", "/api/projects/command",
                                      headers=headers, body=json.dumps(command).encode())
            return status, json.loads(raw)

        status, result = post()
        assert status == 400 and result["error"]["code"] == "command_id_required", (status, result)
        headers["x-poracode-command-id"] = str(uuid.uuid4())
        status, result = post()
        assert status == 200 and result["ok"] and "projects" not in result, result
        assert Path(result["project"]["location"]["path"]).samefile(moved)
        assert post() == (status, result)
        saved = c.call("/api/projects?reads=bounded-v1")["projects"]
        row = next(p for p in saved if p["id"] == project["id"])
        assert Path(row["location"]["path"]).samefile(moved)


def admission_case(binary):
    agent = ("qwen", "#!/bin/sh\necho started > \"$HOME/started\"\npwd\nexec /bin/sh\n")
    with host(binary, agent=agent) as (c, project, root):
        tid = str(uuid.uuid4())
        location = project["location"]
        repo = Path(location["path"])
        outside = root.parent / "repo-other"
        outside.mkdir()
        (repo / "link").symlink_to(outside, target_is_directory=True)
        body = {"kind": "start", "agentKind": "qwen", "projectId": project["id"],
                "config": {"model": "default"}, "presentationMode": "terminal", "title": "test"}
        endpoint = f"/api/threads/{tid}/command"
        for directory in (outside, repo / "link"):
            result = c.call(endpoint, {**body, "worktreePath": str(directory)}, 400)
            assert result["error"]["code"] == "invalid_worktree", result
        result = c.call(f"/api/v1/thread-runtime/{tid}/command",
                        {**body, "agentKind": "grok", "worktreePath": str(repo),
                         "config": {"model": "default", "runtimeVariant": "sdk"}}, 400)
        assert result["error"]["code"] == "unsupported_runtime_selection", result
        with closing(sqlite3.connect(root / "state.sqlite")) as db:
            assert db.execute("SELECT id FROM threads WHERE id=?", (tid,)).fetchone() is None
        assert not (root.parent / "started").exists()
        checkout = root.parent / "other checkout"
        c.call("/api/git/call", {"procedure": "gitAddWorktree", "payload": {
            "projectLocation": location, "branch": "test/other", "path": str(checkout), "createBranch": True}})
        with closing(c.ws()) as ws:
            c.call(endpoint, {**body, "worktreePath": str(checkout)})
            watch(ws, tid)
            c.call(f"/api/threads/{tid}/terminal/write", {"data": "pwd\r"})
            event_until(ws, tid, lambda _, data: str(checkout.resolve()) in data)
            c.call(f"/api/threads/{tid}/terminal/close", {})


def concurrent_launch_case(binary):
    """The next start can arrive before execd confirms the previous dispatch."""
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    with host(binary) as (c, project, _), ThreadPoolExecutor(max_workers=3) as pool:
        ids = [str(uuid.uuid4()) for _ in range(3)]
        barrier = Barrier(len(ids))

        def start(tid):
            barrier.wait(timeout=5)
            c.call("/api/terminal/start", dict(shellId=tid, projectLocation=project["location"],
                                               initialSize=dict(cols=90, rows=24)))

        list(pool.map(start, ids))
        with closing(c.ws()) as ws:
            for tid in ids:
                watch(ws, tid)
                c.call(f"/api/threads/{tid}/terminal/close", {})


def read_case(binary):
    with host(binary) as (c, project, _):
        tid = str(uuid.uuid4())
        c.call("/api/terminal/start", {"shellId": tid, "projectLocation": project["location"],
                                        "initialSize": {"cols": 90, "rows": 24}})
        for procedure in ("readTerminalScrollback", "readTerminalSnapshot"):
            headers = {"authorization": c.headers["authorization"], "content-type": "application/json",
                       "x-poracode-command-id": "not a valid id"}
            body = {"procedure": procedure, "payload": {"threadId": tid}}
            status, _, data = http_req(c.host, c.port, "POST", "/api/git/call", headers=headers,
                                       body=json.dumps(body).encode())
            assert status == 200 and "result" in json.loads(data), (status, err_code(data))
        c.call(f"/api/threads/{tid}/terminal/close", {})


def expect_sidecar_close(c, ws, tid, pid, expect_exit_event):
    """Rust announces deliberate close as inactive. Blood additionally emits thread-exited."""
    import os
    import select
    import subprocess
    from contextlib import ExitStack

    def inactive(event, _):
        for item in event.get("events", [event.get("event", event)]):
            assert item.get("type") != "turn.completed", "duplicate sidecar completion"
        return event.get("type") == "thread-state" and event.get("status") == "inactive"

    with ExitStack() as stack:
        if hasattr(select, "kqueue"):
            queue = stack.enter_context(closing(select.kqueue()))
            registration = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                                         flags=select.KQ_EV_ADD, fflags=select.KQ_NOTE_EXIT)
            queue.control([registration], 0, 0)
        else:
            fd = os.pidfd_open(pid)
            stack.callback(os.close, fd)
        c.call(f"/api/threads/{tid}/close", {})
        event_until(ws, tid, inactive)
        if expect_exit_event:
            event_until(ws, tid, lambda e, _: e["type"] == "thread-exited")
        if hasattr(select, "kqueue"):
            assert queue.control(None, 1, 5), "sidecar did not exit"
        else:
            assert select.select([fd], [], [], 5)[0], "sidecar did not exit"
        assert subprocess.run(["ps", "-p", str(pid)], capture_output=True).returncode != 0
