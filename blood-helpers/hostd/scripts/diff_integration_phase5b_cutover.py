#!/usr/bin/env python3
"""Integration suite for native/hostd/tests/integration/phase5b_cutover.rs (8 tests).

Ledger mappings:
  test:integration:tests/integration/phase5b_cutover.rs:startup_refuses_unactivated_or_misplaced_root_manifest      [NEEDS_C, NEEDS_CORE]
  test:integration:tests/integration/phase5b_cutover.rs:desktop_upgrades_lan_and_remembers_an_explicit_opt_out       [NEEDS_C]
  test:integration:tests/integration/phase5b_cutover.rs:global_switch_gates_desktop_lan_even_with_retired_preferences [NEEDS_C]
  test:integration:tests/integration/phase5b_cutover.rs:desktop_ipc_end_to_end_and_restart_recovery                  [NEEDS_C]
  test:integration:tests/integration/phase5b_cutover.rs:standalone_v3_two_client_ws_and_n_minus_1_upgrade            [NEEDS_CORE]
  test:integration:tests/integration/phase5b_cutover.rs:delegated_owner_desktop_ipc_acquires_fence_and_preserves_generation [NEEDS_C]
  test:integration:tests/integration/phase5b_cutover.rs:n_minus_1_full_profile_transitions_to_rust_hostd_without_data_loss [NEEDS_C]
  test:integration:tests/integration/phase5b_cutover.rs:a_used_pairing_code_is_replaced_and_refreshing_retires_the_shown_one [NEEDS_C]
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import ROOT, http_req, pair, start_hostd, stop_hostd  # noqa: E402

PENDING_TESTS = (
    "desktop_upgrades_lan_and_remembers_an_explicit_opt_out",
    "global_switch_gates_desktop_lan_even_with_retired_preferences",
    "desktop_ipc_end_to_end_and_restart_recovery",
    "delegated_owner_desktop_ipc_acquires_fence_and_preserves_generation",
    "n_minus_1_full_profile_transitions_to_rust_hostd_without_data_loss",
    "a_used_pairing_code_is_replaced_and_refreshing_retires_the_shown_one",
)


def check_unactivated_manifest_serve(binary: Path, label: str) -> bool:
    with tempfile.TemporaryDirectory(prefix=f"poracode-integ-5b-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True)
        (root / "host-root.json").write_text(
            json.dumps({
                "layoutVersion": 1,
                "profileNamespace": str(Path(tmp) / "profile"),
                "dataRoot": str(root),
                "createdAt": "2026-01-01T00:00:00.000Z",
                "source": {"kind": "import", "activation": "required"},
            }),
            encoding="utf-8",
        )
        proc = sp.run(
            [str(binary), "--serve", "--root", str(root), "--port", "0", "--exit-on-stdin-eof"],
            stdin=sp.DEVNULL, capture_output=True, text=True, timeout=10,
        )
        assert proc.returncode != 0, f"{label} should refuse unactivated host-root.json"
        assert not (root / "state.sqlite").exists(), f"{label} created state.sqlite despite refused manifest"
        return True


def check_n_minus_1_fixture_upgrade(binary: Path, label: str) -> bool:
    fixture = ROOT / "native/hostd/tests/fixtures/released-1.8.2/state.sqlite"
    if not fixture.is_file():
        return False
    with tempfile.TemporaryDirectory(prefix=f"poracode-integ-5b-upg-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True)
        shutil.copyfile(fixture, root / "state.sqlite")
        proc, ready = start_hostd(binary, root)
        try:
            host, port = ready["host"], ready["port"]
            _, auth = pair(host, port, ready["pairingToken"])
            st_s, _, b_s = http_req(host, port, "GET", "/api/snapshot?reads=bounded-v1", headers=auth)
            assert st_s == 200 and b_s, f"{label} snapshot: {st_s}"
            st_e, _, _ = http_req(host, port, "GET", "/.well-known/poracode/environment")
            assert st_e == 200
            return True
        finally:
            stop_hostd(proc)


def exercise(binary: Path, label: str, *, include_pending: bool = False) -> dict:
    out = {
        "unactivatedManifestServeRefused": check_unactivated_manifest_serve(binary, label),
        "released182SnapshotMigrated": check_n_minus_1_fixture_upgrade(binary, label),
    }
    if include_pending:
        raise NotImplementedError(f"phase5b_cutover pending tests await NEEDS_C/NEEDS_CORE: {PENDING_TESTS}")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--include-pending", action="store_true")
    args = ap.parse_args()
    r = exercise(args.rust, "rust", include_pending=args.include_pending)
    b = exercise(args.blood, "blood", include_pending=args.include_pending)
    assert r == b, f"DIFF: rust={r} blood={b}"
    print("diff_integration_phase5b_cutover OK (baseline probes passed; 8/8 full suite gated on NEEDS_C/NEEDS_CORE)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
