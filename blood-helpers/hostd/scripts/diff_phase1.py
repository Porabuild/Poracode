#!/usr/bin/env python3
"""Comprehensive Rust-vs-Blood differential suite for Phase 1 poracode-hostd."""
from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import sqlite3
import struct
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import (  # noqa: E402,F401
    ROOT,
    WsClient,
    http_req,
    ipc_recv,
    ipc_send,
    make_self_signed_cert,
    read_line_with_timeout,
    recv_exact,
    start_hostd,
    stop_hostd,
)


def check_cli_smoke(rust_bin: Path, blood_bin: Path) -> None:
    r_miss = sp.run([str(rust_bin), "--read-schema-version"], capture_output=True, text=True, timeout=10)
    b_miss = sp.run([str(blood_bin), "--read-schema-version"], capture_output=True, text=True, timeout=10)
    assert r_miss.returncode != 0 and b_miss.returncode != 0, (
        f"--read-schema-version without --database must fail: rust={r_miss.returncode} blood={b_miss.returncode}"
    )
    with tempfile.TemporaryDirectory(prefix="poracode-cli-smoke-") as tmp:
        res_dir = Path(tmp) / "resources"
        res_dir.mkdir()
        r_hp = sp.run([str(rust_bin), "--helper-plan-v1", str(res_dir)], capture_output=True, text=True, check=True, timeout=10)
        b_hp = sp.run([str(blood_bin), "--helper-plan-v1", str(res_dir)], capture_output=True, text=True, check=True, timeout=10)
        r_obj = json.loads(r_hp.stdout)
        b_obj = json.loads(b_hp.stdout)
        assert sorted(r_obj.keys()) == sorted(b_obj.keys()) == ["paths", "status"], (
            f"--helper-plan-v1 keys mismatch: {r_obj!r} vs {b_obj!r}"
        )
        assert r_obj["status"]["requestedBackend"] == b_obj["status"]["requestedBackend"]
    print("PASS: --read-schema-version arg enforcement + --helper-plan-v1 parity")


def check_hello(rust_bin: Path, blood_bin: Path) -> None:
    r = sp.run([str(rust_bin), "--hello"], capture_output=True, text=True, check=True, timeout=10)
    b = sp.run([str(blood_bin), "--hello"], capture_output=True, text=True, check=True, timeout=10)
    assert r.stderr == "" and b.stderr == "", f"unexpected stderr: {r.stderr!r} vs {b.stderr!r}"
    ro = json.loads(r.stdout)
    bo = json.loads(b.stdout)
    assert ro == bo, f"--hello mismatch:\nRust:  {ro}\nBlood: {bo}"
    validator = (
        "import { spec } from './scripts/prepare-hostd.mjs';"
        f"spec.validateHello({json.dumps(bo)}, 'blood', spec.expectedVersion());"
    )
    sp.run(["node", "--input-type=module", "-e", validator], cwd=ROOT, check=True, timeout=10)
    print("PASS: --hello exact parity + prepare-hostd.mjs validateHello")


def check_macos_linkage(blood_bin: Path) -> None:
    if sys.platform != "darwin":
        return
    out = sp.check_output(["otool", "-L", str(blood_bin)], text=True)
    assert "/opt/homebrew" not in out and "/usr/local" not in out, (
        f"unexpected dynamic Homebrew/local dependency in {blood_bin}:\n{out}"
    )
    print("PASS: otool -L reports zero Homebrew/.dylib dependencies")


