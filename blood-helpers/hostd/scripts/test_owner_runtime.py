"""Owner CLI, real metrics and checkout effects in a disposable local repository."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile

from diff_common import http_req
from diff_integration_phase6_live import host


def run(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-8h1-flags-") as directory:
        root = Path(directory)
        env = dict(HOME=directory, PORACODE_BASE_DIR=directory, PATH=os.defpath)
        for flag in ["--credstore", "--mcp-relay", "--acp-manifests"]:
            result = sp.run([binary, "--serve", "--root", root, "--exit-on-stdin-eof", flag,
                             root / "missing"], stdin=sp.DEVNULL, capture_output=True, env=env, timeout=15)
            assert result.returncode != 0 and not result.stdout and flag[2:].encode() in result.stderr, flag
        bad = sp.run([binary, "--serve", "--root", root, "--exit-on-stdin-eof", "--supervisor-framed-token", "private"],
                     stdin=sp.DEVNULL, capture_output=True, env=env, timeout=15)
        assert bad.returncode != 0 and b"--supervisor-framed-addr" in bad.stderr and b"private" not in bad.stderr
        flags = ["--shutdown-drain-ms=1200"]
        if os.name != "nt":
            for slot in ["credstore", "mcp-relay"]:
                helper = root / slot
                info = {"helper": "poracode-" + slot, "helperVersion": "0.1.0", "private": "omit"}
                if slot == "mcp-relay":
                    info.update(probe=True, relayConfigVersion=1, httpRelay=True, scopedLaunch=True)
                helper.write_text("#!/bin/sh\ntest \"$1\" = --hello && echo '" + json.dumps(info) + "'\n")
                helper.chmod(0o700)
                flags.extend(["--" + slot, str(helper)])
        with host(binary, flags=flags) as (client, project, profile):
            status, _, raw = http_req(client.host, client.port, "GET", "/metrics", headers=client.headers)
            assert status == 200, (status, raw[:200])
            metrics = json.loads(raw)
            assert all("private" not in info for info in metrics["helpers"].values())
            assert metrics["process"]["rssBytes"] > 0
            assert metrics["helpers"] == client.ready["helpers"]
            assert "execd" in metrics["helpers"]
            if os.name != "nt":
                assert {"credstore", "mcp-relay"} <= metrics["helpers"].keys()
            repo = Path(project["location"]["path"])
            env.update(HOME=str(profile.parent), GIT_CONFIG_NOSYSTEM="1")

            def git(*args):
                return sp.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args], cwd=repo, text=True, env=env).strip()

            (repo / ".gitignore").write_text(".env\nsecret/\nnode_modules/\n")
            git("add", ".gitignore")
            git("commit", "-qm", "ignore")
            (repo / ".env").write_text("fixture")
            for folder in ("secret", "node_modules"):
                (repo / folder).mkdir()
                (repo / folder / ".env").write_text("fixture")
            checkout = profile.parent / "new checkout"
            job = dict(projectLocation=project["location"], path=str(checkout), branch="topic/a",
                       createBranch=True, sourceBranch="main", ownerToken="test-owner",
                       startPoint=git("rev-parse", "HEAD"), copyIgnoredPatterns=[".env"])
            body = {"procedure": "gitAddWorktree", "payload": job}
            client.call("/api/git/call", body)
            assert git("config", "branch.topic/a.poracodeOwner") == "test-owner"
            assert git("config", "branch.topic/a.poracodeSource") == "main"
            assert (checkout / ".env").read_text() == (checkout / "secret/.env").read_text() == "fixture"
            assert not (checkout / "node_modules").exists()
            # A nonempty destination makes Git reject the checkout after the
            # branch and both ownership markers have been created.
            blocked = profile.parent / "occupied"
            blocked.mkdir()
            (blocked / "preserve").write_text("unchanged")
            job.update(branch="topic/rollback", path=str(blocked))
            client.call("/api/git/call", body, expected=(400, 409, 422))
            assert (blocked / "preserve").read_text() == "unchanged"
            assert not git("branch", "--list", "topic/rollback")
            for key in ("poracodeOwner", "poracodeSource"):
                absent = sp.run(["git", "config", "--local", "--get", "branch.topic/rollback." + key],
                                env=env, cwd=repo, capture_output=True)
                assert absent.returncode == 1, key
            assert git("config", "branch.topic/a.poracodeOwner") == "test-owner"
            job.update(path=str(profile.parent / "second checkout"))
            client.call("/api/git/call", body)
            assert git("config", "branch.topic/rollback.poracodeSource") == "main"
            git("commit", "--allow-empty", "-qm", "advance")
            job.update(branch="topic/b", path=str(profile.parent / "refused"))
            client.call("/api/git/call", body, expected=(400, 409, 422))
            assert "topic/b" not in git("branch", "--list")
    print("PASS owner flags, verified helper metrics, RSS, owned checkout, failed-add rollback, retry and stale source refusal")


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve())
