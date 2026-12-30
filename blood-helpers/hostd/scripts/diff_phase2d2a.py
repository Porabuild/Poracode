#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2D-2a (scopes, guards, MCP, 22 thread cmds)."""
from __future__ import annotations

import argparse
import json
import subprocess as sp
import sys
import tempfile
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, http_req, start_hostd, stop_hostd  # noqa: E402


def pair_operator_and_viewer(binary: Path, root: Path, host: str, port: int, pairing_token: str) -> tuple[dict[str, str], dict[str, str]]:
    st, _, data = http_req(
        host, port, "POST", "/oauth/token",
        headers={"content-type": "application/json"},
        body=json.dumps({"grantType": "pairing-token", "credential": pairing_token}).encode(),
    )
    assert st == 200, f"pairing failed: {st} {data}"
    op_tok = json.loads(data)["accessToken"]
    op_hdrs = {"authorization": f"Bearer {op_tok}", "x-poracode-protocol-version": "17", "content-type": "application/json"}
    pr = sp.run([str(binary), "--ssh-pair", "--root", str(root), "--scope", "viewer"], capture_output=True, text=True, timeout=10)
    assert pr.returncode == 0, f"viewer pair mint failed: {pr.stderr}"
    vurl = json.loads(pr.stdout)["pairingUrl"]
    vpair = vurl.split("#token=", 1)[1]
    st2, _, data2 = http_req(
        host, port, "POST", "/oauth/token",
        headers={"content-type": "application/json"},
        body=json.dumps({"grantType": "pairing-token", "credential": vpair}).encode(),
    )
    assert st2 == 200, f"viewer exchange failed: {st2} {data2}"
    vdoc = json.loads(data2)
    assert "projects:manage" not in vdoc["scopes"], f"viewer unexpectedly got projects:manage: {vdoc['scopes']}"
    viewer_hdrs = {"authorization": f"Bearer {vdoc['accessToken']}", "x-poracode-protocol-version": "17", "content-type": "application/json"}
    return op_hdrs, viewer_hdrs


