#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2D-2b (host_admin + SettingsAuthority)."""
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
from diff_common import http_req, start_hostd, stop_hostd  # noqa: E402


def compute_mac(secret: bytes, direction: str, fields: list, body: bytes) -> str:
    payload = f"poracode-control-{direction}:2\0".encode() + json.dumps(fields, separators=(",", ":")).encode() + b"\0" + body
    return base64.urlsafe_b64encode(hmac.new(secret, payload, hashlib.sha256).digest()).rstrip(b"=").decode()


def control_call(root: Path, operation: str, payload: dict, raw_body: bytes | None = None) -> tuple[int, dict | None]:
    disc = json.loads((root / "host-control.json").read_text())
    port = disc["transport"]["port"]
    gen = disc["ownerGeneration"]
    secret = base64.urlsafe_b64decode(disc["token"] + "=" * (-len(disc["token"]) % 4))
    authority = f"127.0.0.1:{port}"
    body = raw_body if raw_body is not None else json.dumps({
        "version": 2,
        "requestId": str(uuid.uuid4()),
        "ownerGeneration": gen,
        "operation": operation,
        "payload": payload,
    }, separators=(",", ":")).encode()
    ts = int(time.time() * 1000)
    nonce = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()
    sig = compute_mac(secret, "request", ["POST", "/control", authority, ts, nonce], body)
    headers = {
        "host": authority,
        "content-type": "application/json",
        "authorization": f"Poracode-Control {ts}.{nonce}.{sig}",
    }
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request("POST", "/control", body=body, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        return resp.status, (json.loads(data) if data else None)
    finally:
        conn.close()


def admin_ok(root: Path, version: int, cmd: dict) -> dict:
    st, doc = control_call(root, "admin", {"adminVersion": version, "command": cmd})
    assert st == 200 and doc and doc.get("ok") is True, f"admin v{version} {cmd['action']}: {st} {doc}"
    res = doc["result"]
    assert res["adminVersion"] == version and res["outcome"]["ok"] is True, f"admin err: {res}"
    return res["outcome"]["data"]


def admin_err(root: Path, version: int, cmd: dict) -> str:
    st, doc = control_call(root, "admin", {"adminVersion": version, "command": cmd})
    assert st == 200 and doc and doc.get("ok") is True, f"admin v{version} {cmd['action']}: {st} {doc}"
    res = doc["result"]
    assert res["adminVersion"] == version and res["outcome"]["ok"] is False, f"expected admin err: {res}"
    return res["outcome"]["error"]


def exercise(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2d2b-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        proj_dir = Path(tmp) / "repo"
        proj_dir.mkdir(parents=True, exist_ok=True)
        proc, ready = start_hostd(binary, root, ["--host-control"])
        try:
            host, port = ready["host"], ready["port"]
            st, _, tdata = http_req(
                host, port, "POST", "/oauth/token",
                headers={"content-type": "application/json"},
                body=json.dumps({"grantType": "pairing-token", "credential": ready["pairingToken"]}).encode(),
            )
            assert st == 200, f"{label} oauth failed: {st} {tdata}"
            tok = json.loads(tdata)["accessToken"]
            hdrs = {"authorization": f"Bearer {tok}", "x-poracode-protocol-version": "17", "content-type": "application/json"}

            # 1. Envelope validation: HTTP 400 on version mismatch, v26, extra key, non-admin > 4096 B
            s_v25, _ = control_call(root, "admin", {"adminVersion": 25, "command": {"action": "clients-list"}})
            s_v26, _ = control_call(root, "admin", {"adminVersion": 26, "command": {"action": "run-repositories"}})
            s_ext, _ = control_call(root, "admin", {"adminVersion": 1, "command": {"action": "clients-list"}, "extra": 1})
            disc = json.loads((root / "host-control.json").read_text())
            oversize = json.dumps({
                "version": 2, "requestId": str(uuid.uuid4()), "ownerGeneration": disc["ownerGeneration"],
                "operation": "describe", "payload": {"pad": "x" * 4200},
            }).encode()
            s_big, _ = control_call(root, "describe", {}, raw_body=oversize)
            assert (s_v25, s_v26, s_ext, s_big) == (400, 400, 400, 400), f"{label} env 400s: {(s_v25, s_v26, s_ext, s_big)}"

            # 2. clients & pairings
            cl = admin_ok(root, 1, {"action": "clients-list"})
            assert len(cl["clients"]) >= 1, f"{label} clients empty: {cl}"
            pr = admin_ok(root, 2, {"action": "pairings-create", "preset": "viewer", "label": "qa"})
            pid_pair = pr["id"]
            assert "/#token=" in pr["pairingUrl"] and "/#token=" in pr["localPairingUrl"]
            plist = admin_ok(root, 1, {"action": "pairings-list"})
            assert any(p["id"] == pid_pair for p in plist["pairings"]), f"{label} pairing missing: {plist}"
            prev = admin_ok(root, 1, {"action": "pairings-revoke", "pairingId": pid_pair})
            assert prev["revoked"] == pid_pair

            # 3. projects
            pa = admin_ok(root, 14, {"action": "projects-add", "path": str(proj_dir), "name": "Demo"})
            assert pa["formatVersion"] == 1 and pa["created"] is True
            proj_id = pa["project"]["id"]
            pl = admin_ok(root, 14, {"action": "projects-list", "limit": 10})
            assert any(p["id"] == proj_id for p in pl["projects"])
            pi = admin_ok(root, 14, {"action": "projects-inspect", "projectId": proj_id})
            assert pi["project"]["name"] == "Demo"

            # 4. sessions + rename + export
            tid = str(uuid.uuid4())
            s_cr, _, b_cr = http_req(
                host, port, "POST", f"/api/threads/{tid}/command",
                headers={**hdrs, "x-poracode-command-id": f"cmd-{uuid.uuid4()}"},
                body=json.dumps({"kind": "create", "projectId": proj_id, "title": "Orig", "agentKind": "generic", "config": {"model": "m1"}}).encode(),
            )
            assert s_cr == 200, f"{label} thread create: {s_cr} {b_cr}"
            sl = admin_ok(root, 8, {"action": "sessions-list", "limit": 10})
            assert any(s["id"] == tid for s in sl["sessions"]), f"{label} sessions list: {sl}"
            si = admin_ok(root, 8, {"action": "sessions-inspect", "threadId": tid})
            assert si["session"]["title"] == "Orig"
            su = admin_ok(root, 18, {"action": "sessions-update", "threadId": tid, "change": {"kind": "rename", "title": "Renamed"}})
            assert su["session"]["title"] == "Renamed" and su["runtime"] == "unchanged"

            es = admin_ok(root, 13, {"action": "sessions-export-start", "threadId": tid})
            eid = es["exportId"]
            raw_out = bytearray()
            offset = 0
            sha = ""
            while True:
                er = admin_ok(root, 13, {"action": "sessions-export-read", "threadId": tid, "exportId": eid, "offset": offset})
                raw_out.extend(base64.b64decode(er["data"]))
                offset = er["nextOffset"]
                if er["finished"]:
                    sha = er["sha256"]
                    break
            assert hashlib.sha256(raw_out).hexdigest() == sha, f"{label} export sha mismatch"
            exp_doc = json.loads(raw_out.decode("utf-8"))
            assert exp_doc["kind"] == "poracode-session" and exp_doc["session"]["title"] == "Renamed"
            ec = admin_ok(root, 13, {"action": "sessions-export-cancel", "threadId": tid, "exportId": eid})
            assert ec["closed"] is True

            # 5. providers + HTTP cross-visibility (unified SettingsAuthority)
            drvs = admin_ok(root, 5, {"action": "providers-drivers"})
            drv_ids = sorted(d["id"] for d in drvs["drivers"])
            inv = admin_ok(root, 17, {"action": "providers-inventory", "refresh": False})
            assert inv["environment"]["kind"] == "native" and inv["observation"]["state"] == "missing"
            chk = admin_ok(root, 5, {"action": "providers-check-add", "profile": {"id": "work1", "driver": "claude", "displayName": "Work", "config": {"configDir": str(tmp)}}, "environmentNames": ["ANTHROPIC_API_KEY"]})
            assert chk["checked"] is True
            admin_ok(root, 1, {"action": "providers-add", "profile": {"id": "work1", "driver": "claude", "displayName": "Work", "config": {"configDir": str(tmp)}, "environment": {"ANTHROPIC_API_KEY": {"value": "sk-test-123"}}}})
            s_hp, _, b_hp = http_req(host, port, "GET", "/api/settings/agent-profiles", headers=hdrs)
            assert s_hp == 200, f"{label} http profiles: {s_hp} {b_hp}"
            assert "work1" in json.loads(b_hp)["profiles"], f"{label} settings divergence! {b_hp}"
            assert "sk-test-123" not in b_hp.decode("utf-8"), f"{label} secret leaked in HTTP profiles!"
            pp = admin_ok(root, 3, {"action": "providers-prepare-configuration", "instanceId": "work1"})
            admin_ok(root, 3, {"action": "providers-configure-checked", "instanceId": "work1", "expectedProfileRevision": pp["profileRevision"], "displayName": "Work2"})
            admin_ok(root, 2, {"action": "providers-remove", "instanceId": "work1"})

            # 6. custom-providers
            ca = admin_ok(root, 16, {"action": "custom-providers", "command": {"version": 1, "action": "add", "id": "myacp", "displayName": "MyACP", "definition": {"binary": "/usr/bin/myacp", "cwd": "project"}}})
            assert ca["scope"] == "custom-native-acp" and ca["agent"]["kind"] == "acp-generic:myacp"
            cl_cp = admin_ok(root, 16, {"action": "custom-providers", "command": {"version": 1, "action": "list"}})
            assert any(a["id"] == "myacp" for a in cl_cp["agents"])
            ci = admin_ok(root, 16, {"action": "custom-providers", "command": {"version": 1, "action": "inspect", "id": "myacp"}})
            cc = admin_ok(root, 16, {"action": "custom-providers", "command": {"version": 1, "action": "configure", "id": "myacp", "expectedRevision": ci["agent"]["revision"], "displayName": "MyACP2"}})
            assert cc["agent"]["displayName"] == "MyACP2"
            cr = admin_ok(root, 16, {"action": "custom-providers", "command": {"version": 1, "action": "remove", "id": "myacp", "expectedRevision": cc["agent"]["revision"]}})
            assert cr["removed"] is True

            # 7. mcp
            mc = admin_ok(root, 9, {"action": "mcp-check-add", "serverId": "srv1", "name": "docs"})
            assert mc["checked"] is True
            ma = admin_ok(root, 7, {"action": "mcp-add", "server": {"id": "srv1", "name": "docs", "transport": {"type": "stdio", "command": "node", "env": {"API_KEY": "top-secret"}}}})
            assert ma["formatVersion"] == 2 and ma["change"] == "add"
            ml = admin_ok(root, 4, {"action": "mcp-list"})
            assert any(s["id"] == "srv1" for s in ml["servers"])
            mi = admin_ok(root, 4, {"action": "mcp-inspect", "serverId": "srv1"})
            assert mi["server"]["environmentNames"] == ["API_KEY"] and "top-secret" not in json.dumps(mi)
            mp = admin_ok(root, 7, {"action": "mcp-prepare-configuration", "serverId": "srv1"})
            mcf = admin_ok(root, 7, {"action": "mcp-configure-checked", "expectedServerRevision": mp["serverRevision"], "server": {"id": "srv1", "name": "docs2", "transport": {"type": "stdio", "command": "node", "env": {"API_KEY": "top-secret-2"}}}})
            assert mcf["change"] == "configure"
            me = admin_ok(root, 6, {"action": "mcp-set-enabled", "serverId": "srv1", "enabled": False})
            assert me["enabled"] is False
            mr = admin_ok(root, 6, {"action": "mcp-remove", "serverId": "srv1"})
            assert mr["change"] == "remove"

            # 8. pre-validation & unavailable parity
            e_cat = admin_err(root, 12, {"action": "catalogs-add", "source": {"kind": "git", "url": "http://insecure.example/r.git"}})
            e_run = admin_err(root, 15, {"action": "run-read", "runId": str(uuid.uuid4())})
            e_rep = admin_err(root, 25, {"action": "run-repositories-prepare", "repositories": []})
            e_aw = admin_err(root, 1, {"action": "auth-write", "sessionId": "s", "data": "x" * 16385})
            return {
                "env400": [s_v25, s_v26, s_ext, s_big],
                "drivers": drv_ids,
                "exportKind": exp_doc["kind"],
                "exportTitle": exp_doc["session"]["title"],
                "errs": {
                    "badCatalogNonEmpty": bool(e_cat),
                    "unknownRunNonEmpty": bool(e_run),
                    "reposMsg": e_rep,
                    "authWriteTooBig": bool(e_aw),
                },
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    args = ap.parse_args()
    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    assert r == b, f"DIFF:\nrust={json.dumps(r, indent=2)}\nblood={json.dumps(b, indent=2)}"
    print("diff_phase2d2b OK:", json.dumps(b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
