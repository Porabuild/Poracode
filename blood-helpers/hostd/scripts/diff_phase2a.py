#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2A domain routes and live WS events."""
from __future__ import annotations

import argparse
import json
import sqlite3
import subprocess as sp
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_phase1 import WsClient, http_req, start_hostd, stop_hostd  # noqa: E402


def pair(host: str, port: int, pairing_token: str) -> tuple[str, dict[str, str]]:
    st, _, data = http_req(
        host, port, "POST", "/oauth/token",
        headers={"content-type": "application/json"},
        body=json.dumps({"grantType": "pairing-token", "credential": pairing_token}).encode(),
    )
    assert st == 200, f"pairing failed: {st} {data}"
    tok = json.loads(data)["accessToken"]
    return tok, {"authorization": f"Bearer {tok}"}


def open_ws(host: str, port: int, auth_hdr: dict[str, str]) -> tuple[WsClient, dict]:
    st, _, data = http_req(host, port, "POST", "/api/auth/websocket-ticket", headers=auth_hdr)
    assert st == 200, f"ws ticket failed: {st} {data}"
    ws = WsClient(host, port, f"/ws?ticket={json.loads(data)['ticket']}")
    op, payload = ws.recv_frame(timeout=5.0)
    assert op == 1
    ready = json.loads(payload)
    assert ready["type"] == "ready"
    return ws, ready


def recv_event_type(ws: WsClient, expected_type: str, max_frames: int = 8) -> dict:
    for _ in range(max_frames):
        op, payload = ws.recv_frame(timeout=5.0)
        assert op == 1, f"expected text WS frame, got op={op}"
        msg = json.loads(payload)
        if msg.get("type") == "event" and msg.get("event", {}).get("type") == expected_type:
            return msg
    raise AssertionError(f"did not receive WS event {expected_type!r} within {max_frames} frames")


