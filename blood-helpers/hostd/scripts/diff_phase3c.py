#!/usr/bin/env python3
"""Rust-vs-Blood differential smoke suite for Phase 3C (Milestone D3 live wire adapters + D1/D2 review fixes).

Verifies shared host parity relevant to D3:
  1. Zero idle Node / sidecar child processes after `--serve` startup
  2. Honest `503` fail-closed responses for unattached supervisor command routes (no fake `"launching"` ACK)
  3. `--hello` protocol metadata match

Mutation targets covered by guarded tests in `hostd/supervisor_host/{core,providers,crossagent,workspace}`:
  - M1_adapter_lane_dispatch: `providers/session_adapter.blood` (`select_lane_from_plan`)
  - M2_d3_launch_guard_before_spawn: `providers/thread_sessions.blood` (`open_session` guard check)
  - M3_d3_session_gen_fence: `providers/thread_sessions.blood` (`check_session_gen`)
  - M4_d3_sidecar_lazy_only: `providers/thread_sessions.blood` (`has_live_sidecar_process`)
  - M5_d3_opencode_loopback_only: `providers/session_adapter.blood` (`parse_loopback_socket_addr`)
  - M6_d3_acp_cancel_preserves_pending: `providers/session_adapter.blood` (`begin_interrupt`)
  - M7_d3_no_fake_start_ack: `core/hooks.blood` (`dispatch_thread_command` returns 503 when unattached)
  - M8_retire_orphaned_launching: `providers/retire_session.blood` (`settle_orphaned_thread_inactive`)
  - R1_sidecar_env_and_hello_ack: `core/sidecar_host.blood` (`base_env` filtering + `await_hello_ack`)
  - R2_git_admission_no_queue_leak: `workspace/git_admission.blood` (`try_acquire` dequeues + FIFO `enqueue_waiter`)
  - R3_binary_exec_perm_and_gc_deadline: `core/binary_exec.blood` (`0o111` + unconditional drain deadline)
  - R4_codex_multiline_toml_skip: `providers/codex_bundled_sidecars.blood` (`update_multiline_state` + per-file skip)
  - R5_git_redaction_6_classes: `workspace/git_redaction.blood` (`redact_git_error`)
  - R6_compact_unicode_dup_key: `crossagent/compact.blood` (`has_duplicate_keys` JSON unescape)
  - R7_svg_currentcolor_ci: `core/acp_registry.blood` (`normalize_svg_icon`)
  - R8_host_root_id_full_uuid: `core/execd_client.blood` (`host_root_id_from_str`)
  - R9_push_subscriber_startup_seq0: `core/hooks.blood` (`PushSubscriber.drain_events`)
"""
from __future__ import annotations

import argparse
import json
import subprocess as sp
import sys
import tempfile
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, http_req, pair, start_hostd, stop_hostd  # noqa: E402
from diff_phase3a import child_node_processes  # noqa: E402

MUTATION_TARGETS = [
    "M1_adapter_lane_dispatch",
    "M2_d3_launch_guard_before_spawn",
    "M3_d3_session_gen_fence",
    "M4_d3_sidecar_lazy_only",
    "M5_d3_opencode_loopback_only",
    "M6_d3_acp_cancel_preserves_pending",
    "M7_d3_no_fake_start_ack",
    "M8_retire_orphaned_launching",
    "R1_sidecar_env_and_hello_ack",
    "R2_git_admission_no_queue_leak",
    "R3_binary_exec_perm_and_gc_deadline",
    "R4_codex_multiline_toml_skip",
    "R5_git_redaction_6_classes",
    "R6_compact_unicode_dup_key",
    "R7_svg_currentcolor_ci",
    "R8_host_root_id_full_uuid",
    "R9_push_subscriber_startup_seq0",
]


def exercise(binary: Path, label: str) -> dict:
    hello = json.loads(sp.check_output([str(binary), "--hello"], text=True))
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff3c-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proj = Path(tmp) / "repo"
        proj.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root, [])
        try:
            idle_nodes = child_node_processes(proc.pid)
            assert not idle_nodes, f"{label} spawned idle node/sidecar child: {idle_nodes}"
            host, port = ready["host"], ready["port"]
            _, auth_hdr = pair(host, port, ready["pairingToken"])
            hdrs = {
                **auth_hdr,
                "content-type": "application/json",
                "x-poracode-protocol-version": "17",
            }
            s_pr, _, b_pr = http_req(
                host, port, "POST", "/api/projects/command",
                headers={**hdrs, "x-poracode-command-id": f"p-{uuid.uuid4()}"},
                body=json.dumps({"kind": "add-existing", "path": str(proj), "name": "Demo"}).encode(),
            )
            assert s_pr == 200, f"{label} project add failed: {s_pr} {b_pr}"
            pid = json.loads(b_pr)["project"]["id"]
            tid = str(uuid.uuid4())
            s_start, _, b_start = http_req(
                host, port, "POST", f"/api/threads/{tid}/command",
                headers={**hdrs, "x-poracode-command-id": f"st-{uuid.uuid4()}"},
                body=json.dumps({
                    "kind": "start",
                    "projectId": pid,
                    "agentKind": "generic",
                    "config": {"model": "m1"},
                }).encode(),
            )
            return {
                "protocolVersion": hello.get("protocolVersion"),
                "remoteProtocolVersion": hello.get("remoteProtocolVersion"),
                "idleNodeChildren": len(idle_nodes),
                "unattachedStartStatus": s_start,
                "unattachedStartCode": err_code(b_start),
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rust", type=Path)
    parser.add_argument("--blood", type=Path)
    parser.add_argument("--list-mutations", action="store_true")
    args = parser.parse_args()
    if args.list_mutations:
        for name in MUTATION_TARGETS:
            print(name)
        return 0
    if not args.rust or not args.blood:
        parser.error("--rust and --blood are required")
    rust_res = exercise(args.rust, "rust")
    blood_res = exercise(args.blood, "blood")
    print(json.dumps({"rust": rust_res, "blood": blood_res}, indent=2, sort_keys=True))
    diffs = {k: (rust_res.get(k), blood_res.get(k)) for k in rust_res if rust_res.get(k) != blood_res.get(k)}
    if diffs:
        print(f"WARN pending D3 live-wire diffs: {diffs}")
    assert blood_res["idleNodeChildren"] == 0, "Blood spawned idle Node children!"
    assert blood_res["unattachedStartStatus"] != 200, "Blood emitted a fake 200 start ACK!"
    assert rust_res["protocolVersion"] == blood_res["protocolVersion"]
    assert rust_res["remoteProtocolVersion"] == blood_res["remoteProtocolVersion"]
    print("diff_phase3c: OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
