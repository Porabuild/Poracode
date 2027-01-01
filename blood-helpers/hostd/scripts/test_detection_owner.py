"""Probe the live inventory with a disposable HOME and local fixture executables."""

import json
import re
import sys
import time
from pathlib import Path

from diff_integration_phase6_live import host


def run(binary: Path) -> None:
    marker = "fixture-secret-never-returned"
    registry = Path(__file__).resolve().parents[1] / "supervisor_host/providers/registry.blood"
    # Shadow every registered CLI, even on developer machines with global installs.
    names = {
        name
        for group in re.findall(r"binaries:\s*\[([^]]+)\]", registry.read_text())
        for name in re.findall(r'"([a-z0-9-]+)"', group)
    }
    assert {"qwen", "codex"} <= names
    with host(binary, extra_env={"QWEN_API_KEY": marker}) as (client, _, root):
        home = root.parent
        for name in names:
            fixture = home / name
            fixture.write_text("#!/bin/sh\n[ \"$1\" = --version ] || exit 1\nprintf 'v1.2.3' >&2\n")
            fixture.chmod(0o700)
        auth = home / ".codex/auth.json"
        auth.parent.mkdir()
        auth.write_text(json.dumps({"test": marker}))
        path = root / "cache/agent-status-cache.json"
        path.parent.mkdir(exist_ok=True)
        old = {"version": 98, "windows": [{
            "kind": "qwen", "installed": True, "executablePath": str(home / "qwen"),
            "version": "0.0.1", "capabilities": {}, "authState": "unknown",
        }], "wsl": []}
        path.write_text(json.dumps(old))
        deadline = time.monotonic() + 10
        while True:
            result = client.call("/api/agent-statuses")
            rows = {row["kind"]: row for row in result["windows"]}
            for name in ["qwen", "codex"]:
                row = rows[name]
                assert row["installed"] and row["authState"] == "authenticated", row
                assert row["capabilities"]["presentationModes"] == ["terminal", "gui"]
                assert row["capabilities"]["models"]
            assert marker not in json.dumps(result)
            if rows["qwen"].get("version") == "1.2.3":
                break
            assert time.monotonic() < deadline, "stderr-only version probe did not settle"
            time.sleep(0.05)
        cached = path.read_text()
        assert marker not in cached
        saved = {row["kind"]: row for row in json.loads(cached)["windows"]}
        assert saved["qwen"]["version"] == "1.2.3"
        assert saved["codex"]["authState"] == "authenticated"


if __name__ == "__main__":
    run(Path(sys.argv[1]))
    print("Live native detection, status cache refresh and secret exclusion passed")
