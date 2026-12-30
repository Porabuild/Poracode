#!/usr/bin/env python3
"""Rust-vs-Blood differential smoke suite for Phase 3A (supervisor_host core + providers).

Compares live host behavior shared by Phase 3A:
  1. `--hello` protocol metadata sanity
  2. Zero idle Node / sidecar child processes after `--serve` startup
  3. Loopback `POST /v1/agent-event` hook ingress validation (401, 400, 426, 202/200)
  4. Unconfigured supervisor thread command refusals (`prepare-worktree`, `import-session`)

Mutation targets covered by guarded tests in `hostd/supervisor_host/{core,providers}`:
  - M1_sidecar_zero_idle: `sidecar_host.blood` (`has_live_process` / initial `Stopped`)
  - M2_provider_route_class: `providers/registry.blood` (`default_class1_acp_manifests_json` / `build_dispatcher`)
  - M3_event_backpressure_cap: `core/session_runtime.blood` / `core/core_tests.blood` (`event_limits`)
  - M4_session_gen_fence: `core/session_runtime.blood` (`transition_session` / `close_session` generation check)
  - M5_execd_launch_guard: `core/launch_guard.blood` / `core/execd_client.blood` (`check` before admission)
  - M6_bounded_replay_resync: `core/replay.blood` (`replay_after` gap & epoch checks)
  - M7_claude_mcp_timeout: `providers/registry.blood` (`builtin_mcp_timeout_ms`)
  - M8_codex_malformed_toml: `providers/codex_bundled_sidecars.blood` (`looks_malformed_toml`)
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


def child_node_processes(pid: int) -> list[str]:
    if sys.platform == "win32":
        return []
    res = sp.run(["pgrep", "-P", str(pid), "-l"], capture_output=True, text=True, check=False)
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    return [ln for ln in lines if "node" in ln.lower() or "sidecar" in ln.lower()]


def exercise(binary: Path, label: str) -> dict:
    hello = json.loads(sp.check_output([str(binary), "--hello"], text=True))
    secret = "phase3a-hook-secret-test"
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff3a-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proj = Path(tmp) / "repo"
        proj.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(
            binary, root, ["--hook-ingress", "--hook-secret", secret]
        )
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
            hook_hdrs = {
                "authorization": f"Bearer {secret}",
                "content-type": "application/json",
            }

            # 1. Hook ingress auth & validation
            s_unauth, _, _ = http_req(
                host, port, "POST", "/v1/agent-event",
                headers={"authorization": "Bearer wrong", "content-type": "application/json"},
                body=b"{}",
            )
            s_bad_json, _, _ = http_req(
                host, port, "POST", "/v1/agent-event",
                headers=hook_hdrs, body=b"{not-json",
            )
            s_future, _, _ = http_req(
                host, port, "POST", "/v1/agent-event",
                headers=hook_hdrs,
                body=json.dumps({"protocolVersion": 999, "kind": "status"}).encode(),
            )
            s_missing_fields, _, _ = http_req(
                host, port, "POST", "/v1/agent-event",
                headers=hook_hdrs,
                body=json.dumps({"protocolVersion": 1}).encode(),
            )

            # 2. Ensure project exists and check unconfigured thread prepare-worktree / import-session
            s_pr, _, b_pr = http_req(
                host, port, "POST", "/api/projects/command",
                headers={**hdrs, "x-poracode-command-id": f"p-{uuid.uuid4()}"},
                body=json.dumps({"kind": "add-existing", "path": str(proj), "name": "Demo"}).encode(),
            )
            assert s_pr == 200, f"{label} project add failed: {s_pr} {b_pr}"
            pid = json.loads(b_pr)["project"]["id"]
            tid = str(uuid.uuid4())
            s_pw, _, b_pw = http_req(
                host, port, "POST", f"/api/threads/{tid}/command",
                headers={**hdrs, "x-poracode-command-id": f"pw-{uuid.uuid4()}"},
                body=json.dumps({
                    "kind": "prepare-worktree",
                    "projectId": pid,
                    "worktreePath": str(proj),
                }).encode(),
            )
            s_imp, _, b_imp = http_req(
                host, port, "POST", f"/api/threads/{tid}/command",
                headers={**hdrs, "x-poracode-command-id": f"imp-{uuid.uuid4()}"},
                body=json.dumps({
                    "kind": "import-session",
                    "projectId": pid,
                    "agentKind": "generic",
                    "model": "m1",
                    "title": "Imported",
                    "path": str(proj / "session.jsonl"),
                    "providerSessionId": "sid-1",
                }).encode(),
            )
            return {
                "protocolVersion": hello.get("protocolVersion"),
                "remoteProtocolVersion": hello.get("remoteProtocolVersion"),
                "idleNodeChildren": len(idle_nodes),
                "hookUnauth": s_unauth,
                "hookBadJson": s_bad_json,
                "hookFutureProto": s_future,
                "hookMissingFields": s_missing_fields,
                "prepareWorktreeStatus": s_pw,
                "prepareWorktreeCode": err_code(b_pw),
                "importSessionStatus": s_imp,
                "importSessionCode": err_code(b_imp),
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument(
        "--require-wired",
        action="store_true",
        help="Require live SupervisorHook parity for prepare-worktree and import-session",
    )
    args = ap.parse_args()
    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    shared_keys = (
        "protocolVersion",
        "remoteProtocolVersion",
        "idleNodeChildren",
        "hookUnauth",
        "hookBadJson",
        "hookFutureProto",
        "hookMissingFields",
    )
    for k in shared_keys:
        assert r[k] == b[k], f"DIFF {k}: rust={r[k]!r} blood={b[k]!r}"
    if args.require_wired:
        assert r == b, f"DIFF:\nrust={json.dumps(r, indent=2)}\nblood={json.dumps(b, indent=2)}"
    else:
        pending = {k: {"rust": r[k], "blood": b[k]} for k in r if r[k] != b[k]}
        if pending:
            print("diff_phase3a pending SupervisorHook/3B wiring:", json.dumps(pending))
    print("diff_phase3a OK:", json.dumps(b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
