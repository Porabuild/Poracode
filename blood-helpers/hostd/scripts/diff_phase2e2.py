#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2E-2 (launchSha256, --ssh-environment-v1, IPC)."""
from __future__ import annotations

import argparse
import json
import os
import subprocess as sp
import sys
import tempfile
from pathlib import Path

MUTATION_TARGETS = [
    "M1_ipc_hello_role_swap: desktop_handshake_config local_role 'supervisor' -> 'host'",
    "M2_ipc_proto_version_18: accept version 18 in parse_host_request",
    "M3_ipc_grant_phase_bypass: drop phase != 'stopped' or dataFencePath check in verify_desktop_host_control_grant",
    "M4_activity_batch_cap_513: raise NATIVE_THREAD_ACTIVITY_MAX_CHANGES_PER_MESSAGE above 512",
    "M5_profile_owner_gen_check: skip generation check in hostd_profile_owner handle_owner_request",
    "M6_shell_listener_tls_or_port: allow tls or 0.0.0.0:9999 in shell_bind_allowed",
    "M7_launch_sha256_override_guard: drop framed_ipc or supervisor_framed_addr refusal in compute_launch_sha256_from_inputs",
    "M8_ssh_env_dup_request_id: skip active_ops duplicate requestId refusal in EnvWorkerState.admit_op",
    "M9_bundle_hash_tree_order: flatten+sort instead of depth-first sibling sort in collect_sorted_tree",
]


def clean_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("PORACODE_")}
    env["PORACODE_TELEMETRY_ENABLED"] = "0"
    env["DO_NOT_TRACK"] = "1"
    return env


def expect(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


def run_upgrade_config(binary: Path, args: list[str]) -> tuple[int, str, str]:
    p = sp.run([str(binary), "--upgrade-config", *args], env=clean_env(), capture_output=True, text=True, timeout=10)
    return p.returncode, p.stdout.strip(), p.stderr.strip()


def exercise_upgrade_config(rust: Path, blood: Path) -> None:
    valid_args = ["--serve", "--root", "/tmp/r", "--host", "127.0.0.1", "--port", "4123", "--session-ttl-ms", "60000"]
    r_rc, r_out, r_err = run_upgrade_config(rust, valid_args)
    b_rc, b_out, b_err = run_upgrade_config(blood, valid_args)
    expect(r_rc == b_rc == 0, f"--upgrade-config valid rc mismatch: rust={r_rc} ({r_err}) blood={b_rc} ({b_err})")
    expect(r_out == b_out and len(b_out) == 64, f"launchSha256 mismatch: rust={r_out!r} blood={b_out!r}")

    bad_cases = [
        ["--serve", "--root", "/tmp/r", "--framed-ipc"],
        ["--serve", "--root", "/tmp/r", "--desktop-ipc"],
        ["--serve", "--root", "/tmp/r", "--supervisor-framed-addr", "127.0.0.1:9999"],
        ["--serve", "--root", "/tmp/r", "--hook-ingress"],
    ]
    for args in bad_cases:
        r_rc, _, _ = run_upgrade_config(rust, args)
        b_rc, _, _ = run_upgrade_config(blood, args)
        expect(r_rc != 0 and b_rc != 0, f"--upgrade-config override should fail {args}: rust={r_rc} blood={b_rc}")


def exercise_ssh_environment_missing_cfg(rust: Path, blood: Path) -> None:
    for label, binary in (("rust", rust), ("blood", blood)):
        env = clean_env()
        env.pop("PORACODE_SSH_ENVIRONMENT_CONFIG", None)
        p = sp.run([str(binary), "--ssh-environment-v1"], env=env, capture_output=True, text=True, timeout=10)
        expect(p.returncode != 0, f"{label} missing config should exit nonzero")
        line = p.stdout.strip().splitlines()[0] if p.stdout.strip() else ""
        doc = json.loads(line)
        expect(doc.get("v") == 1 and doc.get("kind") == "fatal", f"{label} missing config bad fatal frame: {doc}")


def exercise_ssh_environment_session(binary: Path, tmp: Path) -> list[dict]:
    ssh_cfg = tmp / "ssh_config"
    ssh_cfg.write_text("# comment\nHost zed alpha * !neg\nHost beta\n", encoding="utf-8")
    main_dir = tmp / "main"
    main_dir.mkdir(exist_ok=True)
    cache_dir = tmp / "cache"
    cache_dir.mkdir(exist_ok=True)
    plugins_dir = tmp / "plugins"
    plugins_dir.mkdir(exist_ok=True)
    wsl_dir = tmp / "wsl"
    wsl_dir.mkdir(exist_ok=True)
    cfg = {
        "mainBundleDir": str(main_dir),
        "agentPluginsDir": str(plugins_dir),
        "wslHelpersDir": str(wsl_dir),
        "cacheDir": str(cache_dir),
        "sshConfigFile": str(ssh_cfg),
    }
    env = clean_env()
    env["PORACODE_SSH_ENVIRONMENT_CONFIG"] = json.dumps(cfg)
    proc = sp.Popen(
        [str(binary), "--ssh-environment-v1"],
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        stderr=sp.PIPE,
        text=True,
        env=env,
    )
    assert proc.stdin and proc.stdout
    try:
        ready = json.loads(proc.stdout.readline())
        expect(ready == {"v": 1, "kind": "ready"}, f"unexpected ready frame from {binary}: {ready}")
        proc.stdin.write(json.dumps({"v": 1, "generation": 1, "requestId": "disc-1", "request": {"kind": "discover-hosts"}}) + "\n")
        proc.stdin.flush()
        disc = json.loads(proc.stdout.readline())
        expect(disc.get("ok") is True, f"discover-hosts failed: {disc}")
        proc.stdin.write(json.dumps({"v": 1, "generation": 1, "requestId": "shut-1", "request": {"kind": "shutdown"}}) + "\n")
        proc.stdin.flush()
        rc = proc.wait(timeout=10)
        expect(rc == 0, f"shutdown rc={rc} for {binary}")
        return disc["result"]
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--rust", type=Path, help="Path to Rust poracode-hostd binary")
    ap.add_argument("--blood", type=Path, help="Path to Blood poracode-hostd binary")
    ap.add_argument("--list-mutations", action="store_true", help="Print mutation targets and exit")
    args = ap.parse_args()
    if args.list_mutations:
        for target in MUTATION_TARGETS:
            print(target)
        return 0
    if not args.rust or not args.blood:
        ap.error("--rust and --blood are required unless --list-mutations is set")
    exercise_upgrade_config(args.rust, args.blood)
    exercise_ssh_environment_missing_cfg(args.rust, args.blood)
    with tempfile.TemporaryDirectory(prefix="diff-2e2-") as td:
        tmp = Path(td)
        r_hosts = exercise_ssh_environment_session(args.rust, tmp)
        b_hosts = exercise_ssh_environment_session(args.blood, tmp)
        expect(r_hosts == b_hosts == [{"alias": "alpha"}, {"alias": "beta"}, {"alias": "zed"}], f"discover-hosts mismatch: rust={r_hosts} blood={b_hosts}")
    print(f"diff_phase2e2 OK ({len(MUTATION_TARGETS)} mutation targets documented)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
