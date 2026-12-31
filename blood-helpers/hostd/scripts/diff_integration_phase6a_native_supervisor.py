#!/usr/bin/env python3
"""Integration suite manifest & runner for native/hostd/tests/integration/phase6a_native_supervisor.rs (6 tests).

Ledger mappings:
  test:integration:tests/integration/phase6a_native_supervisor.rs:closing_threads_retires_standalone_shells                        [NEEDS_D]
  test:integration:tests/integration/phase6a_native_supervisor.rs:desktop_ipc_reconciles_pending_approval_before_ready             [NEEDS_C, NEEDS_D]
  test:integration:tests/integration/phase6a_native_supervisor.rs:desktop_ipc_starts_with_zero_node_processes_and_serves_native_rpcs [NEEDS_C, NEEDS_D]
  test:integration:tests/integration/phase6a_native_supervisor.rs:http_v3_and_app_controls_route_natively_without_bridge           [NEEDS_B, NEEDS_D]
  test:integration:tests/integration/phase6a_native_supervisor.rs:quitting_while_an_agent_is_probed_leaves_no_agent_process        [NEEDS_C, NEEDS_D]
  test:integration:tests/integration/phase6a_native_supervisor.rs:quitting_while_an_agent_is_asked_for_its_version_leaves_no_process [NEEDS_C, NEEDS_D]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

TESTS = {
    "closing_threads_retires_standalone_shells": ["NEEDS_D"],
    "desktop_ipc_reconciles_pending_approval_before_ready": ["NEEDS_C", "NEEDS_D"],
    "desktop_ipc_starts_with_zero_node_processes_and_serves_native_rpcs": ["NEEDS_C", "NEEDS_D"],
    "http_v3_and_app_controls_route_natively_without_bridge": ["NEEDS_B", "NEEDS_D"],
    "quitting_while_an_agent_is_probed_leaves_no_agent_process": ["NEEDS_C", "NEEDS_D"],
    "quitting_while_an_agent_is_asked_for_its_version_leaves_no_process": ["NEEDS_C", "NEEDS_D"],
}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--include-pending", action="store_true")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()
    if args.list:
        print(json.dumps(TESTS, indent=2))
        return 0
    if args.include_pending:
        raise NotImplementedError(f"phase6a_native_supervisor (6 tests) awaits lanes B/C/D: {list(TESTS)}")
    print("diff_integration_phase6a_native_supervisor SKIP (0/6 READY_NOW; 6/6 await NEEDS_B/NEEDS_C/NEEDS_D)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