def check_framed_ipc(binary: Path, label: str) -> None:
    with tempfile.TemporaryDirectory(prefix=f"poracode-fipc-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        proc, ready = start_hostd(binary, root, ["--framed-ipc"])
        try:
            assert "framedIpc" in ready and "desktopIpc" not in ready, (
                f"{label}: expected framedIpc only in ready: {ready}"
            )
            ipc = ready["framedIpc"]
            assert ipc["transport"] == "tcp" and ipc["host"] == "127.0.0.1", (
                f"{label}: unexpected framedIpc endpoint: {ipc}"
            )
            assert ipc.get("tokenGenerated") is True and ipc.get("token"), (
                f"{label}: expected generated framedIpc token: {ipc}"
            )
            with socket.create_connection((ipc["host"], ipc["port"]), timeout=5) as s:
                h = ipc_recv(s)
                assert h == {"kind": "hello", "protocolVersion": 1, "role": "host"}, (
                    f"{label}: unexpected host hello: {h}"
                )
                ipc_send(s, {"kind": "hello", "protocolVersion": 1, "role": "supervisor", "token": ipc["token"]})
                ipc_send(s, {"id": "1", "operation": "ping", "payload": {}})
                pr = ipc_recv(s)
                assert pr["id"] == "1" and pr["ok"] is True, f"{label}: ping failed: {pr}"
                res = pr["result"]
                assert res["pong"] is True
                assert res["hostRootId"] == ready["custody"]["hostRootId"]
                assert res["fencingEpoch"] == ready["custody"]["fencingEpoch"]
        finally:
            stop_hostd(proc, use_sigterm=True)
    print(f"PASS: --framed-ipc handshake + ping ({label})")


def exercise_core(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff-{label}-") as tmp:
        base = Path(tmp)
        root = base / "profile.host-v1"
        hook_secret = "hook-secret-diff-test"
        proc, ready = start_hostd(binary, root, ["--hook-ingress", "--hook-secret", hook_secret])
        try:
            assert ready["type"] == "ready"
            assert "desktopIpc" not in ready and "framedIpc" not in ready, (
                f"{label}: plain --serve must omit desktopIpc and framedIpc: {ready}"
            )
            host, port = ready["host"], ready["port"]
            pairing = ready["pairingToken"]

            # /healthz & /metrics
            st, _, data = http_req(host, port, "GET", "/healthz")
            assert st == 200 and json.loads(data) == {"ok": True}
            st, _, data = http_req(host, port, "GET", "/metrics")
            metrics = json.loads(data)
            assert st == 200 and metrics["ownerGeneration"] == ready["ownerGeneration"]
            assert metrics["ok"] is True

            # /.well-known/poracode/environment v17
            st, _, data = http_req(host, port, "GET", "/.well-known/poracode/environment")
            env1 = json.loads(data)
            assert st == 200 and env1["protocolVersion"] == 17
            desktop_id_1 = env1["desktopId"]
            assert desktop_id_1
            assert env1["kind"] == "poracode-hostd" and env1["runtime"] == "poracode-hostd"
            assert isinstance(env1["capabilities"], dict) and "boundedReads" in env1["capabilities"]
            assert isinstance(env1["hostdCapabilities"], list) and "owner-lease-v1" in env1["hostdCapabilities"]
            assert env1["auth"]["policy"] == "remote-reachable"
            assert env1["endpoints"]["httpBaseUrl"].startswith("http://")
            assert env1["endpoints"]["wsBaseUrl"].startswith("ws://")
            assert env1["schemaVersion"] == ready["schemaVersion"]
            assert isinstance(env1["toolPresentation"], dict)

            # Non-loopback /metrics is forbidden only from non-loopback; on loopback verify schema.
            # Concurrent second owner MUST fail closed.
            second = sp.run(
                [str(binary), "--serve", "--root", str(root), "--host", "127.0.0.1", "--port", "0", "--exit-on-stdin-eof"],
                input="", capture_output=True, text=True, timeout=15,
            )
            assert second.returncode != 0, f"{label}: second owner succeeded"

            # Pairing -> /oauth/token -> access bearer
            st, _, data = http_req(
                host, port, "POST", "/oauth/token",
                headers={"content-type": "application/json"},
                body=json.dumps({"grantType": "pairing-token", "credential": pairing}).encode(),
            )
            assert st == 200, f"{label} pairing exchange failed: {st} {data}"
            tok = json.loads(data)
            access = tok["accessToken"]
            refresh = tok["refreshToken"]
            auth_hdr = {"authorization": f"Bearer {access}"}

            # Reusing single-use pairing token MUST fail 401.
            st, _, _ = http_req(
                host, port, "POST", "/oauth/token",
                headers={"content-type": "application/json"},
                body=json.dumps({"grantType": "pairing-token", "credential": pairing}).encode(),
            )
            assert st == 401

            # Settings GET -> PUT -> WS ticket -> /ws subscribe + live event + ping/pong
            st, _, data = http_req(host, port, "POST", "/api/auth/websocket-ticket", headers=auth_hdr)
            assert st == 200, f"{label} ws ticket failed: {st} {data}"
            ticket = json.loads(data)["ticket"]
            ws = WsClient(host, port, f"/ws?ticket={ticket}")
            try:
                op, payload = ws.recv_frame()
                assert op == 1
                ready_msg = json.loads(payload)
                assert ready_msg["type"] == "ready"
                epoch = ready_msg["epoch"]
                seq0 = ready_msg["seq"]

                ws.send_text({"type": "ping", "id": "p1", "sentAt": 42})
                op, payload = ws.recv_frame()
                pong = json.loads(payload)
                assert op == 1 and pong["type"] == "pong" and pong.get("id") == "p1"

                # Local-only events (agent-event, settings-updated) bump local bus seq
                # in /metrics without leaking onto paired remote /ws connections.
                st, _, data = http_req(host, port, "GET", "/metrics")
                assert st == 200
                seq_before_hook = json.loads(data)["remote"]["lastEventSeq"]

                # Hook ingress: unauthorized 401, old version 426, valid 202.
                st, _, _ = http_req(
                    host, port, "POST", "/v1/agent-event",
                    headers={"content-type": "application/json", "authorization": "Bearer wrong"},
                    body=b"{}",
                )
                assert st == 401
                st, _, _ = http_req(
                    host, port, "POST", "/v1/agent-event",
                    headers={"content-type": "application/json", "authorization": f"Bearer {hook_secret}"},
                    body=json.dumps({
                        "protocolVersion": 0, "agentKind": "x", "pluginVersion": "1",
                        "threadId": "t1", "ts": 1000, "intent": "session.started",
                    }).encode(),
                )
                assert st == 426, f"{label} expected 426 for old hook protocol, got {st}"
                st, _, _ = http_req(
                    host, port, "POST", "/v1/agent-event",
                    headers={"content-type": "application/json", "authorization": f"Bearer {hook_secret}"},
                    body=json.dumps({
                        "protocolVersion": 1, "agentKind": "x", "pluginVersion": "1",
                        "threadId": "t1", "ts": 1000, "intent": "session.started",
                    }).encode(),
                )
                assert st == 202, f"{label} expected 202 for valid hook, got {st}"

                st, _, data = http_req(host, port, "GET", "/metrics")
                seq_after_hook = json.loads(data)["remote"]["lastEventSeq"]
                assert seq_after_hook == seq_before_hook + 1, (
                    f"{label} expected local lastEventSeq {seq_before_hook + 1}, got {seq_after_hook}"
                )
                ws.send_text({"type": "ping", "id": "after-hook", "sentAt": 43})
                op, payload = ws.recv_frame(timeout=5.0)
                pong2 = json.loads(payload)
                assert op == 1 and pong2.get("type") == "pong" and pong2.get("id") == "after-hook", (
                    f"{label} agent-event leaked onto paired WS stream: {pong2}"
                )

                # GET/PUT /api/settings + CAS 409 + local seq bump without paired WS leak.
                st, _, data = http_req(host, port, "GET", "/api/settings", headers=auth_hdr)
                assert st == 200, f"{label} GET /api/settings failed: {st} {data}"
                s0 = json.loads(data)
                ver0 = s0.get("version", s0.get("settingsVersion", 0))
                st, _, data = http_req(
                    host, port, "PUT", "/api/settings",
                    headers={**auth_hdr, "content-type": "application/json"},
                    body=json.dumps({"settings": {"theme": "dark"}, "expectedVersion": ver0}).encode(),
                )
                assert st == 200, f"{label} PUT /api/settings failed: {st} {data}"
                s1 = json.loads(data)
                assert s1["version"] == ver0 + 1 and s1["settingsVersion"] == ver0 + 1
                st, _, data = http_req(host, port, "GET", "/metrics")
                seq_after_settings = json.loads(data)["remote"]["lastEventSeq"]
                assert seq_after_settings == seq_after_hook + 1, (
                    f"{label} expected local lastEventSeq {seq_after_hook + 1}, got {seq_after_settings}"
                )
                ws.send_text({"type": "ping", "id": "after-settings", "sentAt": 44})
                op, payload = ws.recv_frame(timeout=5.0)
                pong3 = json.loads(payload)
                assert op == 1 and pong3.get("type") == "pong" and pong3.get("id") == "after-settings", (
                    f"{label} settings-updated leaked onto paired WS stream: {pong3}"
                )
                st, _, data = http_req(
                    host, port, "PUT", "/api/settings",
                    headers={**auth_hdr, "content-type": "application/json"},
                    body=json.dumps({"settings": {"theme": "light"}, "expectedVersion": ver0}).encode(),
                )
                assert st == 409, f"{label} expected 409 settings conflict, got {st} {data}"

                # GET /api/v1/auth/sessions lists active session without leaking token hashes.
                st, _, data = http_req(host, port, "GET", "/api/v1/auth/sessions", headers=auth_hdr)
                assert st == 200, f"{label} GET /api/v1/auth/sessions failed: {st} {data}"
                sessions_obj = json.loads(data)
                assert any(s["id"] == tok["sessionId"] for s in sessions_obj["sessions"])
                assert "tokenHash" not in data.decode("utf-8")

                # Reconnect with wrong epoch -> resync-required
                st, _, data = http_req(host, port, "POST", "/api/auth/websocket-ticket", headers=auth_hdr)
                t2 = json.loads(data)["ticket"]
                ws2 = WsClient(host, port, f"/ws?ticket={t2}&afterSeq={seq0}&epoch=wrong-epoch")
                try:
                    _ = ws2.recv_frame()  # ready
                    _, rpayload = ws2.recv_frame()
                    assert json.loads(rpayload)["type"] == "resync-required"
                finally:
                    ws2.close()

                # Refresh rotation + reuse revocation (must close WS with 1008 or deny bearer).
                st, _, data = http_req(
                    host, port, "POST", "/oauth/token",
                    headers={"content-type": "application/json"},
                    body=json.dumps({"grantType": "refresh_token", "refreshToken": refresh}).encode(),
                )
                assert st == 200, f"{label} refresh failed: {st} {data}"
                tok2 = json.loads(data)
                # Touch successor access token to close 24h replay grace.
                st, _, _ = http_req(
                    host, port, "GET", "/api/settings",
                    headers={"authorization": f"Bearer {tok2['accessToken']}"},
                )
                assert st == 200
                # Reusing original refresh token MUST revoke session family (401).
                st, _, _ = http_req(
                    host, port, "POST", "/oauth/token",
                    headers={"content-type": "application/json"},
                    body=json.dumps({"grantType": "refresh_token", "refreshToken": refresh}).encode(),
                )
                assert st == 401
                st, _, _ = http_req(
                    host, port, "GET", "/api/settings",
                    headers={"authorization": f"Bearer {tok2['accessToken']}"},
                )
                assert st == 401
            finally:
                ws.close()
        finally:
            stop_hostd(proc, use_sigterm=True)

        # Verify --read-schema-version --database <state.sqlite> matches ready.schemaVersion.
        db_file = root / "state.sqlite"
        sv = sp.run([str(binary), "--read-schema-version", "--database", str(db_file)], capture_output=True, text=True, check=True, timeout=10)
        assert json.loads(sv.stdout) == {"schemaVersion": ready["schemaVersion"]}, (
            f"{label} --read-schema-version mismatch: {sv.stdout!r} vs {ready['schemaVersion']}"
        )

        # Sibling TS lease refusal test: hold profile.host-owner.sqlite exclusively.
        ts_lease = base / "profile.host-owner.sqlite"
        conn = sqlite3.connect(str(ts_lease), isolation_level=None)
        try:
            conn.execute("PRAGMA locking_mode = EXCLUSIVE")
            conn.execute("BEGIN EXCLUSIVE")
            conn.execute("CREATE TABLE IF NOT EXISTS t (k TEXT PRIMARY KEY)")
            blocked = sp.run(
                [str(binary), "--serve", "--root", str(root), "--host", "127.0.0.1", "--port", "0", "--exit-on-stdin-eof"],
                input="", capture_output=True, text=True, timeout=15,
            )
            assert blocked.returncode != 0, f"{label}: ignored active TS sibling lease"
            conn.execute("ROLLBACK")
        finally:
            conn.close()
        ts_lease.unlink(missing_ok=True)

        # Restart with TLS + probe fingerprint parity + DELETE /api/v1/auth/sessions/:id.
        cert, key, expected_fp = make_self_signed_cert(base)
        proc2, ready2 = start_hostd(binary, root, ["--tls-cert", str(cert), "--tls-key", str(key)])
        try:
            assert ready2["ownerGeneration"] != ready["ownerGeneration"]
            assert ready2.get("tls") is True
            st, _, data = http_req(
                ready2["host"], ready2["port"], "GET", "/.well-known/poracode/environment", tls=True
            )
            env2 = json.loads(data)
            assert st == 200 and env2["desktopId"] == desktop_id_1
            assert env2["endpoints"]["httpBaseUrl"].startswith("https://")
            assert env2["endpoints"]["wsBaseUrl"].startswith("wss://")

            # Pair on TLS listener, open WS, revoke session via DELETE /api/v1/auth/sessions/:id.
            st, _, data = http_req(
                ready2["host"], ready2["port"], "POST", "/oauth/token",
                headers={"content-type": "application/json"},
                body=json.dumps({"grantType": "pairing-token", "credential": ready2["pairingToken"]}).encode(),
                tls=True,
            )
            assert st == 200, f"{label} TLS pairing failed: {st} {data}"
            t_tls = json.loads(data)
            hdr_tls = {"authorization": f"Bearer {t_tls['accessToken']}"}
            st, _, data = http_req(
                ready2["host"], ready2["port"], "POST", "/api/auth/websocket-ticket",
                headers=hdr_tls, tls=True,
            )
            assert st == 200
            ws_tls = WsClient(ready2["host"], ready2["port"], f"/ws?ticket={json.loads(data)['ticket']}", tls=True)
            try:
                _ = ws_tls.recv_frame()  # ready
                big_id = "big-" + ("a" * 10000)
                ws_tls.send_text({"type": "ping", "id": big_id, "sentAt": 55})
                op_big, payload_big = ws_tls.recv_frame(timeout=5.0)
                pong_big = json.loads(payload_big)
                assert op_big == 1 and pong_big.get("type") == "pong" and pong_big.get("id") == big_id, (
                    f"{label} TLS >8KB WS ping failed: op={op_big} {pong_big!r}"
                )
                st, _, data = http_req(
                    ready2["host"], ready2["port"], "DELETE",
                    f"/api/v1/auth/sessions/{t_tls['sessionId']}",
                    headers=hdr_tls, tls=True,
                )
                assert st == 200 and json.loads(data)["deleted"] is True, f"{label} DELETE session failed: {st} {data}"
                st, _, _ = http_req(ready2["host"], ready2["port"], "GET", "/api/settings", headers=hdr_tls, tls=True)
                assert st == 401, f"{label} revoked session bearer still accepted"
                op, payload = ws_tls.recv_frame(timeout=5.0)
                assert op == 8 and struct.unpack(">H", payload[:2])[0] == 1008, (
                    f"{label} expected WS close 1008 on session revoke, got op={op} payload={payload!r}"
                )
            finally:
                ws_tls.close()

            probe_req = json.dumps({"op": "probe", "url": f"https://127.0.0.1:{ready2['port']}/healthz"})
            probe = sp.run([str(binary), "--tls-probe-stdio"], input=probe_req, capture_output=True, text=True, check=True, timeout=10)
            probe_json = json.loads(probe.stdout)
            assert probe_json["ok"] is True and probe_json["fingerprint"] == expected_fp, (
                f"{label} TLS probe mismatch: {probe_json} vs {expected_fp}"
            )
            return {
                "protocolVersion": env2["protocolVersion"],
                "kind": env2["kind"],
                "platform": env2["platform"],
                "arch": env2["arch"],
                "hostdCapabilities": sorted(env2["hostdCapabilities"]),
                "schemaVersion": ready2["schemaVersion"],
                "ownerRotated": True,
                "desktopIdStable": True,
                "tsSiblingRefused": True,
                "tlsProbeMatches": True,
                "sessionRevokeClosesWs1008": True,
            }
        finally:
            stop_hostd(proc2)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()

    check_hello(args.rust, args.blood)
    check_cli_smoke(args.rust, args.blood)
    check_macos_linkage(args.blood)
    check_framed_ipc(args.rust, "rust")
    check_framed_ipc(args.blood, "blood")
    rust_res = exercise_core(args.rust, "rust")
    blood_res = exercise_core(args.blood, "blood")
    assert rust_res == blood_res, f"differential mismatch:\nRust:  {rust_res}\nBlood: {blood_res}"
    print(f"PASS: Phase 1 full differential suite ({json.dumps(blood_res)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
