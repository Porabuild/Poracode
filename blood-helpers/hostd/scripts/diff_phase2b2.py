#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2B-2 device workspace and preview routes."""
from __future__ import annotations

import argparse
import json
import socket
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_phase1 import http_req, start_hostd, stop_hostd  # noqa: E402
from diff_phase2a import pair  # noqa: E402


def err_code(data: bytes) -> str:
    try:
        parsed = json.loads(data)
        err = parsed.get("error")
        if isinstance(err, dict):
            return str(err.get("code", ""))
    except Exception:
        pass
    return ""


def raw_ws_upgrade_status(host: str, port: int, target: str) -> tuple[int, str]:
    with socket.create_connection((host, port), timeout=5) as sock:
        req = (
            f"GET {target} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        sock.sendall(req.encode("utf-8"))
        chunks = []
        sock.settimeout(3)
        while True:
            try:
                buf = sock.recv(4096)
            except socket.timeout:
                break
            if not buf:
                break
            chunks.append(buf)
            if b"\r\n\r\n" in b"".join(chunks):
                break
        raw = b"".join(chunks)
        head, _, body = raw.partition(b"\r\n\r\n")
        status = int(head.split(b" ", 2)[1])
        return status, err_code(body)


def exercise_phase2b2(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2b2-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        proc, ready = start_hostd(binary, root)
        try:
            host, port = ready["host"], ready["port"]
            _, auth = pair(host, port, ready["pairingToken"])
            wauth = {**auth, "x-poracode-protocol-version": "17"}
            jauth = {**auth, "content-type": "application/json"}
            jwauth = {**wauth, "content-type": "application/json"}

            # 1. device-inventory
            st, _, data = http_req(host, port, "GET", "/api/devices")
            assert st == 401 and err_code(data) == "missing_access_token", f"{label} unauth inventory: {st} {data}"
            st, _, data = http_req(host, port, "GET", "/api/devices", headers=auth)
            assert st == 200, f"{label} inventory: {st} {data}"
            inv = json.loads(data)
            assert inv["version"] == 1
            gen = inv["generation"]
            assert isinstance(gen, str) and len(gen) > 0
            plats = sorted(p["platform"] for p in inv["platforms"])
            assert plats == ["android", "ios"], f"{label} platforms: {plats}"
            assert isinstance(inv["devices"], list)

            # 2. device-create-duo protocol gate (do not create a real simulator)
            st, _, data = http_req(host, port, "POST", "/api/devices/duo", headers=jauth, body=b"{}")
            assert st == 409 and err_code(data) == "protocol_version_mismatch", f"{label} duo proto: {st} {data}"

            # 3. device-attach validation
            st, _, data = http_req(host, port, "POST", "/api/threads/t1/devices", headers=jauth, body=b"{}")
            assert st == 400 and err_code(data) == "invalid_request", f"{label} attach empty: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices", headers=jauth,
                body=json.dumps({
                    "version": 1, "generation": gen, "deviceId": "android:none",
                    "access": "view", "agentAccess": "control",
                }).encode(),
            )
            assert st == 400 and err_code(data) == "invalid_request", f"{label} attach escalate: {st} {data}"
            stale_uuid = "00000000-0000-0000-0000-000000000000"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices", headers=jauth,
                body=json.dumps({
                    "version": 1, "generation": "stale-gen", "deviceId": "android:none",
                    "access": "view", "agentAccess": "none",
                }).encode(),
            )
            assert st == 400 and err_code(data) == "invalid_request", f"{label} attach non-uuid: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices", headers=jauth,
                body=json.dumps({
                    "version": 1, "generation": stale_uuid, "deviceId": "android:none",
                    "access": "view", "agentAccess": "none",
                }).encode(),
            )
            assert st == 409 and err_code(data) == "stale_device_generation", f"{label} attach stale: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices", headers=jauth,
                body=json.dumps({
                    "version": 1, "generation": gen, "deviceId": "android:missing-avd",
                    "access": "view", "agentAccess": "none",
                }).encode(),
            )
            assert st == 404 and err_code(data) == "device_not_found", f"{label} attach missing: {st} {data}"

            # 4. device-adopt-session
            st, _, data = http_req(host, port, "POST", "/api/threads/t1/devices/adopt", headers=jauth, body=b"{}")
            assert st == 409 and err_code(data) == "protocol_version_mismatch", f"{label} adopt proto: {st} {data}"
            st, _, data = http_req(host, port, "POST", "/api/threads/t1/devices/adopt", headers=jwauth, body=b"{}")
            assert st == 200 and json.loads(data) == {"session": None}, f"{label} adopt ok: {st} {data}"

            # 5. frame / inspect / action / detach on missing session
            st, _, data = http_req(host, port, "GET", "/api/threads/t1/devices/missing/frame", headers=auth)
            assert st == 410 and err_code(data) == "device_session_expired", f"{label} frame: {st} {data}"
            st, _, data = http_req(host, port, "GET", "/api/threads/t1/devices/missing/accessibility", headers=auth)
            assert st == 410 and err_code(data) == "device_session_expired", f"{label} inspect: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/actions", headers=jauth,
                body=b'{"kind":"key","key":"home"}',
            )
            assert st == 409 and err_code(data) == "protocol_version_mismatch", f"{label} action proto: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/actions", headers=jwauth,
                body=b'{"kind":"key","key":"home"}',
            )
            assert st == 410 and err_code(data) == "device_session_expired", f"{label} action: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/detach", headers=jauth, body=b"{}",
            )
            assert st == 200 and json.loads(data) == {"ok": True}, f"{label} detach: {st} {data}"

            # 6. Preview routes
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/preview/v1", headers=jauth,
                body=json.dumps({"version": 2, "generation": gen}).encode(),
            )
            assert st == 400 and err_code(data) == "invalid_request", f"{label} preview bad ver: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/preview/v1", headers=jauth,
                body=json.dumps({"version": 1, "generation": "wrong"}).encode(),
            )
            assert st == 400 and err_code(data) == "invalid_request", f"{label} preview non-uuid: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/preview/v1", headers=jauth,
                body=json.dumps({"version": 1, "generation": stale_uuid}).encode(),
            )
            assert st == 409 and err_code(data) == "stale_device_generation", f"{label} preview stale: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/threads/t1/devices/missing/preview/v1", headers=jauth,
                body=json.dumps({"version": 1, "generation": gen}).encode(),
            )
            assert st == 410 and err_code(data) == "device_session_expired", f"{label} preview expired lease: {st} {data}"

            for path, payload in (
                ("/api/threads/t1/devices/s1/preview/v1/renew", {"version": 1, "previewId": "missing"}),
                ("/api/threads/t1/devices/s1/preview/v1/close", {"version": 1, "previewId": "missing"}),
                ("/api/threads/t1/devices/s1/preview/v1/websocket-ticket", {"version": 1, "previewId": "missing", "channel": "android"}),
            ):
                st, _, data = http_req(host, port, "POST", path, headers=jauth, body=json.dumps(payload).encode())
                assert st == 400 and err_code(data) == "invalid_request", f"{label} non-uuid {path}: {st} {data}"
                payload_uuid = {**payload, "previewId": stale_uuid}
                st, _, data = http_req(host, port, "POST", path, headers=jauth, body=json.dumps(payload_uuid).encode())
                assert st == 410 and err_code(data) == "device_preview_expired", f"{label} {path}: {st} {data}"

            for path in (
                "/api/threads/t1/devices/s1/preview/v1/vendor/serve-emu/api",
                "/api/threads/t1/devices/s1/preview/v1/vendor/serve-emu/api/devices",
                "/api/threads/t1/devices/s1/preview/v1/vendor/serve-sim/api",
                "/api/threads/t1/devices/s1/preview/v1/vendor/serve-sim/helper/d1/config",
                "/api/threads/t1/devices/s1/preview/v1/vendor/serve-sim/helper/d1/stream.avcc",
            ):
                st, _, data = http_req(host, port, "GET", f"{path}?previewId=missing", headers=auth)
                assert st == 410 and err_code(data) == "device_preview_expired", f"{label} {path}: {st} {data}"
            st, _, data = http_req(
                host, port, "GET", "/api/threads/t1/devices/s1/preview/v1/vendor/serve-emu/api", headers=auth,
            )
            assert st == 400 and err_code(data) == "invalid_request", f"{label} preview missing q: {st} {data}"

            # 7. Preview WS ticket gate
            st, code = raw_ws_upgrade_status(
                host, port, "/api/threads/t1/devices/s1/preview/v1/vendor/serve-emu/ws?device=android:x&ticket=bad",
            )
            assert st == 401 and code == "invalid_device_preview_ticket", f"{label} ws ticket: {st} {code}"

            return {
                "inventoryOk": True,
                "attachValidationOk": True,
                "adoptAndSessionErrorsOk": True,
                "previewRoutesOk": True,
                "previewWsGateOk": True,
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()
    rust_res = exercise_phase2b2(args.rust.resolve(), "rust")
    blood_res = exercise_phase2b2(args.blood.resolve(), "blood")
    assert rust_res == blood_res, f"mismatch:\nrust={rust_res}\nblood={blood_res}"
    print(f"OK: diff_phase2b2 passed ({json.dumps(blood_res)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
