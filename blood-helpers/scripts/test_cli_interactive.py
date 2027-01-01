"""A real isolated owner, terminal prompt and local provider. No network or logins."""

import json
import os
import select
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "hostd/scripts"))
from diff_integration_requests import AGENT


def exercise(cli, owner, helpers, option, rust):
    import pty

    with tempfile.TemporaryDirectory(prefix="poracode-interactive-", dir="/tmp") as name:
        home = Path(name)
        repo = home / "repo"
        repo.mkdir()
        (home / "index.html").write_text("fixture")
        source = home / "source file.txt"
        source.write_text("test data")
        agent = home / AGENT[0]
        agent.write_text(
            AGENT[1]
            .replace(
                'turn = msg["id"]',
                """turn = msg["id"]
        with open(os.path.join(os.environ["HOME"],"blocks"),"w") as out:
            json.dump(msg["params"]["prompt"],out)""",
            )
            .replace("import json,sys", "import json,sys,os")
        )
        agent.chmod(0o700)
        env = {
            "PATH": f"{home}:/usr/bin:/bin",
            "HOME": name,
            "TMPDIR": name,
            "SHELL": "/bin/sh",
            "PORACODE_BASE_DIR": str(home / "profile"),
            "PORACODE_WEB_ROOT": name,
            "PORACODE_HOSTD_BIN": str(owner),
            "PORACODE_CREDSTORE_TEST_VAULT_DIR": str(home / "vault"),
            "PORACODE_TELEMETRY_ENABLED": "0",
            "DO_NOT_TRACK": "1",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
        }
        for helper in ("execd", "hostdb-writer", "git-helper", "mcp-relay"):
            env["PORACODE_" + helper.replace("-", "_").upper() + "_BIN"] = str(
                helpers / ("poracode-" + helper)
            )
        master, slave = pty.openpty()
        args = [
            cli,
            ("-p" if option == "--attach" else "run"),
            "list files",
            "--interactive",
            "--standalone",
            "--directory",
            str(repo),
            "--provider",
            agent.name,
            "--model",
            ("qwen3.8-flash" if rust else "default"),
            option,
            source,
        ]
        if rust:
            args.extend(["--approval-policy", "default"])
        try:
            with sp.Popen(args, env=env, cwd=repo, stdin=slave, stdout=slave, stderr=slave) as proc:
                output = b""
                answered = False
                form = 0
                deadline = time.monotonic() + 25
                try:
                    while proc.poll() is None or select.select([master], [], [], 0)[0]:
                        assert time.monotonic() < deadline, output[:500]
                        if select.select([master], [], [], 0.1)[0]:
                            output += os.read(master, 8192)
                            if b"Allow" in output and not answered:
                                os.write(master, b"1\n")
                                answered = True
                            if b"Branch?" in output and form == 0:
                                os.write(master, b"j\n")
                                form = 1
                            if b"Response JSON" in output and form == 1:
                                os.write(master, b'{"action":"accept","content":{"branch":"main"}}\n')
                                form = 2
                    assert proc.returncode == 0 and answered and form == 2 and b"confirmed" in output, output[
                        :500
                    ]
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=5)
        finally:
            os.close(slave)
            os.close(master)
        blocks = json.loads((home / "blocks").read_text())
        assert blocks[1]["text"].startswith("list files @"), blocks
        assert blocks[0]["type"] == "resource_link" and "attachments" in blocks[0]["uri"], blocks
        assert any(p.read_text() == "test data" for p in home.glob("*/attachments/*/*.txt"))
        print(cli.name, option, "interactive permission and attachment OK")


if __name__ == "__main__":
    exercise(*(Path(arg).resolve() for arg in sys.argv[1:4]), sys.argv[4], "--rust" in sys.argv[5:])