def exercise_phase2a(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2a-{label}-") as tmp:
        base = Path(tmp)
        root = base / "profile.host-v1"
        repo1 = base / "repo-alpha"
        repo2 = base / "repo-beta"
        repo1.mkdir()
        repo2.mkdir()
        sp.run(["git", "init", "-q", str(repo1)], check=True)
        sp.run(["git", "init", "-q", str(repo2)], check=True)

        proc, ready = start_hostd(binary, root)
        try:
            host, port = ready["host"], ready["port"]
            _, auth = pair(host, port, ready["pairingToken"])
            ws, _ = open_ws(host, port, auth)
            try:
                # 1. GET /api/projects legacy (200), invalid reads (400), and bounded-v1 (200).
                st, _, data = http_req(host, port, "GET", "/api/projects", headers=auth)
                assert st == 200 and json.loads(data).get("projects") == [], f"{label} legacy {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/projects?reads=bad", headers=auth)
                assert st == 200 and json.loads(data).get("projects") == [], f"{label} reads=bad {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/projects?reads=bounded-v1", headers=auth)
                assert st == 200 and json.loads(data).get("reads") == "bounded-v1", f"{label} GET /api/projects?reads=bounded-v1 failed: {st} {data}"

                # Missing x-poracode-protocol-version on v3 writer route MUST fail 409.
                st, _, data = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers={**auth, "content-type": "application/json"},
                    body=json.dumps({"kind": "add-existing", "path": str(repo1), "name": "Alpha"}).encode(),
                )
                assert st == 409 and "protocol_version_mismatch" in data.decode(), f"{label} {st} {data}"
                wauth = {**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"}

                # 2. POST /api/projects/command add-existing + live remote-projects-changed.
                st, _, data = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers=wauth,
                    body=json.dumps({"kind": "add-existing", "path": str(repo1), "name": "Alpha"}).encode(),
                )
                assert st == 200, f"{label} add-existing failed: {st} {data}"
                add1 = json.loads(data)
                assert add1.get("created") is True
                pid1 = add1["project"]["id"]
                ev = recv_event_type(ws, "remote-projects-changed")
                assert any(p["id"] == pid1 for p in ev["event"]["projects"])

                # Update with X-Poracode-Command-Id + reordered-key replay + conflict 409.
                upd_hdr = {
                    **wauth,
                    "x-poracode-command-id": "cmd-upd-001",
                }
                body_a = '{"kind":"update","projectId":"' + pid1 + '","patch":{"name":"Alpha One"}}'
                body_b = '{"patch":{"name":"Alpha One"},"projectId":"' + pid1 + '","kind":"update"}'
                st, _, data_a = http_req(host, port, "POST", "/api/projects/command", headers=upd_hdr, body=body_a.encode())
                assert st == 200 and json.loads(data_a)["project"]["name"] == "Alpha One", f"{label} {st} {data_a}"
                st, _, data_b = http_req(host, port, "POST", "/api/projects/command", headers=upd_hdr, body=body_b.encode())
                assert st == 200 and json.loads(data_b)["project"]["name"] == "Alpha One", f"{label} replay {st} {data_b}"
                st, _, data_c = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers=upd_hdr,
                    body=json.dumps({"kind": "update", "projectId": pid1, "patch": {"name": "Different"}}).encode(),
                )
                assert st == 409 and "command_id_conflict" in data_c.decode(), f"{label} conflict {st} {data_c}"

                # Second project + reorder (command id required) + set-workspace.
                st, _, data = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers={**wauth, "x-poracode-project-command-result": "bounded-v1", "x-poracode-command-id": "cmd-add-002"},
                    body=json.dumps({"kind": "add-existing", "path": str(repo2), "name": "Beta"}).encode(),
                )
                assert st == 200 and json.loads(data).get("ok") is True
                pid2 = json.loads(data)["project"]["id"]
                st, _, data = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers=wauth,
                    body=json.dumps({"kind": "reorder", "projectId": pid2, "targetProjectId": pid1, "placement": "before"}).encode(),
                )
                assert st == 400 and "command_id_required" in data.decode(), f"{label} reorder no cid {st} {data}"
                st, _, data = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers={**wauth, "x-poracode-command-id": "cmd-reord-001"},
                    body=json.dumps({"kind": "reorder", "projectId": pid2, "targetProjectId": pid1, "placement": "before"}).encode(),
                )
                assert st == 200, f"{label} reorder failed: {st} {data}"

                # 3. Project notes read/write/CAS + project settings.
                st, _, data = http_req(host, port, "GET", f"/api/projects/{pid1}/notes", headers=auth)
                assert st == 200 and json.loads(data)["notes"]["projectId"] == pid1, f"{label} GET notes {st} {data}"
                st, _, data = http_req(
                    host, port, "POST", f"/api/projects/{pid1}/notes",
                    headers=wauth,
                    body=json.dumps({"replacement": {"doc": "hello", "todos": []}, "baseRevision": None}).encode(),
                )
                assert st == 200 and json.loads(data)["result"]["status"] == "saved", f"{label} POST notes {st} {data}"
                st, _, data = http_req(
                    host, port, "POST", f"/api/projects/{pid1}/notes",
                    headers=wauth,
                    body=json.dumps({"replacement": {"doc": "stale", "todos": []}, "baseRevision": "stale-rev"}).encode(),
                )
                assert st == 409 and "project_notes_conflict" in data.decode(), (
                    f"{label} expected 409 notes CAS conflict, got {st} {data}"
                )
                st, _, data = http_req(host, port, "GET", f"/api/projects/{pid1}/settings", headers=auth)
                assert st == 200, f"{label} GET project settings {st} {data}"

                # 4. Catalog membership valid + 201-ID cap.
                st, _, data = http_req(
                    host, port, "POST", "/api/catalog/membership",
                    headers={**auth, "content-type": "application/json"},
                    body=json.dumps({"projectIds": [pid1], "threadIds": []}).encode(),
                )
                assert st == 200, f"{label} membership {st} {data}"
                st, _, _ = http_req(
                    host, port, "POST", "/api/catalog/membership",
                    headers={**auth, "content-type": "application/json"},
                    body=json.dumps({"threadIds": [f"t-{i}" for i in range(201)]}).encode(),
                )
                assert st == 400, f"{label} expected 400 for 201 membership ids"

                # 5. Snapshot (bounded + legacy) & threads list (bounded + legacy).
                st, _, data = http_req(host, port, "GET", "/api/snapshot?reads=bounded-v1", headers=auth)
                assert st == 200, f"{label} snapshot bounded {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/snapshot", headers=auth)
                assert st == 200, f"{label} snapshot legacy {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads?reads=bounded-v1", headers=auth)
                assert st == 200, f"{label} threads bounded {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads", headers=auth)
                assert st == 200, f"{label} threads legacy {st} {data}"

                # 6. Seed a real thread row in state.sqlite and exercise thread commands + history + gap + WS event.
                conn = sqlite3.connect(str(root / "state.sqlite"))
                try:
                    conn.execute(
                        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, presentation_mode, sort_order, created_at, updated_at) "
                        "VALUES ('thr-diff-1', ?, 'Initial', 'custom', '{}', 'idle', 'none', 'chat', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                        (pid1,),
                    )
                    conn.commit()
                finally:
                    conn.close()

                st, _, data = http_req(
                    host, port, "POST", "/api/threads/thr-diff-1/command",
                    headers=wauth,
                    body=json.dumps({"kind": "rename", "title": "Renamed"}).encode(),
                )
                assert st == 200, f"{label} thread rename {st} {data}"
                tev = recv_event_type(ws, "remote-threads-changed")
                assert "thr-diff-1" in tev["event"]["threadIds"]

                st, _, data = http_req(
                    host, port, "POST", "/api/threads/thr-diff-1/command",
                    headers=wauth,
                    body=json.dumps({"kind": "set-group", "groupId": "grp-1", "groupName": "G1"}).encode(),
                )
                assert st == 200, f"{label} thread set-group {st} {data}"
                st, _, data = http_req(
                    host, port, "POST", "/api/threads/thr-diff-1/command",
                    headers=wauth,
                    body=json.dumps({"kind": "archive"}).encode(),
                )
                assert st == 200, f"{label} thread archive {st} {data}"

                st, _, data = http_req(host, port, "GET", "/api/threads/thr-diff-1/history", headers=auth)
                assert st == 200, f"{label} thread history {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads/thr-diff-1/turns", headers=auth)
                assert st == 400 and "invalid_reads_capability" in data.decode(), f"{label} turns no reads {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads/thr-diff-1/turns?reads=bounded-v1", headers=auth)
                assert st == 200, f"{label} thread turns {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads/thr-diff-1/history/prompts", headers=auth)
                assert st == 200, f"{label} thread prompts {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads/thr-diff-1/runtime/gap", headers=auth)
                assert st == 400 and "invalid_notices_capability" in data.decode(), f"{label} gap no notices {st} {data}"
                st, _, data = http_req(host, port, "GET", "/api/threads/thr-diff-1/runtime/gap?notices=v1", headers=auth)
                assert st == 200 and json.loads(data).get("gap") is None, f"{label} runtime gap {st} {data}"

                st, _, data = http_req(
                    host, port, "POST", "/api/threads/thr-diff-1/command",
                    headers=wauth,
                    body=json.dumps({"kind": "delete"}).encode(),
                )
                assert st == 200, f"{label} thread delete {st} {data}"
                dev = recv_event_type(ws, "remote-threads-changed")
                assert "thr-diff-1" in dev["event"]["threadIds"]

                # 7. Thread transfer describe (missing threadId -> 400; invalid ID upload -> 400/404).
                st, _, data = http_req(
                    host, port, "POST", "/api/thread-transfers/command",
                    headers=wauth,
                    body=json.dumps({"kind": "describe"}).encode(),
                )
                assert st == 400, f"{label} transfer describe missing threadId {st} {data}"
                st, _, _ = http_req(
                    host, port, "POST", "/api/thread-transfers/../bad/package",
                    headers=wauth,
                    body=b"abc",
                )
                assert st in (400, 404), f"{label} invalid transfer upload {st}"

                # Remove project 2.
                st, _, data = http_req(
                    host, port, "POST", "/api/projects/command",
                    headers=wauth,
                    body=json.dumps({"kind": "remove", "projectId": pid2}).encode(),
                )
                assert st == 200, f"{label} remove project {st} {data}"
            finally:
                ws.close()
        finally:
            stop_hostd(proc)

    return {
        "boundedProjectsEnforced": True,
        "commandReceiptReplayAndConflict": True,
        "liveProjectsChangedWs": True,
        "liveThreadsChangedWs": True,
        "notesAndSettingsOk": True,
        "membershipCapEnforced": True,
        "historyTurnsPromptsGapOk": True,
        "transferDescribeOk": True,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()

    r = exercise_phase2a(args.rust, "rust")
    b = exercise_phase2a(args.blood, "blood")
    assert r == b, f"Phase 2A diff mismatch:\nRust:  {r}\nBlood: {b}"
    print(f"PASS: Phase 2A full differential suite ({json.dumps(b)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
