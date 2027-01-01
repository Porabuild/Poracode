#!/usr/bin/env python3
"""Rust-vs-Blood differential + cross-wire suite for Phase 2C-3 managed_ssh and HostControlServer."""
from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import subprocess as sp
import sys
import tempfile
import threading
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import http_req, read_line_with_timeout, stop_hostd  # noqa: E402


def spawn_http_once(status: str, body: str) -> tuple[int, threading.Thread]:
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(2)
    port = srv.getsockname()[1]
    raw = body.encode("utf-8")
    resp = (
        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
        f"Content-Length: {len(raw)}\r\nConnection: close\r\n\r\n"
    ).encode("utf-8") + raw

    def serve() -> None:
        try:
            srv.settimeout(5)
            conn, _ = srv.accept()
            try:
                conn.settimeout(5)
                conn.recv(4096)
                conn.sendall(resp)
            finally:
                conn.close()
        finally:
            srv.close()

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    return port, t


def run_pick_port_and_probe(binary: Path, label: str) -> dict:
    pick = sp.run([str(binary), "--ssh-pick-port"], capture_output=True, text=True, timeout=5)
    assert pick.returncode == 0, f"{label} pick-port failed: {pick.returncode} {pick.stderr}"
    port = int(pick.stdout.strip())
    assert 1 <= port <= 65535, f"{label} pick-port invalid: {port}"

    cases = {}
    for name, status, body, want_rc in (
        ("match", "200 OK", json.dumps({"protocolVersion": 17, "hostMode": "helper", "appVersion": "2.0.0-alpha+1!"}), 0),
        ("wrong_proto", "200 OK", json.dumps({"protocolVersion": 18, "hostMode": "helper", "appVersion": "2.0.0"}), 2),
        ("desktop", "200 OK", json.dumps({"protocolVersion": 17, "hostMode": "desktop", "appVersion": "2.0.0"}), 2),
        ("not_found", "404 Not Found", "{}", 2),
    ):
        p, t = spawn_http_once(status, body)
        r = sp.run([str(binary), "--ssh-probe", "--port", str(p)], capture_output=True, text=True, timeout=5)
        t.join(timeout=5)
        assert r.returncode == want_rc, f"{label} probe {name}: got {r.returncode} want {want_rc} out={r.stdout!r}"
        cases[name] = (r.returncode, r.stdout)

    closed = socket.socket()
    closed.bind(("127.0.0.1", 0))
    cport = closed.getsockname()[1]
    closed.close()
    r = sp.run([str(binary), "--ssh-probe", "--port", str(cport)], capture_output=True, text=True, timeout=5)
    assert r.returncode == 1, f"{label} probe closed: got {r.returncode}"
    cases["closed"] = r.returncode
    return cases


def exercise_host_control_pair(server_bin: Path, cli_bin: Path, label: str) -> None:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2c3-hc-{label}-") as tmp:
        profile = Path(tmp) / "profile"
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True)
        proc = sp.Popen(
            [
                str(server_bin), "--serve", "--root", str(root), "--profile-namespace", str(profile),
                "--port", "0", "--host-control", "--exit-on-stdin-eof",
            ],
            stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True,
        )
        try:
            ready = json.loads(proc.stdout.readline())
            gen = ready["ownerGeneration"]
            port = ready["port"]
            host = ready["host"]
            disc = root / "host-control.json"
            assert disc.is_file(), f"{label} missing host-control.json"

            # Wait briefly until discovery is readable (Rust writes before/around ready).
            for target_root in (root, profile):
                st = sp.run([str(cli_bin), "--ssh-owner-status", "--root", str(target_root)], capture_output=True, text=True, timeout=10)
                assert st.returncode == 0, f"{label} owner-status ({target_root}): {st.stderr}"
                assert f"ok=1\ngeneration={gen}\n" in st.stdout, f"{label} status out: {st.stdout!r}"
                assert f"port={port}\n" in st.stdout, f"{label} status port: {st.stdout!r}"

            # Invalid scope rejected.
            bad_pair = sp.run([str(cli_bin), "--ssh-pair", "--root", str(root), "--scope", "admin"], capture_output=True, text=True, timeout=10)
            assert bad_pair.returncode != 0 and "Invalid pairing scope" in bad_pair.stderr, f"{label} bad pair: {bad_pair.stderr!r}"

            # Operator & viewer pairing URLs work against /oauth/token.
            for extra in ([], ["--scope", "operator"], ["--scope", "viewer"]):
                pr = sp.run([str(cli_bin), "--ssh-pair", "--root", str(root), *extra], capture_output=True, text=True, timeout=10)
                assert pr.returncode == 0, f"{label} pair {extra}: {pr.stderr}"
                url = json.loads(pr.stdout)["pairingUrl"]
                token = url.split("#token=", 1)[1]
                hs, _, hbody = http_req(
                    host, port, "POST", "/oauth/token",
                    headers={"content-type": "application/json"},
                    body=json.dumps({"grantType": "pairing-token", "credential": token}).encode(),
                )
                assert hs == 200, f"{label} pair token exchange {extra}: {hs} {hbody}"

            # Upgrade status on non-staging reports admission == "open" and usesDefaultDatabase == True.
            us = sp.run([str(cli_bin), "--upgrade-status", "--root", str(root), "--owner-generation", gen], capture_output=True, text=True, timeout=15)
            assert us.returncode == 0, f"{label} upgrade-status: {us.stderr}"
            us_doc = json.loads(us.stdout)
            assert us_doc["admission"] == "open" and us_doc["usesDefaultDatabase"] is True, f"{label} us_doc: {us_doc}"

            # Upgrade admit on non-staging must fail with not-staging.
            sha = "aa" * 32
            ua = sp.run(
                [str(cli_bin), "--upgrade-admit", "--root", str(root), "--owner-generation", gen, "--expected-version", "2.0.0", "--expected-sha256", sha],
                capture_output=True, text=True, timeout=10,
            )
            assert ua.returncode != 0 and "not-staging" in ua.stderr, f"{label} non-staging admit: {ua.returncode} {ua.stderr!r}"

            # Wrong generation must refuse stop.
            wrong = str(uuid.uuid4())
            ws = sp.run([str(cli_bin), "--host-stop", "--root", str(root), "--owner-generation", wrong], capture_output=True, text=True, timeout=10)
            assert ws.returncode != 0, f"{label} wrong-gen stop should fail"

            # Matching generation stops cleanly and removes host-control.json.
            ok_stop = sp.run([str(cli_bin), "--host-stop", "--root", str(root), "--owner-generation", gen], capture_output=True, text=True, timeout=10)
            assert ok_stop.returncode == 0 and ok_stop.stdout.strip() == "stopped", f"{label} stop: {ok_stop.returncode} {ok_stop.stdout!r} {ok_stop.stderr!r}"
            assert proc.wait(timeout=10) == 0, f"{label} server did not exit 0 after stop"
            assert not disc.exists(), f"{label} host-control.json leaked after stop"
        finally:
            if proc.poll() is None:
                stop_hostd(proc)


