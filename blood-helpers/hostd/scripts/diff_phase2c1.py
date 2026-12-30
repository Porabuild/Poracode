#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2C-1 env proxy, ws tickets, and port forwarding."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, hdr_get, http_req, pair, raw_ws_upgrade_status, start_hostd, stop_hostd  # noqa: E402


def exercise_phase2c1(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2c1-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root)
        try:
            host, port = ready["host"], ready["port"]
            _, auth = pair(host, port, ready["pairingToken"])
            wauth = {**auth, "x-poracode-protocol-version": "17"}
            jauth = {**auth, "content-type": "application/json"}
            jwauth = {**wauth, "content-type": "application/json"}

            # 1. Empty environments list
            st, _, data = http_req(host, port, "GET", "/api/environments", headers=auth)
            assert st == 200 and json.loads(data) == {"environments": []}, f"{label} env list empty: {st} {data}"

            # 2. Seed valid environments.json and confirm credentialRef is stripped
            env_id = "12345678-1234-4234-8234-123456789abc"
            seed = {
                "formatVersion": 1,
                "environments": [{
                    "environmentId": env_id,
                    "revision": 1,
                    "label": "Seeded Box",
                    "target": "dev@example.internal",
                    "port": 22,
                    "credentialRef": "secret-cred-slot",
                    "trust": {"state": "unknown"},
                    "runtime": {"hash": "a" * 64},
                    "legacyConnectionIds": [],
                    "desired": "enabled",
                    "createdAt": 1,
                    "updatedAt": 2,
                }],
            }
            (root / "environments.json").write_text(json.dumps(seed), encoding="utf-8")
            st, _, data = http_req(host, port, "GET", "/api/environments", headers=auth)
            assert st == 200, f"{label} env list seeded: {st} {data}"
            raw_text = data.decode("utf-8")
            assert "credentialRef" not in raw_text and "secret-cred-slot" not in raw_text
            envs = json.loads(data)["environments"]
            assert len(envs) == 1 and envs[0]["credential"] == "configured" and envs[0]["state"] == "disconnected"

            # 3. environment-create proto gate + 503 runtime unavailable
            st, _, data = http_req(
                host, port, "POST", "/api/environments", headers=jauth,
                body=json.dumps({"label": "Box", "target": "u@h"}).encode(),
            )
            assert st == 409 and err_code(data) == "protocol_version_mismatch", f"{label} create noproto: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/environments", headers=jwauth,
                body=json.dumps({"label": "Box", "target": "u@h"}).encode(),
            )
            assert st == 503 and err_code(data) == "environment_management_unavailable", f"{label} create: {st} {data}"

            # 4. environment-get missing + seeded 200 redaction
            st, _, data = http_req(
                host, port, "GET", "/api/environments/00000000-0000-0000-0000-000000000000", headers=auth,
            )
            assert st == 404 and err_code(data) == "environment_not_found", f"{label} get miss: {st} {data}"
            st, _, data = http_req(
                host, port, "GET", f"/api/environments/{env_id}", headers=auth,
            )
            assert st == 200, f"{label} get seeded: {st} {data}"
            raw_get = data.decode("utf-8")
            assert "credentialRef" not in raw_get and "secret-cred-slot" not in raw_get
            assert json.loads(data)["environment"]["credential"] == "configured"

            # 5. environment-websocket-ticket
            st, _, data = http_req(
                host, port, "POST", "/api/environments/env-1/websocket-ticket", headers=jauth, body=b"{}",
            )
            assert st == 200, f"{label} ws ticket: {st} {data}"
            tk_obj = json.loads(data)
            assert tk_obj["ticket"].startswith("lc_envws_") and len(tk_obj.get("expiresAt", "")) > 0

            # 6. environment-media-ticket invalid
            st, _, data = http_req(
                host, port, "POST", "/api/environments/env-1/media-ticket", headers=jauth,
                body=json.dumps({"childTicket": "bad"}).encode(),
            )
            assert st == 400 and err_code(data) == "invalid_request", f"{label} media bad: {st} {data}"

            # 7. proxy traversal + missing auth + WS upgrade ticket gate
            st, _, data = http_req(host, port, "GET", "/api/environments/env-1/proxy/%2e%2e/etc/passwd", headers=auth)
            assert st == 400 and err_code(data) == "invalid_environment_proxy_path", f"{label} trav: {st} {data}"
            st, hdrs, data = http_req(host, port, "GET", "/api/environments/env-1/proxy/healthz", headers=auth)
            assert st == 401 and err_code(data) == "missing_environment_authorization", f"{label} no env auth: {st} {data}"
            assert hdr_get(hdrs, "x-poracode-environment-auth-authority").lower() == "parent", (
                f"{label} missing parent authority header: {hdrs}"
            )
            st, code = raw_ws_upgrade_status(host, port, "/api/environments/env-1/proxy/ws")
            assert st == 401 and code == "invalid_websocket_ticket", f"{label} env ws missing: {st} {code}"
            st, code = raw_ws_upgrade_status(host, port, "/api/environments/env-1/proxy/ws?parentTicket=bad")
            assert st == 401 and code == "invalid_websocket_ticket", f"{label} env ws bad: {st} {code}"

            # 8. Port forwarding
            st, _, data = http_req(host, port, "GET", "/api/ports", headers=auth)
            assert st == 200, f"{label} ports read: {st} {data}"
            ports_obj = json.loads(data)
            assert isinstance(ports_obj["detected"], list) and ports_obj["forwards"] == []

            st, _, data = http_req(
                host, port, "POST", "/api/ports/forward", headers=jauth,
                body=json.dumps({"targetPort": 5173}).encode(),
            )
            assert st == 409 and err_code(data) == "protocol_version_mismatch", f"{label} fwd noproto: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/ports/forward", headers=jwauth,
                body=json.dumps({"targetPort": 22}).encode(),
            )
            assert st == 403 and err_code(data) == "port_not_forwardable", f"{label} fwd 22: {st} {data}"
            st, _, data = http_req(
                host, port, "POST", "/api/ports/forward", headers=jwauth,
                body=json.dumps({"targetPort": 5173}).encode(),
            )
            assert st == 200, f"{label} fwd 5173: {st} {data}"
            fwd = json.loads(data)
            assert fwd["forward"]["targetPort"] == 5173 and len(fwd["connectTicket"]) == 43
            st, _, data = http_req(
                host, port, "POST", "/api/ports/unforward", headers=jwauth,
                body=json.dumps({"id": fwd["forward"]["id"]}).encode(),
            )
            assert st == 200 and json.loads(data) == {"ok": True}, f"{label} unfwd: {st} {data}"

            # 9. forward-enter without configured origin
            st, _, data = http_req(host, port, "GET", "/forward/f1/enter?fwt=abc")
            assert st == 503 and err_code(data) == "forward_browser_unavailable", f"{label} fwd enter: {st} {data}"

            return {
                "envListAndRedactionOk": True,
                "envCreateAndGetOk": True,
                "envWsAndMediaGateOk": True,
                "envProxyTraversalAndAuthOk": True,
                "portForwardAndUnforwardOk": True,
                "forwardEnter503Ok": True,
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()
    rust_res = exercise_phase2c1(args.rust.resolve(), "rust")
    blood_res = exercise_phase2c1(args.blood.resolve(), "blood")
    assert rust_res == blood_res, f"mismatch:\nrust={rust_res}\nblood={blood_res}"
    print(f"OK: diff_phase2c1 passed ({json.dumps(blood_res)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
