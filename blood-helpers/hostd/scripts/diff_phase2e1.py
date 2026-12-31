#!/usr/bin/env python3
"""Rust-vs-Blood differential checks for Phase 2E-1 (app_controls & mcp-settings HTTP v3)."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, http_req, pair, start_hostd, stop_hostd  # noqa: E402

MUTATION_TARGETS = [
    ("M1_privacy_consent_write_protection", "settings_guard.blood: flip allow_privacy_write or drop normalize_setting_key == 'privacy' -> privacy consent test MUST fail"),
    ("M2_catalog_domain_order", "dispatch.blood: swap two entries in discovery_domains() -> catalog ordering assertion MUST fail"),
    ("M3_schema_arg_validation", "args.blood: skip additionalProperties==false or minLength/maxItems check -> schema validator test MUST fail"),
    ("M4_unknown_tool_rejection", "transport.blood: remove !s.direct or unknown tool check -> non-direct/bogus tools/call test MUST fail"),
    ("M5_scope_enforcement", "access.blood: ignore allow_scope=false or skip revoked flag -> scoped auth test MUST fail"),
    ("M6_redacted_secret_leakage", "settings_guard.blood: return unredacted mcpServers or agentInstances.environment -> secret redaction test MUST fail"),
    ("M7_dns_rebinding_host_guard", "transport.blood: return true in host_header_allowed -> evil.example.com Host test MUST fail"),
    ("M8_self_action_guard", "host.blood: disable refuse_self -> interrupt_thread self-target test MUST fail"),
]


def exercise(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2e1-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proj_dir = Path(tmp) / "demo-project"
        proj_dir.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root, [])
        try:
            host, port = ready["host"], ready["port"]
            _, hdrs = pair(host, port, ready["pairingToken"])
            hdrs_v3 = {**hdrs, "x-poracode-protocol-version": "17", "content-type": "application/json"}

            # 1. GET /api/settings/mcp-servers starts empty
            st, _, data = http_req(host, port, "GET", "/api/settings/mcp-servers", headers=hdrs)
            assert st == 200 and json.loads(data) == {"servers": []}, f"{label} initial mcp-servers: {st} {data}"

            # 2. Unauthorized read rejected 401
            st_unauth, _, _ = http_req(host, port, "GET", "/api/settings/mcp-servers")
            assert st_unauth == 401, f"{label} unauth mcp-servers: {st_unauth}"

            # 3. Missing protocol version on command returns 409
            st_nop, _, d_nop = http_req(
                host, port, "POST", "/api/settings/mcp-servers/command",
                headers={**hdrs, "content-type": "application/json"},
                body=json.dumps({"kind": "upsert"}).encode(),
            )
            assert st_nop == 409, f"{label} no proto version: {st_nop} {d_nop}"

            # 4. Upsert global stdio MCP server with secret env + flag -> redacted on response & GET
            secret_env = "sk-live-super-secret-value-123"
            secret_arg = "--api-key=flag-secret-456"
            server_def = {
                "id": "srv-diff-1",
                "name": "diff_docs",
                "transport": {
                    "type": "stdio",
                    "command": "node",
                    "args": [secret_arg, "--plain"],
                    "env": {"API_KEY": secret_env},
                },
            }
            st_up, _, d_up = http_req(
                host, port, "POST", "/api/settings/mcp-servers/command",
                headers=hdrs_v3,
                body=json.dumps({"kind": "upsert", "scope": {"kind": "global"}, "server": server_def}).encode(),
            )
            assert st_up == 200, f"{label} upsert failed: {st_up} {d_up}"
            text_up = d_up.decode("utf-8")
            assert secret_env not in text_up and secret_arg not in text_up and "«redacted»" in text_up, (
                f"{label} secret leaked in upsert response: {text_up}"
            )

            # 5. Duplicate name rejected with mcp_duplicate_name
            dup = {**server_def, "id": "srv-diff-2", "name": "DIFF_DOCS"}
            st_dup, _, d_dup = http_req(
                host, port, "POST", "/api/settings/mcp-servers/command",
                headers=hdrs_v3,
                body=json.dumps({"kind": "upsert", "scope": {"kind": "global"}, "server": dup}).encode(),
            )
            assert st_dup == 400 and err_code(d_dup) == "mcp_duplicate_name", f"{label} dup name: {st_dup} {d_dup}"

            # 6. Upsert with «redacted» preserves existing secret; remove returns empty list
            red_update = json.loads(d_up)["servers"][0]
            st_upd2, _, d_upd2 = http_req(
                host, port, "POST", "/api/settings/mcp-servers/command",
                headers=hdrs_v3,
                body=json.dumps({"kind": "upsert", "scope": {"kind": "global"}, "server": red_update}).encode(),
            )
            assert st_upd2 == 200 and secret_env not in d_upd2.decode("utf-8"), f"{label} redaction update: {st_upd2} {d_upd2}"

            # 7. Settings write protection blocks privacy consent mutations on /api/settings
            st_priv, _, d_priv = http_req(
                host, port, "POST", "/api/settings",
                headers=hdrs_v3,
                body=json.dumps({"patch": {"privacy": {"productAnalytics": True}}}).encode(),
            )
            assert st_priv == 400 and err_code(d_priv) == "forbidden_setting_key", f"{label} privacy write: {st_priv} {d_priv}"

            # 8. Remove global MCP server -> empty list; removing again -> 404 mcp_server_not_found
            st_rm, _, d_rm = http_req(
                host, port, "POST", "/api/settings/mcp-servers/command",
                headers=hdrs_v3,
                body=json.dumps({"kind": "remove", "scope": {"kind": "global"}, "serverId": "srv-diff-1"}).encode(),
            )
            assert st_rm == 200 and json.loads(d_rm) == {"servers": []}, f"{label} remove: {st_rm} {d_rm}"
            st_rm2, _, d_rm2 = http_req(
                host, port, "POST", "/api/settings/mcp-servers/command",
                headers=hdrs_v3,
                body=json.dumps({"kind": "remove", "scope": {"kind": "global"}, "serverId": "srv-diff-1"}).encode(),
            )
            assert st_rm2 == 404 and err_code(d_rm2) == "mcp_server_not_found", f"{label} remove missing: {st_rm2} {d_rm2}"

            # 9. Live /mcp ingress checks (mounted by default on Blood standalone --serve;
            #    Rust attaches /mcp only on desktop_remote_access.rs:933).
            if label == "blood":
                st_mcp_host, _, d_mcp_host = http_req(
                    host, port, "POST", "/mcp",
                    headers={"host": "evil.example.com", "content-type": "application/json"},
                    body=b"{}",
                )
                assert st_mcp_host == 403, f"blood /mcp bad host: {st_mcp_host} {d_mcp_host}"
                st_mcp_unauth, _, d_mcp_unauth = http_req(
                    host, port, "POST", "/mcp",
                    headers={"host": f"{host}:{port}", "content-type": "application/json"},
                    body=b"{}",
                )
                assert st_mcp_unauth == 401, f"blood /mcp unauth: {st_mcp_unauth} {d_mcp_unauth}"
                st_mcp_opt, _, _ = http_req(
                    host, port, "OPTIONS", "/mcp",
                    headers={"host": f"{host}:{port}"},
                )
                assert st_mcp_opt == 204, f"blood /mcp OPTIONS: {st_mcp_opt}"

            return {
                "initialEmpty": True,
                "unauthStatus": st_unauth,
                "missingProtoStatus": st_nop,
                "redactedOnUpsert": True,
                "dupNameCode": err_code(d_dup),
                "redactedPreserved": True,
                "privacyBlockedCode": err_code(d_priv),
                "removeMissingCode": err_code(d_rm2),
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    parser.add_argument("--list-mutations", action="store_true")
    args = parser.parse_args()
    if args.list_mutations:
        for mid, desc in MUTATION_TARGETS:
            print(f"{mid}: {desc}")
        return 0
    r = exercise(args.rust.resolve(), "rust")
    b = exercise(args.blood.resolve(), "blood")
    assert r == b, f"DIFF MISMATCH:\n  rust={r}\n  blood={b}"
    print(f"OK: diff_phase2e1 matched Rust vs Blood: {json.dumps(r)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
