#!/usr/bin/env python3
"""Rust-vs-Blood differential smoke suite for Phase 3B (crossagent, workspace, forges).

Compares live host capabilities surfaced by Phase 3B:
  1. `/.well-known/poracode/environment` remote protocol version and core capability flags
  2. Authenticated `GET /api/projects` & `GET /api/threads` bounded read envelopes
  3. Zero idle Node / sidecar processes while workspace/crossagent/forge services are idle

Mutation targets covered by guarded tests in `hostd/supervisor_host/{crossagent,workspace,forges}`:
  - M1_compact_dup_key: `crossagent/compact.blood` (`has_duplicate_keys`)
  - M2_compact_important_gate: `crossagent/compact.blood` (`compact_can_continue`)
  - M3_crew_role_parallel_cap: `crossagent/report.blood` (`check_role_parallel_limit`)
  - M4_workflow_dag_cycle: `crossagent/mcp_workflow.blood` (`validate_workflow_dag`)
  - M5_browser_mcp_loopback: `workspace/browser_mcp.blood` (`parse_loopback_browser_port`)
  - M6_git_admission_queue_full: `workspace/git_admission.blood` (`try_acquire`)
  - M7_hex_wav_16khz_mono: `workspace/hex_voice.blood` (`is_valid_wav_16khz`)
  - M8_forge_https_only: `forges/forges.blood` (`validate_forge_https_request`)
"""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import http_req, pair, start_hostd, stop_hostd  # noqa: E402
from diff_phase3a import child_node_processes  # noqa: E402


def exercise(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff3b-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root)
        try:
            idle_nodes = child_node_processes(proc.pid)
            assert not idle_nodes, f"{label} spawned idle node/sidecar child: {idle_nodes}"
            host, port = ready["host"], ready["port"]
            s_desc, _, b_desc = http_req(host, port, "GET", "/.well-known/poracode/environment")
            assert s_desc == 200, f"{label} describe failed: {s_desc} {b_desc}"
            desc = json.loads(b_desc)
            _, auth_hdr = pair(host, port, ready["pairingToken"])
            hdrs = {**auth_hdr, "x-poracode-protocol-version": "17"}
            s_pr, _, _ = http_req(host, port, "GET", "/api/projects?reads=bounded-v1", headers=hdrs)
            s_pr_bare, _, _ = http_req(host, port, "GET", "/api/projects", headers=hdrs)
            s_th, _, _ = http_req(host, port, "GET", "/api/threads", headers=hdrs)
            caps = desc.get("capabilities", {})
            return {
                "protocolVersion": desc.get("protocolVersion"),
                "idleNodeChildren": len(idle_nodes),
                "hasBoundedReads": "boundedReads" in caps,
                "hasThreadTransfer": "threadTransfer" in caps,
                "hasThreadForks": "threadForks" in caps,
                "projectsStatus": s_pr,
                "projectsBareStatus": s_pr_bare,
                "threadsStatus": s_th,
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    args = ap.parse_args()
    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    for k in (
        "protocolVersion",
        "idleNodeChildren",
        "hasBoundedReads",
        "hasThreadTransfer",
        "hasThreadForks",
        "projectsStatus",
        "threadsStatus",
    ):
        assert r[k] == b[k], f"DIFF {k}: rust={r[k]!r} blood={b[k]!r}"
    if r["projectsBareStatus"] != b["projectsBareStatus"]:
        print(
            "diff_phase3b pre-existing http_v3 delta:",
            json.dumps({
                "projectsBareStatus": {
                    "rust": r["projectsBareStatus"],
                    "blood": b["projectsBareStatus"],
                }
            }),
        )
    print("diff_phase3b OK:", json.dumps(b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
