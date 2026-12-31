#!/usr/bin/env python3
"""Integration suite for native/hostd/tests/integration/ssh_environment.rs (5 tests).

Ledger mappings:
  test:integration:tests/integration/ssh_environment.rs:ssh_environment_v1_missing_config_emits_fatal         [READY_NOW]
  test:integration:tests/integration/ssh_environment.rs:ssh_environment_v1_serves_discovery_preassembled_duplicate_refusal_and_shutdown [NEEDS_C]
  test:integration:tests/integration/ssh_environment.rs:ssh_pick_port_and_ssh_probe_cli_modes                [READY_NOW]
  test:integration:tests/integration/ssh_environment.rs:ssh_pair_and_owner_status_talk_to_live_host_control_server [READY_NOW]
  test:integration:tests/integration/ssh_environment.rs:host_stop_shuts_down_live_host_control_server        [READY_NOW]
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess as sp
import sys
import tempfile
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import stop_hostd  # noqa: E402
from diff_phase2c3 import run_pick_port_and_probe  # noqa: E402


def test_missing_config_emits_fatal(binary: Path, label: str) -> dict:
    env = {k: v for k, v in os.environ.items() if k != "PORACODE_SSH_ENVIRONMENT_CONFIG"}
    proc = sp.run(
        [str(binary), "--ssh-environment-v1"],
        capture_output=True, text=True, timeout=10, env=env,
    )
    assert proc.returncode != 0, f"{label} expected non-zero rc"
    line = (proc.stdout.strip().splitlines() or [""])[0]
    doc = json.loads(line)
    assert doc.get("v") == 1 and doc.get("kind") == "fatal" and doc.get("message"), f"{label} fatal: {doc}"
    return {"rcNonZero": True, "kind": doc["kind"]}


def test_pair_owner_status_and_host_stop(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-integ-ssh-{label}-") as tmp:
        profile = Path(tmp) / "profile"
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True)
        proc = sp.Popen(
            [
                str(binary), "--serve", "--root", str(root), "--profile-namespace", str(profile),
                "--port", "0", "--host-control", "--exit-on-stdin-eof",
            ],
            stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True,
        )
        try:
            ready = json.loads(proc.stdout.readline())
            gen = ready["ownerGeneration"]
            port = ready["port"]

            # Exact 5-line format on --ssh-owner-status.
            st = sp.run(
                [str(binary), "--ssh-owner-status", "--root", str(profile)],
                capture_output=True, text=True, timeout=10,
            )
            assert st.returncode == 0, f"{label} owner-status failed: {st.stderr}"
            lines = st.stdout.strip().splitlines()
            assert len(lines) == 5, f"{label} expected 5 lines, got {lines!r}"
            assert lines[0] == "ok=1" and lines[1] == f"generation={gen}" and f"port={port}" in lines

            pr = sp.run(
                [str(binary), "--ssh-pair", "--root", str(root)],
                capture_output=True, text=True, timeout=10,
            )
            assert pr.returncode == 0, f"{label} ssh-pair failed: {pr.stderr}"
            url = json.loads(pr.stdout)["pairingUrl"]
            assert url.startswith(f"http://127.0.0.1:{port}/#token="), f"{label} bad url: {url}"

            wrong = sp.run(
                [str(binary), "--host-stop", "--root", str(profile), "--owner-generation", str(uuid.uuid4())],
                capture_output=True, text=True, timeout=10,
            )
            assert wrong.returncode != 0, f"{label} wrong-gen stop must fail"

            ok_stop = sp.run(
                [str(binary), "--host-stop", "--root", str(profile), "--owner-generation", gen],
                capture_output=True, text=True, timeout=10,
            )
            assert ok_stop.returncode == 0 and ok_stop.stdout.strip() == "stopped", f"{label} stop: {ok_stop.stdout!r}"
            assert proc.wait(timeout=10) == 0

            # Post-shutdown calls must fail non-zero.
            after_pair = sp.run(
                [str(binary), "--ssh-pair", "--root", str(root)],
                capture_output=True, text=True, timeout=10,
            )
            after_stop = sp.run(
                [str(binary), "--host-stop", "--root", str(profile), "--owner-generation", gen],
                capture_output=True, text=True, timeout=10,
            )
            assert after_pair.returncode != 0 and after_stop.returncode != 0
            return {
                "ownerStatusLines": len(lines),
                "pairPrefixOk": True,
                "stopOk": True,
                "postShutdownRefused": True,
            }
        finally:
            if proc.poll() is None:
                stop_hostd(proc)


def exercise(binary: Path, label: str, *, include_pending: bool = False) -> dict:
    out = {
        "missing_config": test_missing_config_emits_fatal(binary, label),
        "pick_port_and_probe": run_pick_port_and_probe(binary, label),
        "live_host_control": test_pair_owner_status_and_host_stop(binary, label),
    }
    if include_pending:
        raise NotImplementedError(
            "ssh_environment_v1_serves_discovery_preassembled_duplicate_refusal_and_shutdown awaits NEEDS_C"
        )
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--include-pending", action="store_true")
    args = ap.parse_args()
    r = exercise(args.rust, "rust", include_pending=args.include_pending)
    b = exercise(args.blood, "blood", include_pending=args.include_pending)
    assert r == b, f"DIFF:\nrust={json.dumps(r, indent=2)}\nblood={json.dumps(b, indent=2)}"
    print("diff_integration_ssh_environment OK (4/5 READY_NOW, 1/5 NEEDS_C)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
