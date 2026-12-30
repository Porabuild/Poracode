#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2D-1 (/api/* 401, sandbox, profiles, push)."""
from __future__ import annotations

import argparse
import base64
import json
import socket
import subprocess as sp
import sys
import tempfile
import threading
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, hdr_get, http_req, pair, start_hostd, stop_hostd  # noqa: E402


def spawn_gateway_server(status: str, body: bytes) -> tuple[int, list[bytes], threading.Thread]:
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    port = srv.getsockname()[1]
    seen: list[bytes] = []
    resp = (
        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode("utf-8") + body

    def serve() -> None:
        try:
            srv.settimeout(5)
            for _ in range(2):
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    break
                try:
                    conn.settimeout(5)
                    seen.append(conn.recv(8192))
                    conn.sendall(resp)
                finally:
                    conn.close()
        finally:
            srv.close()

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    return port, seen, t


def run_push_gateway(binary: Path, label: str) -> dict:
    bad_cases = [
        {"url": "http://localhost:9999/api/push", "method": "GET", "timeoutMs": 1000},
        {"url": "http://127.0.0.1:9999/wrong", "method": "GET", "timeoutMs": 1000},
        {"url": "http://127.0.0.1:9999/api/push", "method": "GET", "timeoutMs": 1000, "extra": 1},
    ]
    for case in bad_cases:
        r = sp.run([str(binary), "--push-gateway-stdio"], input=json.dumps(case), capture_output=True, text=True, timeout=5)
        assert r.returncode == 0, f"{label} gw bad rc={r.returncode} err={r.stderr}"
        doc = json.loads(r.stdout.strip())
        assert doc == {"ok": False, "error": "invalid-request"}, f"{label} gw bad {case}: {doc}"

    body_out = b'{"vapidPublicKey":"BTestKey"}'
    port, seen, thr = spawn_gateway_server("200 OK", body_out)
    r_get = sp.run(
        [str(binary), "--push-gateway-stdio"],
        input=json.dumps({"url": f"http://127.0.0.1:{port}/api/push", "method": "GET", "timeoutMs": 3000}),
        capture_output=True, text=True, timeout=5,
    )
    r_post = sp.run(
        [str(binary), "--push-gateway-stdio"],
        input=json.dumps({"url": f"http://127.0.0.1:{port}/api/push", "method": "POST", "body": '{"ok":true}', "timeoutMs": 3000}),
        capture_output=True, text=True, timeout=5,
    )
    thr.join(timeout=5)
    gdoc = json.loads(r_get.stdout.strip())
    pdoc = json.loads(r_post.stdout.strip())
    assert gdoc["ok"] is True and gdoc["status"] == 200 and base64.b64decode(gdoc["bodyBase64"]) == body_out, f"{label} gw get: {gdoc}"
    assert pdoc == {"ok": True, "status": 200}, f"{label} gw post: {pdoc}"
    assert len(seen) == 2
    return {"getOk": True, "postOk": True, "badRejected": len(bad_cases)}


def exercise_http(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2d1-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root)
        try:
            host, port = ready["host"], ready["port"]
            desktop_id = ready.get("desktopId")
            if not desktop_id:
                _, _, env_body = http_req(host, port, "GET", "/.well-known/poracode/environment")
                desktop_id = json.loads(env_body)["desktopId"]
            _, auth = pair(host, port, ready["pairingToken"])
            wauth = {**auth, "x-poracode-protocol-version": "17", "content-type": "application/json"}

            # Mint viewer token via pairing
            _, _, vpair_body = http_req(
                host, port, "POST", "/oauth/token",
                headers={"content-type": "application/json"},
                body=json.dumps({"grantType": "pairing-token", "credential": "invalid"}).encode(),
            )
            assert vpair_body

            # 1. Unauthenticated /api/* 401 gate + wrong-method ws-ticket + trailing slashes
            st_unk, _, _ = http_req(host, port, "GET", "/api/unknown")
            st_wsm, _, _ = http_req(host, port, "GET", "/api/auth/websocket-ticket")
            st_authed_unk, _, _ = http_req(host, port, "GET", "/api/unknown", headers=auth)
            st_ts_ok, _, _ = http_req(host, port, "GET", "/healthz///")
            st_ds_404, _, _ = http_req(host, port, "GET", "//healthz")
            assert st_unk == 401, f"{label} /api/unknown unauth: {st_unk}"
            assert st_wsm == 401, f"{label} GET ws-ticket unauth: {st_wsm}"
            assert st_authed_unk == 404, f"{label} /api/unknown authed: {st_authed_unk}"
            assert st_ts_ok == 200, f"{label} /healthz///: {st_ts_ok}"
            assert st_ds_404 == 404, f"{label} //healthz: {st_ds_404}"

            # 2. /mcp-apps/sandbox/v1 raw exact match + CSP trailing space + 404 trailing slash
            st_sb, hdr_sb, body_sb = http_req(host, port, "GET", "/mcp-apps/sandbox/v1")
            st_sb_slash, _, _ = http_req(host, port, "GET", "/mcp-apps/sandbox/v1/")
            assert st_sb == 200 and st_sb_slash == 404, f"{label} sandbox: {st_sb}/{st_sb_slash}"
            csp_default = hdr_get(hdr_sb, "content-security-policy")
            assert "script-src 'unsafe-inline' ;" in csp_default, f"{label} csp: {csp_default!r}"
            assert "allow-same-origin" not in csp_default
            assert hdr_get(hdr_sb, "permissions-policy") == "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()"
            assert hdr_get(hdr_sb, "referrer-policy") == "no-referrer"
            assert b"ui/notifications/sandbox-proxy-ready" in body_sb
            policy = urllib.parse.quote(json.dumps({
                "resourceDomains": ["https://*.cdn.example", "wss://bad.example"],
                "connectDomains": ["wss://ws.example:8443", "https://user:pass@evil.example"],
            }))
            st_sbc, hdr_sbc, _ = http_req(host, port, "GET", f"/mcp-apps/sandbox/v1?csp={policy}")
            csp_custom = hdr_get(hdr_sbc, "content-security-policy")
            assert st_sbc == 200 and "https://*.cdn.example" in csp_custom and "wss://bad.example" not in csp_custom
            assert "wss://ws.example:8443" in csp_custom and "evil.example" not in csp_custom

            # 3. agent-profiles CRUD + alias + redaction + sealed reject + deps + duplicate 409
            st_ap0, _, b_ap0 = http_req(host, port, "GET", "/api/settings/agent-profiles", headers=auth)
            assert st_ap0 == 200 and json.loads(b_ap0) == {"profiles": {}}, f"{label} ap0: {st_ap0} {b_ap0}"

            def ap_cmd(payload: dict) -> tuple[int, bytes]:
                s, _, b = http_req(host, port, "POST", "/api/settings/agent-profiles/command", headers=wauth, body=json.dumps(payload).encode())
                return s, b

            s_own, b_own = ap_cmd({"kind": "create", "payload": {"driver": "devin", "id": "own1", "displayName": "Owner", "config": {"auth": {"kind": "isolated-owner"}}}})
            assert s_own == 200 and json.loads(b_own)["instance"]["id"] == "own1", f"{label} own1: {s_own} {b_own}"
            s_dup, b_dup = ap_cmd({"kind": "create", "payload": {"driver": "devin", "id": "own1", "displayName": "Dup"}})
            assert s_dup == 409 and err_code(b_dup) == "profile_already_exists", f"{label} dup: {s_dup} {b_dup}"
            s_ref, b_ref = ap_cmd({"kind": "create", "payload": {"driver": "devin", "id": "ref1", "displayName": "Ref", "config": {"auth": {"kind": "owner-reference", "ownerId": "own1"}}}})
            assert s_ref == 200, f"{label} ref1: {s_ref} {b_ref}"
            s_blk, b_blk = ap_cmd({"kind": "remove", "instanceId": "own1"})
            assert s_blk == 400 and err_code(b_blk) == "profile_dependency_violation", f"{label} blk: {s_blk} {b_blk}"

            s_gr, b_gr = ap_cmd({
                "kind": "create",
                "payload": {
                    "driver": "cursor", "id": "g1", "displayName": "G1",
                    "environment": {"GROK_BUILD_API_KEY": {"value": "top-secret-fixture"}},
                },
            })
            assert s_gr == 200, f"{label} grok: {s_gr} {b_gr}"
            gr_txt = b_gr.decode("utf-8")
            assert "top-secret-fixture" not in gr_txt and "lc-safe" not in gr_txt
            gr_doc = json.loads(gr_txt)
            assert gr_doc["instance"]["driver"] == "grok" and "CURSOR_API_KEY" in gr_doc["instance"]["environment"]

            s_seal, b_seal = ap_cmd({"kind": "set-environment", "instanceId": "g1", "environment": {"CURSOR_API_KEY": {"value": "lc-safe:v1:a:b:c"}}})
            assert s_seal == 400 and err_code(b_seal) == "profile_invalid_environment", f"{label} seal: {s_seal} {b_seal}"

            s_rm, b_rm = ap_cmd({"kind": "remove", "instanceId": "g1"})
            assert s_rm == 200 and "g1" not in json.loads(b_rm)["profiles"] and "instance" not in json.loads(b_rm)

            # 4. push config/register/unregister + 409 desktopId mismatch
            st_pc, _, b_pc = http_req(host, port, "GET", "/api/push/config", headers=auth)
            assert st_pc == 200 and len(json.loads(b_pc).get("publicKey", "")) > 20, f"{label} push-config: {st_pc} {b_pc}"

            web_reg = {
                "deviceId": "web-device-1234",
                "platform": "web",
                "webPushSubscription": {
                    "endpoint": "https://push.example/send/1",
                    "expirationTime": None,
                    "keys": {"p256dh": "BTestKey", "auth": "TestAuth"},
                },
                "webAppBasePath": "/",
            }
            st_pr, _, b_pr = http_req(host, port, "POST", "/api/push/register", headers=wauth, body=json.dumps(web_reg).encode())
            assert st_pr == 200 and json.loads(b_pr) == {"ok": True}, f"{label} push-reg web: {st_pr} {b_pr}"

            ios_bad = {
                "deviceId": "ios-device-1234",
                "platform": "ios",
                "deviceToken": "tok-1",
                "activityTokens": {},
                "routing": {"version": 1, "clientConnectionId": "abcdefab-1234-4123-8123-123456789abc", "desktopId": "wrong-desktop"},
            }
            st_mis, _, b_mis = http_req(host, port, "POST", "/api/push/register", headers=wauth, body=json.dumps(ios_bad).encode())
            assert st_mis == 409 and err_code(b_mis) == "push_routing_desktop_mismatch", f"{label} push mismatch: {st_mis} {b_mis}"

            ios_ok = {**ios_bad, "routing": {**ios_bad["routing"], "desktopId": desktop_id}}
            st_iro, _, b_iro = http_req(host, port, "POST", "/api/push/register", headers=wauth, body=json.dumps(ios_ok).encode())
            assert st_iro == 200 and json.loads(b_iro) == {"ok": True, "routing": {"version": 1}}, f"{label} push-reg ios: {st_iro} {b_iro}"

            st_pu, _, b_pu = http_req(host, port, "POST", "/api/push/unregister", headers=wauth, body=json.dumps({"deviceId": "web-device-1234"}).encode())
            assert st_pu == 200 and json.loads(b_pu) == {"ok": True}, f"{label} push-unreg: {st_pu} {b_pu}"

            return {
                "apiAuthGate": [st_unk, st_wsm, st_authed_unk, st_ts_ok, st_ds_404],
                "sandboxDefaultCsp": csp_default,
                "sandboxCustomCsp": csp_custom,
                "sandboxBodyShaLen": len(body_sb),
                "profiles": [s_ap0_ok := (st_ap0 == 200), s_own, s_dup, s_ref, s_blk, s_gr, s_seal, s_rm],
                "push": [st_pc, st_pr, st_mis, st_iro, st_pu],
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()

    r_http = exercise_http(args.rust, "rust")
    b_http = exercise_http(args.blood, "blood")
    assert r_http == b_http, f"http mismatch:\nrust={r_http}\nblood={b_http}"

    r_gw = run_push_gateway(args.rust, "rust")
    b_gw = run_push_gateway(args.blood, "blood")
    assert r_gw == b_gw, f"gateway mismatch:\nrust={r_gw}\nblood={b_gw}"

    print(f"OK: diff_phase2d1 passed (http=exact, gateway={b_gw})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
