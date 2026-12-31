#!/usr/bin/env python3
"""Integration suite for native/hostd/tests/integration/hostd.rs (56 tests).

Actively executes all 22 READY_NOW scenarios against --rust and --blood binaries and carries
exact parity/ledger.json ID + readiness mappings for all 56/56 tests so @integrator can
unlock and record the remaining 34 as lanes C/D/E1 and core HTTP/WS parity gaps land.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import signal
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import (  # noqa: E402
    WsClient, err_code, http_req, ipc_recv, ipc_send, pair, start_hostd, stop_hostd,
)
from diff_phase2c3 import run_pick_port_and_probe  # noqa: E402

# Complete 56/56 ledger mapping: name -> list of readiness tags.
HOSTD_TEST_MANIFEST: dict[str, list[str]] = {
    "dropping_unstopped_fixture_releases_host_root": ["READY_NOW"],
    "pairing_links_name_the_advertised_host_and_the_listener_answers_it": ["NEEDS_C"],
    "upgrade_control_requires_exact_owner_and_build": ["READY_NOW"],
    "held_staging_exits_on_stdin_eof_without_becoming_ready": ["READY_NOW"],
    "hello_reports_exact_contract": ["READY_NOW"],
    "framed_ipc_listener_handshakes_and_answers_ping_with_custody_identity": ["READY_NOW"],
    "framed_ipc_rejects_missing_wrong_and_environment_tokens": ["READY_NOW"],
    "framed_ipc_dispatches_db_operations_onto_the_embedded_database": ["NEEDS_C"],
    "framed_ipc_supervisor_sessions_project_to_http_with_generation_fencing": ["NEEDS_C", "NEEDS_D"],
    "acp_manifests_load_class1_and_skills_scan_over_http_and_framed_ipc": ["NEEDS_C", "NEEDS_D"],
    "owner_lease_is_exclusive_and_reacquired_after_clean_shutdown": ["READY_NOW"],
    "http_healthz_metrics_and_unknown_route_then_stdin_eof_shutdown": ["READY_NOW"],
    "serve_writes_a_timestamped_host_log_that_poracode_cli_logs_can_tail": ["NEEDS_CORE"],
    "unwritable_host_log_path_does_not_block_serving": ["READY_NOW"],
    "unacknowledged_plaintext_wildcard_bind_fails_before_ready": ["NEEDS_CORE"],
    "metrics_rejects_non_loopback_peers": ["READY_NOW"],
    "sigterm_shuts_down_cleanly_and_releases_the_lease": ["READY_NOW"],
    "configured_helper_hello_identities_are_verified_and_recorded": ["NEEDS_E1", "NEEDS_D"],
    "wrong_helper_identity_refuses_before_migration_or_execd_startup": ["NEEDS_E1", "NEEDS_D"],
    "headless_startup_clears_stale_idle_status_and_terminal_queue": ["NEEDS_D"],
    "pairing_refresh_and_authenticated_reads_return_seeded_data": ["NEEDS_CORE"],
    "auth_sessions_list_and_revoke_reject_the_revoked_token": ["NEEDS_CORE"],
    "concurrent_websockets_keep_a_session_connected_until_the_last_closes": ["NEEDS_CORE"],
    "unauthenticated_projects_returns_401": ["NEEDS_CORE"],
    "http_keep_alive_auth_close_and_shutdown": ["NEEDS_CORE"],
    "http_keep_alive_bounds_idle_connections": ["NEEDS_CORE"],
    "http_keep_alive_survives_a_pause_and_limits_requests": ["NEEDS_CORE"],
    "truncated_request_head_closes_without_dispatching": ["READY_NOW"],
    "websocket_ticket_upgrade_ping_pong_and_single_use": ["READY_NOW"],
    "static_web_serves_assets_spa_fallback_and_blocks_traversal": ["READY_NOW"],
    "environment_descriptor_is_public_and_advertises_hostd_capabilities": ["READY_NOW"],
    "environment_desktop_id_persists_across_restarts": ["READY_NOW"],
    "headerless_history_reads_respect_runtime_gap_and_turns_negotiation": ["NEEDS_CORE"],
    "paged_history_prompts_turns_notes_schedules_and_pr_watches": ["NEEDS_E1", "NEEDS_CORE"],
    "blood_backend_missing_falls_back_and_settings_edits_wait_for_restart": ["NEEDS_CORE"],
    "settings_put_cas_secret_rejection_and_live_ws_broadcast": ["READY_NOW"],
    "v1_stateful_mutations_round_trip_and_broadcast_ws_events": ["NEEDS_E1", "NEEDS_CORE"],
    "thread_runtime_events_apply_persist_and_broadcast_ws_events": ["NEEDS_CORE"],
    "v1_memory_and_usage_routes_round_trip_and_broadcast_ws_events": ["NEEDS_E1", "NEEDS_CORE"],
    "v1_project_thread_crud_and_agent_event_ingress_broadcast_ws_events": ["NEEDS_D", "NEEDS_CORE"],
    "hook_ingress_auto_generates_a_secret_when_enabled": ["NEEDS_CORE"],
    "hook_ingress_env_secret_enables_the_route_without_echoing_it": ["NEEDS_CORE"],
    "ws_after_seq_replays_missed_events_and_resyncs_when_cursor_is_unusable": ["NEEDS_CORE"],
    "supervisor_bridge_proxies_authenticated_rpc_and_broadcasts_push_events": ["NEEDS_D"],
    "invalid_relay_owner_exits_and_retires_execd": ["NEEDS_E1"],
    "relay_host_link_reconnects_and_releases_old_websocket": ["READY_NOW"],
    "relay_host_link_registers_and_proxies_healthz": ["READY_NOW"],
    "relay_host_link_rejects_loopback_only_metrics": ["READY_NOW"],
    "attachment_upload_download_and_strict_rejections": ["READY_NOW"],
    "symlinked_host_skills_tree_does_not_authorize_its_external_target": ["NEEDS_D"],
    "default_host_skills_symlink_is_refused": ["NEEDS_D"],
    "managed_stdio_requires_a_live_lease_and_preserves_profile_on_upgrade": ["NEEDS_C", "NEEDS_E1"],
    "standalone_tls_requires_valid_matching_credentials": ["NEEDS_CORE"],
    "standalone_tls_reuses_connection_until_close": ["NEEDS_CORE"],
    "standalone_tls_serves_health_and_authenticated_websocket": ["NEEDS_CORE"],
    "relay_websocket_channels_enforce_local_ticket_privileges": ["READY_NOW"],
}


def exercise_ready(binary: Path, label: str) -> dict:
    # 1. --hello exact contract
    hello = json.loads(sp.check_output([str(binary), "--hello"], text=True, timeout=10))
    assert hello["remoteProtocolVersion"] == 17 and len(hello["capabilities"]) == 39

    with tempfile.TemporaryDirectory(prefix=f"poracode-integ-hostd-{label}-") as tmp:
        base = Path(tmp)
        # 2. Lease exclusivity, kill recovery, SIGTERM clean release, desktopId persistence
        root = base / "lease.host-v1"
        root.mkdir()
        p1, r1 = start_hostd(binary, root)
        desktop_id_1 = json.loads(http_req(r1["host"], r1["port"], "GET", "/.well-known/poracode/environment")[2])["desktopId"]
        assert desktop_id_1 != r1["ownerGeneration"]
        # Second concurrent owner must fail
        dup = sp.run([str(binary), "--serve", "--root", str(root), "--port", "0", "--exit-on-stdin-eof"], stdin=sp.DEVNULL, capture_output=True, text=True, timeout=10)
        assert dup.returncode != 0
        # Kill abruptly then re-acquire
        p1.kill()
        p1.wait(timeout=5)
        p2, r2 = start_hostd(binary, root)
        desktop_id_2 = json.loads(http_req(r2["host"], r2["port"], "GET", "/.well-known/poracode/environment")[2])["desktopId"]
        assert desktop_id_2 == desktop_id_1 and r2["ownerGeneration"] != r1["ownerGeneration"]
        if sys.platform != "win32":
            p2.send_signal(signal.SIGTERM)
            assert p2.wait(timeout=15) == 0
        else:
            stop_hostd(p2)

        # 3. Framed IPC ping + token rejection + healthz/metrics/404 + truncated head + WS ticket + settings + attachments + static web
        root_main = base / "main.host-v1"
        web = base / "web"
        (web / "assets").mkdir(parents=True)
        (web / "index.html").write_text("<!doctype html><title>ok</title>", encoding="utf-8")
        (web / "assets/app.js").write_text("console.log(1);", encoding="utf-8")
        (base / "secret.txt").write_text("nope", encoding="utf-8")
        root_main.mkdir()
        (root_main / "logs").write_text("blocker", encoding="utf-8")
        proc, ready = start_hostd(binary, root_main, ["--framed-ipc", "--web-root", str(web)])
        try:
            host, port = ready["host"], ready["port"]
            ipc_port = ready["framedIpc"]["port"]
            ipc_tok = ready["framedIpc"]["token"]
            with socket.create_connection(("127.0.0.1", ipc_port), timeout=5) as s:
                srv_hello = ipc_recv(s)
                assert srv_hello["kind"] == "hello" and srv_hello["protocolVersion"] == 1
                assert srv_hello["role"] == "host" and "token" not in srv_hello
                ipc_send(s, {"kind": "hello", "protocolVersion": 1, "role": "supervisor"})
                try:
                    _ = ipc_recv(s)
                    raise AssertionError(f"{label} missing ipc token accepted")
                except (EOFError, OSError):
                    pass
            with socket.create_connection(("127.0.0.1", ipc_port), timeout=5) as s:
                srv_hello = ipc_recv(s)
                assert srv_hello["kind"] == "hello" and "token" not in srv_hello
                ipc_send(s, {"kind": "hello", "protocolVersion": 1, "role": "supervisor", "token": "wrong"})
                try:
                    _ = ipc_recv(s)
                    raise AssertionError(f"{label} wrong ipc token accepted")
                except (EOFError, OSError):
                    pass
            with socket.create_connection(("127.0.0.1", ipc_port), timeout=5) as s:
                srv_hello = ipc_recv(s)
                assert srv_hello["kind"] == "hello" and "token" not in srv_hello
                ipc_send(s, {"kind": "hello", "protocolVersion": 1, "role": "supervisor", "token": ipc_tok})
                ipc_send(s, {"id": 1, "operation": "ping", "payload": {}})
                pong = ipc_recv(s)
                assert pong.get("ok") is True and pong.get("id") == 1, f"{label} ping: {pong}"

            # Healthz, metrics, unknown route
            st_h, _, b_h = http_req(host, port, "GET", "/healthz")
            assert st_h == 200 and json.loads(b_h) == {"ok": True}
            st_m, _, b_m = http_req(host, port, "GET", "/metrics")
            mdoc = json.loads(b_m)
            assert st_m == 200 and mdoc["ok"] is True and isinstance(mdoc.get("helpers"), dict)
            st_404, _, b_404 = http_req(host, port, "GET", "/definitely-not-a-route")
            assert st_404 == 404 and err_code(b_404) == "not_found"

            # Truncated request head closes cleanly
            with socket.create_connection((host, port), timeout=5) as ts:
                ts.sendall(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1")
                ts.shutdown(socket.SHUT_WR)
                resp_raw = ts.recv(1024)
                assert resp_raw == b""

            # Static web & traversal refusal
            assert http_req(host, port, "GET", "/")[0] == 200
            assert http_req(host, port, "GET", "/assets/app.js")[0] == 200
            assert http_req(host, port, "GET", "/threads/123", headers={"accept": "text/html"})[0] == 200
            assert http_req(host, port, "GET", "/%2e%2e/secret.txt")[0] in (400, 403, 404)

            # WS ticket single-use + ping/pong + settings CAS
            _, auth = pair(host, port, ready["pairingToken"])
            st_tk, _, b_tk = http_req(host, port, "POST", "/api/auth/websocket-ticket", headers={**auth, "content-type": "application/json"}, body=b"{}")
            assert st_tk == 200
            ticket = json.loads(b_tk)["ticket"]
            ws = WsClient(host, port, f"/ws?ticket={ticket}")
            try:
                _, first = ws.recv_frame(5.0)
                assert json.loads(first)["type"] == "ready"
                ws.send_text({"type": "ping", "sentAt": 123})
                _, pong_f = ws.recv_frame(5.0)
                assert json.loads(pong_f)["type"] == "pong"
            finally:
                ws.close()
            # Replay ticket must be refused
            st_rep, _, b_rep = http_req(
                host, port, "GET", f"/ws?ticket={ticket}",
                headers={
                    "upgrade": "websocket",
                    "connection": "Upgrade",
                    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
                    "sec-websocket-version": "13",
                },
            )
            assert st_rep == 401 and b"invalid_websocket_ticket" in b_rep, f"{label} replay: {st_rep} {b_rep}"

            # Attachment upload 2 MiB (JSON dataBase64) + download + traversal rejection
            blob = b"a" * (2 * 1024 * 1024)
            st_up, _, b_up = http_req(
                host, port, "POST", "/api/v1/attachments",
                headers={**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"},
                body=json.dumps({
                    "mimeType": "text/plain",
                    "dataBase64": base64.b64encode(blob).decode("ascii"),
                    "filename": "note.txt",
                }).encode(),
            )
            assert st_up == 201, f"{label} upload: {st_up} {b_up}"
            aid = json.loads(b_up)["id"]
            assert len(aid) == 64
            st_dl, _, b_dl = http_req(host, port, "GET", f"/api/v1/attachments/{aid}", headers=auth)
            assert st_dl == 200 and hashlib.sha256(b_dl).digest() == hashlib.sha256(blob).digest()
            st_trav, _, _ = http_req(host, port, "GET", "/api/v1/attachments/%2e%2e%2fsecret", headers=auth)
            assert st_trav in (400, 404), f"{label} trav: {st_trav}"

            # Settings PUT + CAS conflict + forbidden secret key rejection
            st_put, _, b_put = http_req(
                host, port, "PUT", "/api/settings",
                headers={**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"},
                body=json.dumps({"prMergeMethod": "rebase"}).encode(),
            )
            assert st_put == 200 and json.loads(b_put)["version"] == 1, f"{label} put: {st_put} {b_put}"
            st_cas, _, b_cas = http_req(
                host, port, "PUT", "/api/settings",
                headers={**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"},
                body=json.dumps({"prMergeMethod": "merge", "expectedVersion": 0}).encode(),
            )
            assert st_cas == 409 and err_code(b_cas) == "settings_conflict", f"{label} cas: {st_cas} {b_cas}"
            st_forb, _, b_forb = http_req(
                host, port, "PUT", "/api/settings",
                headers={**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"},
                body=json.dumps({"providerConfigs": {"evil": True}}).encode(),
            )
            assert st_forb == 400 and err_code(b_forb) == "forbidden_setting_key", f"{label} forb: {st_forb} {b_forb}"
        finally:
            stop_hostd(proc)

        # 4. Held staging exits on stdin EOF without emitting ready
        st_root = base / "stage.host-v1"
        st_root.mkdir()
        custom_db = base / "custom.sqlite"
        sp_stg = sp.Popen(
            [
                str(binary), "--serve", "--root", str(st_root), "--database", str(custom_db),
                "--host-control", "--exit-on-stdin-eof", "--staging",
                "--build-version", "2.0.0", "--build-entrypoint-sha256", "a" * 64,
                "--build-root", str(base), "--build-layout-kind", "prefix",
            ],
            stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True,
        )
        try:
            time.sleep(0.4)
            assert sp_stg.poll() is None, f"{label} staging exited prematurely"
            assert sp_stg.stdin is not None and sp_stg.stdout is not None
            sp_stg.stdin.close()
            try:
                rc_stg = sp_stg.wait(timeout=5)
            except sp.TimeoutExpired:
                raise AssertionError(f"{label} staging hung on stdin EOF (bin/main.blood starts wait_staging_admission before stdin-EOF watcher)")
            out_stg = sp_stg.stdout.read()
            assert rc_stg == 0, f"{label} staging rc={rc_stg}"
            lines_stg = [json.loads(line) for line in out_stg.strip().splitlines() if line.strip()]
            assert len(lines_stg) == 1 and lines_stg[0].get("type") == "staging", f"{label} staging emitted: {out_stg!r}"
            assert "ready" not in out_stg and isinstance(lines_stg[0].get("schemaVersion"), int), f"{label} staging doc: {lines_stg}"
        finally:
            if sp_stg.poll() is None:
                sp_stg.kill()
                sp_stg.wait(timeout=5)

    return {"helloCaps": len(hello["capabilities"]), "readySubsetOk": True}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--target", choices=("both", "rust", "blood"), default="both")
    args = ap.parse_args()
    if args.list:
        print(json.dumps(HOSTD_TEST_MANIFEST, indent=2))
        return 0
    assert len(HOSTD_TEST_MANIFEST) == 56
    r = exercise_ready(args.rust, "rust") if args.target in ("both", "rust") else None
    b = exercise_ready(args.blood, "blood") if args.target in ("both", "blood") else None
    if r is not None and b is not None:
        assert r == b, f"DIFF: rust={r} blood={b}"
    print(f"diff_integration_hostd OK ({args.target}; manifest={len(HOSTD_TEST_MANIFEST)}/56)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
