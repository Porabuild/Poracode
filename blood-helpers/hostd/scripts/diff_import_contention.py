"""Race a 2,000-message import with a live ACP turn and competing import receipts."""

import json
import sqlite3
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

from diff_common import http_req
from diff_integration_history_stream import imported
from diff_integration_phase6_live import expect_turn, host
from diff_integration_requests import ACP_START, AGENT

AGENT_BODY = (
    ACP_START
    + r"""
        from pathlib import Path
        import time
        if msg["params"]["prompt"][0]["text"] == "during":
            deadline=time.monotonic()+8
            while not Path("emit").exists():
                assert time.monotonic()<deadline
                time.sleep(.002)
            Path("writing").touch()
        update(sessionUpdate="agent_message_chunk",content=dict(type="text",text="alive"))
        result=dict(stopReason="end_turn")
    else:
        continue
    send(id=msg["id"],result=result)
"""
)


def exercise(binary):
    agent = (AGENT[0], AGENT_BODY)
    with (
        host(binary, agent=agent) as (c, project, root),
        closing(c.ws()) as ws,
        closing(sqlite3.connect(root / "state.sqlite", timeout=0)) as db,
    ):
        tid = str(uuid.uuid4())
        repo = Path(project["location"]["path"])
        c.call(
            f"/api/threads/{tid}/command",
            {
                "kind": "start",
                "agentKind": agent[0],
                "projectId": project["id"],
                "worktreePath": str(repo),
                "config": {"model": "default"},
                "presentationMode": "gui",
                "title": "Concurrent",
                "prompt": "during",
            },
        )
        api, body = imported(c, project, root, 2000)
        commands = [(api, str(uuid.uuid4())), (f"/api/threads/{uuid.uuid4()}", str(uuid.uuid4()))]
        barrier = Barrier(2)

        def submit(path, command_id):
            barrier.wait(timeout=5)
            status, _, data = http_req(
                c.host,
                c.port,
                "POST",
                path + "/command",
                headers={**c.headers, "x-poracode-command-id": command_id},
                body=json.dumps(body).encode(),
            )
            return status, json.loads(data)

        reads = []
        overlap = False
        with ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(submit, *args) for args in commands]
            deadline = time.monotonic() + 8
            while not all(job.done() for job in futures):
                assert time.monotonic() < deadline
                if (
                    not (repo / "emit").exists()
                    and db.execute(
                        "SELECT COUNT(*) FROM remote_command_receipts WHERE state='in_progress'"
                    ).fetchone()[0]
                    >= 2
                ):
                    try:
                        db.execute("BEGIN IMMEDIATE")
                    except sqlite3.OperationalError as e:
                        assert "locked" in str(e)
                        (repo / "emit").touch()
                    else:
                        db.rollback()
                before = time.perf_counter()
                c.call("/api/projects?reads=bounded-v1")
                reads.append((time.perf_counter() - before) * 1000)
                time.sleep(0.002)
                if (repo / "writing").exists() and not any(job.done() for job in futures):
                    overlap = True
            results = [job.result() for job in futures]
        assert overlap, "agent never emitted during the import"
        assert sorted(status for status, _ in results) == [200, 409], results
        for (path, command_id), (status, value) in zip(commands, results, strict=True):
            state = db.execute(
                "SELECT state FROM remote_command_receipts WHERE command_id=?", (command_id,)
            ).fetchone()
            if status == 409:
                assert value["error"]["code"] == "session_already_imported" and state == ("failed",), (
                    value,
                    state,
                )
            else:
                assert state == ("completed",)
                assert len(c.call(path + "/history")["runtimeItems"]) == 2000
                assert c.call(path + "/command", body, 409)["error"]["code"] == "thread_already_exists"
        expect_turn(ws, tid, "alive")
        c.call(f"/api/threads/{tid}/send", {"config": {"model": "default"}, "prompt": "again"})
        expect_turn(ws, tid, "alive")
        c.call(f"/api/threads/{tid}/close", {})
        assert len(reads) > 5 and max(reads) < 10, reads
        print(
            "import and live turn survived, duplicate receipt failed cleanly, reads",
            len(reads),
            "peak ms",
            round(max(reads), 3),
        )


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
