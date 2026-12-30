#!/usr/bin/env python3
"""Integration suite for native/hostd/tests/integration/environment_management.rs (1 test).

Ledger mapping:
  test:integration:tests/integration/environment_management.rs:offline_environment_management_respects_cas_redaction_and_lease [NEEDS_C]

Runs the baseline Phase 2C-1 redaction + 503 check today and gates full CAS/adopt/upgrade/connect/lease
verification behind `--include-pending` until @lane-c-ipc-win-ssh wires http_v3/environments.blood to ManagedSshService.
"""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, http_req, pair, start_hostd, stop_hostd  # noqa: E402


def exercise_baseline(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-integ-env-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True)
        env_id = "12345678-1234-4234-8234-123456789abc"
        (root / "environments.json").write_text(
            json.dumps({
                "formatVersion": 1,
                "environments": [{
                    "environmentId": env_id,
                    "revision": 1,
                    "label": "Lab",
                    "target": "dev@example.internal",
                    "port": 22,
                    "credentialRef": "secret-cred-ref",
                    "trust": {"state": "unknown"},
                    "runtime": {"hash": "a" * 64},
                    "legacyConnectionIds": [],
                    "desired": "enabled",
                    "createdAt": 1,
                    "updatedAt": 2,
                }],
            }),
            encoding="utf-8",
        )
        proc, ready = start_hostd(binary, root)
        try:
            host, port = ready["host"], ready["port"]
            _, auth = pair(host, port, ready["pairingToken"])
            st, _, data = http_req(host, port, "GET", "/api/environments", headers=auth)
            assert st == 200 and b"secret-cred-ref" not in data and b"credentialRef" not in data
            st_c, _, body_c = http_req(
                host, port, "POST", "/api/environments",
                headers={**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"},
                body=json.dumps({"label": "New", "target": "u@h"}).encode(),
            )
            assert st_c == 503 and err_code(body_c) == "environment_management_unavailable"
            return {"redacted": True, "unconfiguredStatus": st_c}
        finally:
            stop_hostd(proc)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--include-pending", action="store_true")
    args = ap.parse_args()
    r = exercise_baseline(args.rust, "rust")
    b = exercise_baseline(args.blood, "blood")
    assert r == b, f"DIFF: rust={r} blood={b}"
    if args.include_pending:
        raise NotImplementedError("Full CAS/adopt/upgrade/connect/lease flow awaits NEEDS_C")
    print("diff_integration_environment_management OK (baseline ready; 1/1 full flow NEEDS_C)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