def exercise_staging_admit(binary: Path, label: str) -> None:
    sha_good = "ab" * 32
    sha_bad = "cd" * 32
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2c3-stg-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True)
        import sqlite3
        from contextlib import closing
        def home_count():
            with closing(sqlite3.connect(root / "state.sqlite")) as db:
                return db.execute("SELECT count(*) FROM projects WHERE id='__lightcode_home__'").fetchone()[0]
        proc = sp.Popen(
            [
                str(binary), "--serve", "--root", str(root), "--port", "0",
                "--host-control", "--staging", "--exit-on-stdin-eof",
                "--build-version", "2.5.0", "--build-entrypoint-sha256", sha_good,
            ],
            env={**os.environ, "HOME": tmp, "USERPROFILE": tmp, "PORACODE_BASE_DIR": str(root)},
            stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True,
        )
        try:
            staging_line = json.loads(read_line_with_timeout(proc.stdout, 15.0))
            assert staging_line.get("type") == "staging", f"{label} expected staging event first: {staging_line}"
            gen = staging_line["ownerGeneration"]
            us = sp.run([str(binary), "--upgrade-status", "--root", str(root), "--owner-generation", gen], capture_output=True, text=True, timeout=15)
            assert us.returncode == 0 and json.loads(us.stdout)["admission"] == "held", f"{label} staged status: {us.stdout} {us.stderr}"
            bad = sp.run(
                [str(binary), "--upgrade-admit", "--root", str(root), "--owner-generation", gen, "--expected-version", "2.5.0", "--expected-sha256", sha_bad],
                capture_output=True, text=True, timeout=10,
            )
            assert bad.returncode != 0 and "identity-mismatch" in bad.stderr, f"{label} mismatch admit: {bad.stderr}"
            # Rust prepares Home before holding. Blood defers until promotion.
            assert home_count() == (1 if label == "rust" else 0)
            good = sp.run(
                [str(binary), "--upgrade-admit", "--root", str(root), "--owner-generation", gen, "--expected-version", "2.5.0", "--expected-sha256", sha_good],
                capture_output=True, text=True, timeout=10,
            )
            assert good.returncode == 0 and json.loads(good.stdout)["admission"] == "open", f"{label} good admit: {good.stdout} {good.stderr}"
            ready_line = json.loads(read_line_with_timeout(proc.stdout, 15.0))
            assert ready_line.get("type") == "ready" and ready_line.get("port", 0) > 0, f"{label} expected ready after admit: {ready_line}"
            assert home_count() == 1
            stop = sp.run([str(binary), "--host-stop", "--root", str(root)], capture_output=True, text=True, timeout=10)
            assert stop.returncode == 0 and stop.stdout.strip() == "stopped"
            assert proc.wait(timeout=10) == 0
        finally:
            if proc.poll() is None:
                stop_hostd(proc)


