"""Owner admission, token rotation, Git helper lifetime and import isolation."""

import json
import os
import sqlite3
import subprocess as sp
import sys
import tempfile
import time
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path

from diff_common import http_req, read_line_with_timeout, start_hostd, stop_hostd
from diff_integration_history_stream import imported
from diff_integration_phase6_live import host


def admission(binary, mode):
    with tempfile.TemporaryDirectory(prefix="poracode-admission-") as home:
        base = Path(home).resolve() / "test"
        root = Path(str(base) + ".host-v1")
        env = {"PATH": "/usr/bin:/bin", "HOME": home, "PORACODE_BASE_DIR": str(base), "DO_NOT_TRACK": "1"}
        writer = binary.with_name("poracode-hostdb-writer")
        hello = json.loads(sp.check_output([writer, "--hello"], env=env))
        args = [binary, mode, root, str(hello["latestSchemaVersion"]), hello["registryDigest"]]
        proc = sp.Popen(args, text=True, stdin=sp.PIPE, stdout=sp.PIPE, env=env)
        try:

            def read():
                return json.loads(read_line_with_timeout(proc.stdout, 5))

            first = read()
            assert first["generation"] and not root.exists()
            if "headless" in mode:
                assert first["ports"] == {}
                root.mkdir()
                (root / "host-root.json").write_text(
                    json.dumps(
                        {
                            "layoutVersion": 1,
                            "profileNamespace": str(base),
                            "dataRoot": str(root),
                            "createdAt": "2026-01-01T00:00:00.000Z",
                            "source": {"kind": "empty", "activation": "ready"},
                        }
                    )
                )
                proc.stdin.write(first["generation"] + "\n")
                for i, op in enumerate(["ping", "shutdown"], 1):
                    proc.stdin.write(json.dumps({"id": i, "op": op, "params": {}}) + "\n")
                    proc.stdin.flush()
                    reply = read()
                    assert reply["id"] == i and "error" not in reply, reply
            other = sp.run(args, input="", text=True, capture_output=True, timeout=5, env=env, check=False)
            assert other.returncode and json.loads(other.stdout)["code"] == "owner-busy", other
        finally:
            stop_hostd(proc)
        assert proc.returncode == 0
        check = sp.run(args, input="", text=True, capture_output=True, timeout=5, env=env, check=False)
        assert check.returncode == 0 and json.loads(check.stdout)["generation"] != first["generation"]
        print(binary.name, mode, "admission, exclusion and release OK", flush=True)


def tokens(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-token-") as home:
        root = Path(home) / "profile"
        root.mkdir()
        proc, ready = start_hostd(binary, root, env={"HOME": home})
        try:

            def exchange(body):
                status, _, raw = http_req(
                    ready["host"],
                    ready["port"],
                    "POST",
                    "/oauth/token",
                    headers={"content-type": "application/json"},
                    body=json.dumps(body).encode(),
                )
                assert status == 200, status
                token = json.loads(raw)
                expiry = datetime.fromisoformat(token["refreshTokenExpiresAt"])
                access = datetime.fromisoformat(token["expiresAt"])
                assert expiry - access == timedelta(days=89)
                return token

            issued = exchange({"grantType": "pairing-token", "credential": ready["pairingToken"]})
            rotated = exchange({"grantType": "refresh_token", "refreshToken": issued["refreshToken"]})
            assert (
                issued["sessionId"] == rotated["sessionId"]
                and issued["refreshToken"] != rotated["refreshToken"]
            )
        finally:
            stop_hostd(proc)
        print(binary.name, "pair and rotation expiry OK", flush=True)


def git(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-helper-") as tmp:
        log = Path(tmp) / "starts"
        helper = Path(tmp) / "instrument"
        helper.write_text(
            f"#!{sys.executable}\n"
            + f"""
import os,sys
with open({str(log)!r},"a") as out:
    print(sys.argv[1],os.getpid(),file=out)
os.execv({str(binary.with_name("poracode-git-helper"))!r},sys.argv)
"""
        )
        helper.chmod(0o700)
        with host(binary, extra_env={"PORACODE_GIT_HELPER_BIN": str(helper)}) as (c, project, _):
            for _ in range(3):
                result = c.call(
                    "/api/git/call",
                    {"procedure": "getGitStatus", "payload": {"projectLocation": project["location"]}},
                )
                assert result["result"]["branch"] == "main"
            launches = [line for line in log.read_text().splitlines() if line.startswith("--serve-v3")]
            assert len(launches) == 1, launches
            pid = int(launches[0].split()[1])
            os.kill(pid, 0)
            # Retire the idle fixture only. Do not retry an uncertain Git mutation.
            os.kill(pid, 15)
            # Rust collects an exited child on the next checkout of its slot.
            for _ in range(200):
                state = sp.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, check=False)
                if state.stdout.strip().startswith(b"Z"):
                    break
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.01)
            else:
                raise AssertionError("retired helper was not reaped")
            result = c.call(
                "/api/git/call",
                {"procedure": "getGitStatus", "payload": {"projectLocation": project["location"]}},
            )
            assert result["result"]["branch"] == "main"
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                pass
            else:
                raise AssertionError("retired helper was not reaped after replacement")
            restarted = [line for line in log.read_text().splitlines() if line.startswith("--serve-v3")]
            assert len(restarted) == 2, restarted
            pid = int(restarted[1].split()[1])
        for _ in range(100):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.01)
        else:
            raise AssertionError("Git helper outlived owner")
        print(binary.name, "one warm Git helper and teardown OK", flush=True)