def exercise(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2d2a-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proj_dir = Path(tmp) / "repo"
        proj_dir.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root, ["--host-control"])
        try:
            host, port = ready["host"], ready["port"]
            op, no_proj = pair_operator_and_viewer(binary, root, host, port, ready["pairingToken"])

            # 1. env header rejection -> 403 environment_header_rejected across all 3 cases
            s1, _, b1 = http_req(host, port, "GET", "/healthz", headers={"x-poracode-environment-foo": "1"})
            s2, _, b2 = http_req(host, port, "GET", "/api/environments/e1/proxy/healthz", headers={**op, "x-poracode-environment-foo": "1"})
            s3, _, b3 = http_req(host, port, "GET", "/api/environments/e1/proxy/%2e%2e/etc/passwd", headers={**op, "x-poracode-environment-authorization": op["authorization"]})
            for s, b, nm in ((s1, b1, "healthz"), (s2, b2, "valid-proxy-foo"), (s3, b3, "bad-proxy-auth")):
                assert s == 403 and err_code(b) == "environment_header_rejected", f"{label} env hdr {nm}: {s} {b}"

            # 2. projects:manage scope enforcement on POST /api/projects/command & GET /api/projects/{id}/settings
            sp_den, _, bp_den = http_req(
                host, port, "POST", "/api/projects/command", headers=no_proj,
                body=json.dumps({"kind": "add-existing", "path": str(proj_dir), "name": "Demo"}).encode(),
            )
            assert sp_den == 403 and err_code(bp_den) == "missing_scope", f"{label} proj cmd 403: {sp_den} {bp_den}"

            sp_add, _, bp_add = http_req(
                host, port, "POST", "/api/projects/command", headers=op,
                body=json.dumps({"kind": "add-existing", "path": str(proj_dir), "name": "Demo"}).encode(),
            )
            assert sp_add == 200, f"{label} proj add: {sp_add} {bp_add}"
            pid = json.loads(bp_add)["project"]["id"]

            ss_den, _, bs_den = http_req(host, port, "GET", f"/api/projects/{pid}/settings", headers=no_proj)
            assert ss_den == 403 and err_code(bs_den) == "missing_scope", f"{label} proj settings 403: {ss_den} {bs_den}"

            # 3. MCP args + URL query redaction & http<->sse restore
            patch_seed = {
                "kind": "update",
                "projectId": pid,
                "patch": {
                    "mcpServers": [
                        {
                            "id": "s1", "name": "stdio_srv",
                            "transport": {"type": "stdio", "command": "node", "args": ["--api-key=arg-secret"], "env": {"API_KEY": "env-secret"}},
                        },
                        {
                            "id": "u1", "name": "http_srv",
                            "transport": {"type": "http", "url": "https://example.com/mcp?token=url-secret", "headers": {"Authorization": "Bearer hdr-secret"}},
                        },
                    ],
                },
            }
            sm1, _, bm1 = http_req(host, port, "POST", "/api/projects/command", headers=op, body=json.dumps(patch_seed).encode())
            assert sm1 == 200, f"{label} mcp seed: {sm1} {bm1}"

            ss_ok, _, bs_ok = http_req(host, port, "GET", f"/api/projects/{pid}/settings", headers=op)
            assert ss_ok == 200, f"{label} proj settings 200: {ss_ok} {bs_ok}"
            bs_txt = bs_ok.decode("utf-8")
            for leak in ("arg-secret", "env-secret", "url-secret", "hdr-secret"):
                assert leak not in bs_txt, f"{label} leaked {leak}: {bs_txt}"

            red = "\u00abredacted\u00bb"
            patch_restore = {
                "kind": "update",
                "projectId": pid,
                "patch": {
                    "mcpServers": [
                        {
                            "id": "s1", "name": "stdio_srv",
                            "transport": {"type": "stdio", "command": "node", "args": [f"--api-key={red}"], "env": {"API_KEY": red}},
                        },
                        {
                            "id": "u1", "name": "http_srv",
                            "transport": {"type": "sse", "url": f"https://example.com/mcp?token={red}", "headers": {"Authorization": red}},
                        },
                    ],
                },
            }
            sm2, _, bm2 = http_req(host, port, "POST", "/api/projects/command", headers=op, body=json.dumps(patch_restore).encode())
            assert sm2 == 200, f"{label} mcp restore http->sse: {sm2} {bm2}"

            # 4. Create thread (requires command id), test idempotent double delete
            tid = str(uuid.uuid4())
            s_noid, _, b_noid = http_req(
                host, port, "POST", f"/api/threads/{tid}/command", headers=op,
                body=json.dumps({"kind": "create", "projectId": pid, "title": "T1", "agentKind": "generic", "config": {"model": "m1"}}).encode(),
            )
            assert s_noid == 400 and err_code(b_noid) == "command_id_required", f"{label} create no-id: {s_noid} {b_noid}"

            cid = f"cmd-{uuid.uuid4()}"
            s_cr, _, b_cr = http_req(
                host, port, "POST", f"/api/threads/{tid}/command",
                headers={**op, "x-poracode-command-id": cid},
                body=json.dumps({"kind": "create", "projectId": pid, "title": "T1", "agentKind": "generic", "config": {"model": "m1"}}).encode(),
            )
            assert s_cr == 200, f"{label} create: {s_cr} {b_cr}"

            # 5. runtime-gap-acknowledge requires x-poracode-command-id
            sg, _, bg = http_req(
                host, port, "POST", f"/api/threads/{tid}/runtime/gap/acknowledge?notices=v1",
                headers=op, body=json.dumps({"episodeToken": "gap2:e00000000-0000-0000-0000-000000000000"}).encode(),
            )
            assert sg == 400 and err_code(bg) == "command_id_required", f"{label} gap ack no-id: {sg} {bg}"

            # 6. /api/v1/thread-runtime/{tid}/command & /api/threads/{tid}/runtime/truncate
            sv1, _, bv1 = http_req(
                host, port, "POST", f"/api/v1/thread-runtime/{tid}/command", headers=op,
                body=json.dumps({"kind": "start", "projectId": pid, "agentKind": "generic", "config": {"model": "m1"}, "prompt": "hi"}).encode(),
            )
            assert sv1 == 400 and err_code(bv1) == "thread_runtime_selection_unsupported", f"{label} v1 unversioned: {sv1} {bv1}"

            strc, _, btrc = http_req(
                host, port, "POST", f"/api/threads/{tid}/runtime/truncate", headers=op,
                body=json.dumps({"itemId": "   "}).encode(),
            )
            assert strc == 400 and err_code(btrc) == "invalid_request", f"{label} truncate empty: {strc} {btrc}"

            # 7. start override reject + clone bad URL + prepare-worktree missing project
            sov, _, bov = http_req(
                host, port, "POST", f"/api/threads/{tid}/command", headers=op,
                body=json.dumps({"kind": "start", "projectId": pid, "agentKind": "generic", "config": {"model": "m1"}, "prompt": "hi", "commandOverride": "sh"}).encode(),
            )
            assert sov == 400 and err_code(bov) == "invalid_request", f"{label} start override: {sov} {bov}"

            scl, _, bcl = http_req(
                host, port, "POST", "/api/projects/command", headers=op,
                body=json.dumps({"kind": "clone", "parentPath": str(tmp), "name": "Cloned", "source": {"kind": "url", "url": "--upload-pack=evil"}}).encode(),
            )
            assert scl == 400 and err_code(bcl) == "invalid_clone_url", f"{label} clone bad url: {scl} {bcl}"

            spw, _, bpw = http_req(
                host, port, "POST", f"/api/threads/{tid}/command", headers=op,
                body=json.dumps({"kind": "prepare-worktree", "projectId": "missing-proj", "worktreePath": str(proj_dir)}).encode(),
            )
            assert spw == 404 and err_code(bpw) == "project_not_found", f"{label} prepare-wt missing: {spw} {bpw}"

            # 7b. fork refusal, remove-threads dup check, delete-worktree-group mismatch, import-session scope & 404
            ftid = str(uuid.uuid4())
            sfk, _, bfk = http_req(
                host, port, "POST", f"/api/threads/{ftid}/command",
                headers={**op, "x-poracode-command-id": f"cmd-{uuid.uuid4()}"},
                body=json.dumps({"kind": "fork", "sourceThreadId": tid, "title": "Forked"}).encode(),
            )
            assert sfk == 400, f"{label} fork expected 400: {sfk} {bfk}"

            sdup, _, bdup = http_req(
                host, port, "POST", f"/api/threads/{tid}/command", headers=op,
                body=json.dumps({"kind": "remove-threads", "threadIds": [tid, tid], "action": "delete"}).encode(),
            )
            assert sdup == 400, f"{label} remove-threads dup: {sdup} {bdup}"

            sdwg, _, bdwg = http_req(
                host, port, "POST", f"/api/threads/{tid}/command", headers=op,
                body=json.dumps({"kind": "delete-worktree-group", "projectId": pid, "worktreePath": str(proj_dir), "threadIds": [tid]}).encode(),
            )
            assert sdwg == 409 and err_code(bdwg) == "worktree_threads_changed", f"{label} dwg mismatch: {sdwg} {bdwg}"

            imp_body = json.dumps({
                "kind": "import-session", "projectId": "missing-proj", "agentKind": "generic",
                "model": "m1", "title": "Imp", "path": str(proj_dir), "providerSessionId": "ps-1",
            }).encode()
            simp_v, _, bimp_v = http_req(host, port, "POST", f"/api/threads/{str(uuid.uuid4())}/command", headers=no_proj, body=imp_body)
            simp_404, _, bimp_404 = http_req(host, port, "POST", f"/api/threads/{str(uuid.uuid4())}/command", headers=op, body=imp_body)
            assert simp_v == 403 and err_code(bimp_v) == "missing_scope", f"{label} import viewer: {simp_v} {bimp_v}"
            assert simp_404 == 404 and err_code(bimp_404) == "project_not_found", f"{label} import 404: {simp_404} {bimp_404}"

            # 8. Idempotent double delete
            sd1, _, bd1 = http_req(host, port, "POST", f"/api/threads/{tid}/command", headers=op, body=b'{"kind":"delete"}')
            sd2, _, bd2 = http_req(host, port, "POST", f"/api/threads/{tid}/command", headers=op, body=b'{"kind":"delete"}')
            assert sd1 == 200 and sd2 == 200, f"{label} double delete: {sd1}/{sd2} {bd1} {bd2}"

            return {
                "envHeader403": [s1, s2, s3],
                "scope403": [sp_den, ss_den],
                "mcpRedactedAndRestored": [sm1, ss_ok, sm2],
                "gapAckCmdId": sg,
                "runtimeRouteAndTruncate": [sv1, strc],
                "startOverrideCloneAndPw": [sov, scl, spw],
                "forkAndBulkAndImport": [sfk, sdup, sdwg, simp_v, simp_404],
                "idempotentDelete": [sd1, sd2],
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()

    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    assert r == b, f"mismatch:\nrust={r}\nblood={b}"
    print(f"OK: diff_phase2d2a passed ({b})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