def exercise_transport_and_env(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2c3-tr-{label}-") as tmp:
        kh = Path(tmp) / "known_hosts"
        sym = Path(tmp) / "kh_link"
        os.symlink(kh, sym)
        ed_blob = base64.b64encode(b"fixture-diff-ed-key").decode()
        reqs = [
            "not-json",
            json.dumps({"op": "host.ssh.bogus", "params": {}}),
            json.dumps({"op": "host.ssh.execScript", "params": {"target": "-bad", "script": "echo", "args": []}}),
            json.dumps({"op": "host.ssh.writeKnownHosts", "params": {"path": str(sym), "lines": [f"host ssh-ed25519 {ed_blob}"]}}),
            json.dumps({"op": "host.ssh.writeKnownHosts", "params": {"path": str(kh), "lines": [f"host ssh-ed25519 {ed_blob}"]}}),
        ]
        r = sp.run([str(binary), "--ssh-transport"], input="\n".join(reqs) + "\n", capture_output=True, text=True, timeout=10)
        assert r.returncode == 0, f"{label} transport rc={r.returncode} err={r.stderr}"
        replies = [json.loads(line) for line in r.stdout.splitlines() if line.strip()]
        assert len(replies) == 5, f"{label} transport replies={replies}"
        assert replies[0] == {"ok": False, "error": "Invalid SSH transport request."}
        assert replies[1] == {"ok": False, "error": "Unknown native SSH trust operation."}
        assert replies[2] == {"ok": False, "error": "Invalid SSH target."}
        assert replies[3]["ok"] is False
        assert replies[4] == {"ok": True, "result": {"written": True}}
        kh_text = kh.read_text(encoding="utf-8")
        assert f"host ssh-ed25519 {ed_blob}\n" in kh_text

        r_eof = sp.run([str(binary), "--ssh-transport", "--cancel-on-stdin-eof"], input="", capture_output=True, text=True, timeout=5)
        assert r_eof.returncode == 0

        # --ssh-environment-v1 missing config
        clean_env = {k: v for k, v in os.environ.items() if k != "PORACODE_SSH_ENVIRONMENT_CONFIG"}
        miss = sp.run([str(binary), "--ssh-environment-v1"], env=clean_env, capture_output=True, text=True, timeout=5)
        assert miss.returncode != 0
        fatal = json.loads(miss.stdout.strip())
        assert fatal["v"] == 1 and fatal["kind"] == "fatal"

        # --ssh-environment-v1 valid config + discover-hosts + shutdown
        ssh_cfg = Path(tmp) / "ssh_config"
        ssh_cfg.write_text("# comment\nHost zed alpha alpha * ? !neg -opt # tail\nhost beta\n", encoding="utf-8")
        cfg_json = json.dumps({
            "mainBundleDir": str(Path(tmp)),
            "agentPluginsDir": str(Path(tmp)),
            "wslHelpersDir": str(Path(tmp)),
            "cacheDir": str(Path(tmp) / "cache"),
            "sshConfigFile": str(ssh_cfg),
        })
        env_in = "\n".join([
            json.dumps({"v": 1, "generation": 1, "requestId": "req-1", "request": {"kind": "discover-hosts"}}),
            json.dumps({"v": 1, "generation": 1, "requestId": "req-2", "request": {"kind": "shutdown"}}),
        ]) + "\n"
        ev = sp.run(
            [str(binary), "--ssh-environment-v1"],
            env={**clean_env, "PORACODE_SSH_ENVIRONMENT_CONFIG": cfg_json},
            input=env_in, capture_output=True, text=True, timeout=10,
        )
        assert ev.returncode == 0, f"{label} env rc={ev.returncode} out={ev.stdout!r} err={ev.stderr!r}"
        ev_lines = [json.loads(l) for l in ev.stdout.splitlines() if l.strip()]
        assert ev_lines[0] == {"v": 1, "kind": "ready"}, f"{label} env ready: {ev_lines}"
        assert ev_lines[1]["ok"] is True and ev_lines[1]["result"] == [{"alias": "alpha"}, {"alias": "beta"}, {"alias": "zed"}]
        return {"transportOk": True, "envDiscoverOk": True, "knownHostsOk": True}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()

    r_probe = run_pick_port_and_probe(args.rust, "rust")
    b_probe = run_pick_port_and_probe(args.blood, "blood")
    assert r_probe == b_probe, f"probe mismatch:\nrust={r_probe}\nblood={b_probe}"

    exercise_host_control_pair(args.rust, args.rust, "rust-rust")
    exercise_host_control_pair(args.blood, args.blood, "blood-blood")
    exercise_host_control_pair(args.rust, args.blood, "rust-srv-blood-cli")
    exercise_host_control_pair(args.blood, args.rust, "blood-srv-rust-cli")

    exercise_staging_admit(args.rust, "rust")
    exercise_staging_admit(args.blood, "blood")

    r_tr = exercise_transport_and_env(args.rust, "rust")
    b_tr = exercise_transport_and_env(args.blood, "blood")
    assert r_tr == b_tr

    print(f"OK: diff_phase2c3 passed (probe=exact, crossWire=4/4, staging=2/2, transport={b_tr})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