def rollback(binary):
    with host(binary) as (c, project, root), closing(sqlite3.connect(root / "state.sqlite")) as db:
        api, body = imported(c, project, root, 400)
        db.execute("""CREATE TRIGGER reject_late BEFORE INSERT ON thread_runtime_items
                     WHEN (SELECT count(*) FROM thread_runtime_items) >= 150
                     BEGIN SELECT RAISE(ABORT,'test late failure'); END""")
        c.call(api + "/command", body, expected=(400, 409, 422, 500, 503))
        assert not db.execute("SELECT id FROM threads WHERE id=?", (api.split("/")[-1],)).fetchone()
        assert db.execute("SELECT count(*) FROM thread_runtime_items").fetchone()[0] == 0
        db.execute("DROP TRIGGER reject_late")
        c.call(api + "/command", body)
        assert len(c.call(api + "/history")["runtimeItems"]) == 400
        print(binary.name, "late failure and retry OK", flush=True)


def snapshots(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-snapshots-") as tmp:
        home = Path(tmp)

        def run(*args, expected=0):
            p = sp.run(
                [binary, *args],
                input="",
                text=True,
                capture_output=True,
                timeout=10,
                env={"HOME": tmp, "PATH": "/usr/bin:/bin"},
                check=False,
            )
            assert p.returncode == expected, (args, p.stderr)
            return json.loads(p.stdout) if not expected else None

        db = home / "state.sqlite"
        dest = home / "copy.sqlite"
        assert run("--probe-lease", "--lease-path", home / "absent")["state"] == "free"
        with closing(sqlite3.connect(db)) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT)")
            for version, required in [(80, True), (81, False)]:
                conn.execute("INSERT OR REPLACE INTO app_state VALUES('schema_version', ?)", (str(version),))
                conn.commit()
                assert run("--upgrade-plan", db)["backupRequired"] is required
            copy = ["--backup-database", "--database", db, "--destination", dest]
            assert run(*copy)["schemaVersion"] == 81
            run(*copy, expected=1)
            assert run("--checkpoint-snapshot", "--database", dest)["ok"]
            with closing(sqlite3.connect(dest)) as saved:
                assert saved.execute("SELECT value FROM app_state").fetchone()[0] == "81"
                assert saved.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
        print(binary.name, "WAL backup, exclusive destination and migration plan OK", flush=True)


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        image = Path(arg).resolve()
        snapshots(image)
        tokens(image)
        admission(image, "--own-desktop-v1")
        admission(image, "--own-headless-v1")
        git(image)
        rollback(image)
