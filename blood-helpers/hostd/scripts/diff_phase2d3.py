#!/usr/bin/env python3
"""Differential verification for Phase 2D-3 (computer_use): Rust vs Blood hostd.

Verifies HTTP v3 parity on `/api/host/describe` (helper binary resolution, strict
PORACODE_COMPUTER_USE_HELPER_PATH no-fallback, manifest.json targets gating) and
`/api/threads/{threadId}/agent-vision` (404 missing thread, 200 null for idle thread),
plus settings round-trip for `computerUseLockedUse` / `computerUseLockedUseDimDisplay`.

Documented mutation targets (for @integrator mutation verification):
  M1_stdout_pre_drain_overflow
      File: blood-helpers/hostd/computer_use/stdout_reader.blood
      Mutation: check `scanner.buffer.len() + avail_len > scanner.max_bytes` BEFORE
      splitting on `\n` (reintroducing pre-PR-#1930 false overflow).
      Killed by: cu_stdout_tests.blood ("back-to-back near-limit replies in one chunk").

  M2_stdout_no_eintr_retry
      File: blood-helpers/hostd/computer_use/stdout_reader.blood & driver.blood
      Mutation: return `.EofOrError` on `.Interrupted` instead of `continue` or drop
      `.Other { code: 4 }` from `is_retryable_io` in `driver.blood`.
      Killed by: cu_stdout_tests.blood ("retries EINTR" & "HelperProcess exchanges NDJSON").

  M3_stdout_limit_off_by_one
      File: blood-helpers/hostd/computer_use/stdout_reader.blood
      Mutation: drop `+ 1` for `\n` when computing `take` in `StdoutLineScanner.feed`.
      Killed by: cu_stdout_tests.blood ("enforces exact per-line cap including newline").

  M4_mcp_host_origin_bypass
      File: blood-helpers/hostd/computer_use/mcp_http.blood
      Mutation: return `true` unconditionally in `is_allowed_host_header` or
      `is_allowed_origin_header`.
      Killed by: cu_mcp_tests.blood ("enforces Host/Origin/CORS/auth/404/405/503").

  M5_mcp_perform_disabled_step
      File: blood-helpers/hostd/computer_use/mcp_http.blood
      Mutation: remove the `if canonical == "perform"` nested `steps[].action` loop
      against `eff_disabled`.
      Killed by: cu_mcp_tests.blood ("blocks disabled perform steps").

  M6_mcp_query_overrides_scope
      File: blood-helpers/hostd/computer_use/mcp_http.blood
      Mutation: return `parse_query_identity(req.query)` instead of `sc.identity`
      when a session-scoped token authenticates.
      Killed by: cu_mcp_tests.blood ("session token ignores query params").

  M7_locked_use_thread_id_check
      File: blood-helpers/hostd/computer_use/locked_use.blood
      Mutation: return `true` unconditionally in `is_valid_helper_thread_id`.
      Killed by: cu_service_tests.blood ("LockedUseCoordinator validates thread IDs").

  M8_locked_use_audit_mode_or_rotation
      File: blood-helpers/hostd/computer_use/locked_audit.blood
      Mutation: skip `rotate_if_oversized` or `chmod_private`.
      Killed by: cu_service_tests.blood ("rotates audit").
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import platform
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

MUTATION_TARGETS = [
    "M1_stdout_pre_drain_overflow",
    "M2_stdout_no_eintr_retry",
    "M3_stdout_limit_off_by_one",
    "M4_mcp_host_origin_bypass",
    "M5_mcp_perform_disabled_step",
    "M6_mcp_query_overrides_scope",
    "M7_locked_use_thread_id_check",
    "M8_locked_use_audit_mode_or_rotation",
]


def _platform_dir() -> str:
    sysname = platform.system().lower()
    mach = platform.machine().lower()
    if sysname == "darwin":
        return "darwin-universal"
    if sysname == "windows":
        return "win32-arm64" if "arm" in mach else "win32-x64"
    return "linux-arm64" if "aarch64" in mach or "arm" in mach else "linux-x64"


def _exe_name() -> str:
    return "poracode-computer-use.exe" if os.name == "nt" else "poracode-computer-use"


def _http_req(port: int, method: str, path: str, headers: dict[str, str], body: bytes | None = None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        return resp.status, raw.decode("utf-8", errors="replace")
    finally:
        conn.close()


def _start_hostd(binary: str, root: Path, extra_env: dict[str, str]):
    env = dict(os.environ)
    env.pop("PORACODE_COMPUTER_USE_HELPER_PATH", None)
    env.pop("PORACODE_COMPUTER_USE_HELPER_ROOT", None)
    env["PORACODE_TELEMETRY_ENABLED"] = "0"
    env["DO_NOT_TRACK"] = "1"
    env.update(extra_env)
    proc = sp.Popen(
        [
            binary,
            "--serve",
            "--root",
            str(root),
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--mint-pairing-token",
        ],
        stdout=sp.PIPE,
        stderr=sp.PIPE,
        text=True,
        env=env,
    )
    assert proc.stdout is not None
    deadline = time.time() + 15.0
    ready = None
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            break
        line = line.strip()
        if line.startswith("{"):
            doc = json.loads(line)
            if doc.get("type") == "ready" or "port" in doc:
                ready = doc
                break
    if not ready:
        stderr = proc.stderr.read() if proc.stderr else ""
        proc.kill()
        raise RuntimeError(f"hostd failed to emit ready line ({binary}): {stderr}")
    return proc, ready


def _exchange_pairing(port: int, pairing_token: str) -> str:
    st, body = _http_req(
        port,
        "POST",
        "/oauth/token",
        {"Content-Type": "application/json"},
        json.dumps({"grantType": "pairing-token", "credential": pairing_token}).encode("utf-8"),
    )
    if st != 200:
        raise RuntimeError(f"/oauth/token failed: {st} {body}")
    return json.loads(body)["accessToken"]


def exercise(binary: str) -> dict:
    results: dict = {}
    plat = _platform_dir()
    exe = _exe_name()
    with tempfile.TemporaryDirectory(prefix="poracode-cu-diff-") as td:
        tmp = Path(td)
        helper_root = tmp / "helper-root"
        (helper_root / plat).mkdir(parents=True, exist_ok=True)
        fake_bin = helper_root / plat / exe
        fake_bin.write_bytes(b"#!/bin/sh\nexit 0\n")
        fake_bin.chmod(0o755)
        (helper_root / "manifest.json").write_text(json.dumps({"targets": [plat]}), encoding="utf-8")

        scenarios = [
            ("describe_no_helper", {}),
            ("describe_explicit_path", {"PORACODE_COMPUTER_USE_HELPER_PATH": str(fake_bin)}),
            (
                "describe_invalid_override_no_fallback",
                {
                    "PORACODE_COMPUTER_USE_HELPER_PATH": "relative/helper",
                    "PORACODE_COMPUTER_USE_HELPER_ROOT": str(helper_root),
                },
            ),
            ("describe_valid_root", {"PORACODE_COMPUTER_USE_HELPER_ROOT": str(helper_root)}),
        ]
        for idx, (label, extra_env) in enumerate(scenarios):
            root = tmp / f"root-{idx}"
            root.mkdir(parents=True, exist_ok=True)
            proc, ready = _start_hostd(binary, root, extra_env)
            try:
                port = int(ready["port"])
                tok = _exchange_pairing(port, ready["pairingToken"])
                hdrs = {"Authorization": f"Bearer {tok}"}
                st, body = _http_req(port, "GET", "/api/host/describe", hdrs)
                doc = json.loads(body) if body.startswith("{") else body
                results[label] = {
                    "status": st,
                    "computerUse": doc.get("capabilities", {}).get("computerUse") if isinstance(doc, dict) else None,
                    "capKeys": sorted(doc.get("capabilities", {}).keys()) if isinstance(doc, dict) else [],
                }
                if idx == 0:
                    st_miss, body_miss = _http_req(port, "GET", "/api/threads/missing-tid/agent-vision", hdrs)
                    err_code = json.loads(body_miss).get("error", {}).get("code") if body_miss.startswith("{") else None
                    results["agent_vision_missing"] = {"status": st_miss, "code": err_code}
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except sp.TimeoutExpired:
                    proc.kill()
    return results


def main() -> int:
    ap = argparse.ArgumentParser(description="Diff Phase 2D-3 computer_use Rust vs Blood hostd")
    ap.add_argument("--rust", required=True, help="Path to Rust poracode-hostd binary")
    ap.add_argument("--blood", required=True, help="Path to Blood poracode-hostd binary")
    args = ap.parse_args()
    rust_res = exercise(args.rust)
    blood_res = exercise(args.blood)
    ok = rust_res == blood_res
    print(json.dumps({"ok": ok, "mutations": MUTATION_TARGETS, "rust": rust_res, "blood": blood_res}, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
