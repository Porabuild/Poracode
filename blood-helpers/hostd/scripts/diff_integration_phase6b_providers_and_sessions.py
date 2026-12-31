#!/usr/bin/env python3
"""Integration suite manifest & runner for native/hostd/tests/integration/phase6b_providers_and_sessions.rs (5 tests).

Ledger mappings:
  test:integration:tests/integration/phase6b_providers_and_sessions.rs:native_supervisor_handles_all_260_ipc_procedures_without_bridge       [NEEDS_D]
  test:integration:tests/integration/phase6b_providers_and_sessions.rs:codex_start_and_resume_persist_only_the_owned_provider_thread         [NEEDS_D]
  test:integration:tests/integration/phase6b_providers_and_sessions.rs:class1_acp_and_class2_codex_and_claude_spike_end_to_end_via_sessions [NEEDS_D]
  test:integration:tests/integration/phase6b_providers_and_sessions.rs:class3_on_demand_sidecar_spawns_lazily_and_reaps_back_to_stopped_when_idle [NEEDS_D]
  test:integration:tests/integration/phase6b_providers_and_sessions.rs:codex_delayed_turn_start_can_be_interrupted_and_followed_by_another_turn [NEEDS_D]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

TESTS = {
    "native_supervisor_handles_all_260_ipc_procedures_without_bridge": ["NEEDS_D"],
    "codex_start_and_resume_persist_only_the_owned_provider_thread": ["NEEDS_D"],
    "class1_acp_and_class2_codex_and_claude_spike_end_to_end_via_sessions": ["NEEDS_D"],
    "class3_on_demand_sidecar_spawns_lazily_and_reaps_back_to_stopped_when_idle": ["NEEDS_D"],
    "codex_delayed_turn_start_can_be_interrupted_and_followed_by_another_turn": ["NEEDS_D"],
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
        raise NotImplementedError(f"phase6b_providers_and_sessions (5 tests) awaits lane D: {list(TESTS)}")
    from diff_integration_phase6_live import agent_case, acp_case, sidecar_case

    for case in (agent_case, acp_case):
        for binary in (args.rust, args.blood):
            if case == acp_case:
                acp_case(binary, resume=binary == args.blood)
            else:
                case(binary)
            print(f"{case.__name__} passed for {binary}")
    for binary in (args.rust, args.blood):
        sidecar_case(binary, expect_exit_event=binary == args.blood)
        print(f"versioned runtime and lazy sidecar passed for {binary}")
    from live_turn import live_turn
    live_turn(args.blood)
    print("Live steer, interrupt and resume passed")
    print(f"{len(TESTS)} full Rust integration scenarios still pending")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
