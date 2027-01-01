"""Probe the CLI against a disposable owner with only fixture account stores."""

import json
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path


def exercise(cli, owner, helpers, registry):
    with tempfile.TemporaryDirectory(prefix="poracode-accounts-") as name:
        home = Path(name)
        (home / "index.html").write_text("fixture")
        program = home / "fx"
        program.write_text(
            f"#!{sys.executable}\n"
            + r"""
import json, os, sys
from pathlib import Path
marker = Path(os.environ["HOME"])/"signed-out"
if "--version" in sys.argv:
    print("1.2.3")
elif sys.argv[1:] == ["logout", "google"]:
    marker.write_text("ok")
elif sys.argv[1:] == ["status","--json"]:
    assert os.environ["FX_AUTO_UPGRADE"] == "0"
    print(json.dumps(dict(kind="status",connected_providers=[] if marker.exists() else ["google","other"],secret="not-for-client")))
else:
    sys.exit(1)
"""
        )
        program.chmod(0o700)
        profile = home / "profile.host-v1"
        manifest = profile / "cache/acp-registry.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(
            json.dumps(
                {
                    "agents": [
                        {
                            "id": "sample",
                            "name": "Sample",
                            "version": "1.0.0",
                            "distribution": {"npx": {"package": "sample@1.0.0", "args": ["--stdio"]}},
                        }
                    ]
                }
            )
        )
        env = {
            "PATH": f"{home}:/usr/bin:/bin",
            "HOME": name,
            "NODE_EXTRA_CA_CERTS": str(home / "unavailable-test-roots.pem"),
            "TMPDIR": name,
            "SHELL": "/bin/sh",
            "PORACODE_BASE_DIR": str(home / "profile"),
            "PORACODE_WEB_ROOT": name,
            "PORACODE_HOSTD_BIN": str(owner),
            "PORACODE_CREDSTORE_TEST_VAULT_DIR": str(home / "vault"),
            "PORACODE_TELEMETRY_ENABLED": "0",
            "DO_NOT_TRACK": "1",
        }
        for helper in ("execd", "hostdb-writer", "git-helper", "mcp-relay"):
            env["PORACODE_" + helper.replace("-", "_").upper() + "_BIN"] = str(
                helpers / ("poracode-" + helper)
            )

        def call(*args):
            p = sp.run(
                [cli, *args, "--json"],
                env=env,
                cwd=home,
                capture_output=True,
                timeout=30,
                text=True,
                check=False,
            )
            assert p.returncode == 0, (args, p.stdout[:300], p.stderr[:300])
            assert "not-for-client" not in p.stdout
            return json.loads(p.stdout)

        with sp.Popen(
            [cli, "serve", "--no-open", "--host", "127.0.0.1", "--port", "0", "--", "--exit-on-stdin-eof"],
            env=env,
            cwd=home,
            stdin=sp.PIPE,
            stdout=sp.DEVNULL,
            stderr=sp.PIPE,
        ) as proc:
            try:
                deadline = time.monotonic() + 15
                while not (profile / "host-control.json").exists():
                    assert time.monotonic() < deadline and proc.poll() is None
                    time.sleep(0.02)
                assert call("auth", "accounts", "fx")["providers"] == [{"id": "google", "label": "Google"}]
                call("auth", "logout", "fx", "--credential", "google")
                assert (home / "signed-out").exists() and call("auth", "accounts", "fx")["providers"] == []
                if registry:
                    call("providers", "install", "sample")
                    settings = json.loads((profile / "settings.json").read_text())
                    assert settings["agentInstances"]["sample"]["config"]["args"] == [
                        "-y",
                        "sample@1.0.0",
                        "--stdio",
                    ]
                    assert (
                        settings["acpRegistryInstalledAgents"]["sample"]["installations"]["native"][
                            "layoutVersion"
                        ]
                        == 2
                    )
                print(
                    owner.name,
                    "account listing, removal and refresh OK",
                    "with cached registry" if registry else "",
                )
            finally:
                proc.stdin.close()
                proc.wait(timeout=10)


if __name__ == "__main__":
    exercise(*(Path(arg).resolve() for arg in sys.argv[1:4]), "--registry" in sys.argv[4:])
