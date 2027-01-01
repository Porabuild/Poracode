"""Exercise both owner implementations on a private loopback listener."""

import json
import subprocess
import sys
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from diff_integration_phase6_live import Client, event_until, host


def until(ws, kind):
    while True:
        frame = json.loads(ws.recv_frame()[1])
        if frame.get("type") == kind:
            return frame


def terminal(binary):
    with (
        host(binary, flags=["--host-control"]) as (c, project, root),
        closing(c.ws()) as ws,
        closing(c.ws()) as observer,
    ):
        tid = str(uuid.uuid4())
        c.call(
            "/api/terminal/start",
            {"shellId": tid, "projectLocation": project["location"], "initialSize": {"cols": 90, "rows": 24}},
        )
        issued = subprocess.check_output(
            [binary, "--ssh-pair", "--root", root, "--scope", "viewer"],
            env={"HOME": str(root.parent), "PATH": "/usr/bin:/bin"},
            timeout=10,
        )
        pair = parse_qs(urlparse(json.loads(issued)["pairingUrl"]).fragment)["token"][0]
        viewer = Client(dict(c.ready, pairingToken=pair))
        viewer.call(
            f"/api/threads/{tid}/requests/resolve",
            {"requestId": "no", "method": "prompt", "response": {}},
            403,
        )
        with closing(viewer.ws()) as readonly:
            readonly.send_text({"type": "terminal-input", "id": tid, "data": "echo forbidden-viewer-input\r"})
            readonly.send_text({"type": "ping", "id": "viewer-barrier"})
            until(readonly, "pong")
        ws.send_text({"type": "terminal-watch", "id": tid})
        ws.send_text(
            {
                "type": "terminal-input",
                "id": tid,
                "data": "printf '%06000d🌍\\n' 42; printf 'wake-%s\\n' done\r",
            }
        )
        event_until(ws, tid, lambda _, data: "wake-done" in data)
        sync = {"version": 2, "watchId": "full", "maxChunkBytes": 1024, "maxWindowBytes": 1024}
        ws.send_text({"type": "terminal-watch", "id": tid, "cursorSync": sync})
        text = ""
        index = 0
        while True:
            frame = until(ws, "terminal-watch-baseline-chunk")
            part = frame["cursorSync"]
            assert frame["id"] == tid and part["watchId"] == "full" and part["version"] == 2
            assert len(json.dumps(frame, separators=(",", ":"), ensure_ascii=False).encode()) <= 1024
            assert part["chunkIndex"] == index and not part["resumeServed"]
            assert part["terminalColumns"] == 90, part.keys()
            assert part["fromCursor"] == len(text.encode("utf-16-le")) // 2
            text += part["data"]
            assert part["toCursor"] == len(text.encode("utf-16-le")) // 2
            index += 1
            if index == part["chunkCount"]:
                break

            def ack(watch, part=part):
                ws.send_text(
                    {
                        "type": "terminal-watch-baseline-ack",
                        "id": tid,
                        "cursorSync": {"version": 2, "watchId": watch, "throughCursor": part["toCursor"]},
                    }
                )

            ack("other")
            ws.send_text({"type": "ping", "id": "barrier"})
            while True:
                notice = json.loads(ws.recv_frame()[1])
                assert notice["type"] != "terminal-watch-baseline-chunk", "window exceeded"
                if notice["type"] == "pong":
                    break
            ack("full")
        assert index > 2 and "42🌍" in text and "forbidden-viewer-input" not in text
        resume = {"cursor": part["toCursor"], "generation": part["generation"]}
        ws.send_text(
            {"type": "terminal-watch", "id": tid, "cursorSync": dict(sync, watchId="next", resume=resume)}
        )
        resumed = until(ws, "terminal-watch-baseline-chunk")["cursorSync"]
        assert resumed["resumeServed"] and resumed["fromCursor"] == resume["cursor"]
        ws.send_text({"type": "terminal-input", "id": tid, "data": "printf 'after-%s\\n' resume\r"})
        assert "after-resume" in event_until(ws, tid, lambda _, data: "after-resume" in data)
        observer.send_text({"type": "ping"})
        while True:
            notice = json.loads(observer.recv_frame()[1])
            assert notice["type"] != "terminal-output"
            if notice["type"] == "pong":
                break
        c.call(f"/api/threads/{tid}/terminal/close", {})
        print(binary.name, "v2 baseline, ACK window, resume and terminal input OK", flush=True)


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        terminal(Path(arg))
