#!/usr/bin/env python3
"""Differential & contract suite for Phase 3 (`durable` + `execd_recovery` + `host-control`).

Checks live `host-control.json` HMAC proof skew, staging `admit` identity checks,
`upgrade-status`, `describe`, `status`, and `shutdown` parity between Rust and Blood.

Documented mutation targets (Phase 3 E1):
  M1_recurrence_dst_gap          durable/recurrence.blood Cron.next skip_gap=true -> false
  M2_recurrence_interval_anchor  durable/recurrence.blood advance anchored -> after_ms + period_ms
  M3_schedule_shell_forbidden    durable/schedule_service.blood may_run_shell Device{terminal:false}
  M4_schedule_unanswered_retry   durable/schedule_policy.blood retry_delay_ms unanswered guard
  M5_schedule_turn_active_gate   durable/schedule_turn.blood TurnProgress.apply Idle when !active
  M6_control_proof_skew          durable/control.blood MAX_CONTROL_PROOF_AGE_MS 5000 -> 60000
  M7_execd_permit_fence          execd_recovery/journal.blood skip permit.active check
  M8_execd_binding_epoch         execd_recovery/files.blood drop epoch<?2 guard
  M9_execd_store_write_once      execd_recovery/files.blood drop (store_id IS NULL OR store_id=?1)
  M10_git_merged_monotonic       durable/git_read_sync.blood drop merged->open guard
  M11_pr_queue_ejection          durable/pr_watch.blood drop RecordQueueEjection branch
  M12_dream_prompt_ceiling       durable/memory_model.blood drop DREAM_PROMPT_BUDGET check
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import http.client
import json
import os
import sys
import tempfile
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import start_hostd, stop_hostd  # noqa: E402


def compute_mac(secret: bytes, direction: str, fields: list, body: bytes) -> str:
    payload = (
        f"poracode-control-{direction}:2\0".encode()
        + json.dumps(fields, separators=(",", ":")).encode()
        + b"\0"
        + body
    )
    return base64.urlsafe_b64encode(hmac.new(secret, payload, hashlib.sha256).digest()).rstrip(b"=").decode()


def control_post(root: Path, operation: str, payload: dict, *, ts_offset_ms: int = 0) -> tuple[int, dict | None]:
    disc = json.loads((root / "host-control.json").read_text())
    port = disc["transport"]["port"]
    gen = disc["ownerGeneration"]
    secret = base64.urlsafe_b64decode(disc["token"] + "=" * (-len(disc["token"]) % 4))
    authority = f"127.0.0.1:{port}"
    body = json.dumps(
        {
            "version": 2,
            "requestId": str(uuid.uuid4()),
            "ownerGeneration": gen,
            "operation": operation,
            "payload": payload,
        },
        separators=(",", ":"),
    ).encode()
    ts = int(time.time() * 1000) + ts_offset_ms
    nonce = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()
    sig = compute_mac(secret, "request", ["POST", "/control", authority, ts, nonce], body)
    headers = {
        "host": authority,
        "content-type": "application/json",
        "authorization": f"Poracode-Control {ts}.{nonce}.{sig}",
    }
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        conn.request("POST", "/control", body=body, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        return resp.status, (json.loads(data) if data else None)
    finally:
        conn.close()


def exercise(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff3-dur-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proc, _ = start_hostd(binary, root, ["--host-control"])
        try:
            st_ok, desc = control_post(root, "describe", {})
            assert st_ok == 200 and desc and desc.get("ok") is True, f"{label} describe: {st_ok} {desc}"

            st_old, _ = control_post(root, "status", {}, ts_offset_ms=-10_000)
            st_fut, _ = control_post(root, "status", {}, ts_offset_ms=5_000)
            assert st_old == 401 and st_fut == 401, f"{label} proof skew: {(st_old, st_fut)}"

            st_stat, stat_doc = control_post(root, "status", {})
            assert st_stat == 200 and stat_doc and stat_doc["result"]["admission"] == "open"

            st_upg, upg_doc = control_post(root, "upgrade-status", {})
            assert st_upg == 200 and upg_doc and upg_doc["result"]["usesDefaultDatabase"] is True

            st_adm, adm_doc = control_post(
                root,
                "admit",
                {"expectedVersion": "0.0.0", "expectedEntrypointSha256": "0" * 64},
            )
            assert st_adm == 200 and adm_doc and adm_doc.get("ok") is False
            assert adm_doc["error"]["code"] == "not-staging", f"{label} non-staging admit: {adm_doc}"

            st_shut, shut_doc = control_post(root, "shutdown", {})
            assert st_shut == 200 and shut_doc and shut_doc["result"]["accepted"] is True
            rc = proc.wait(timeout=20)
            assert rc == 0, f"{label} shutdown rc={rc}"
            return {
                "descOps": desc["result"]["operations"],
                "skew": [st_old, st_fut],
                "admission": stat_doc["result"]["admission"],
                "usesDefaultDb": upg_doc["result"]["usesDefaultDatabase"],
                "nonStagingErr": adm_doc["error"]["code"],
                "shutdownAccepted": shut_doc["result"]["accepted"],
            }
        except Exception:
            stop_hostd(proc)
            raise


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    args = ap.parse_args()
    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    assert r == b, f"DIFF:\nrust={json.dumps(r, indent=2)}\nblood={json.dumps(b, indent=2)}"
    print("diff_phase3_durable OK:", json.dumps(b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
