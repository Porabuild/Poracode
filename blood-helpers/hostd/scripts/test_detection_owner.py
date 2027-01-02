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
        }, {
            "kind": "claude:fireworks-nexus", "installed": True, "executablePath": str(home / "claude"),
            "version": "2.1.250", "capabilities": {"efforts": ["low", "medium", "high", "xHigh", "max"], "models": [{"id": "stale-cached", "label": "Stale"}]},
            "authState": "unknown",
        }], "wsl": []}
        path.write_text(json.dumps(old))
        fw_dir = home / "claude-fw"
        fw_dir.mkdir()
        client.call("/api/settings/agent-profiles/command", {
            "kind": "create",
            "payload": {
                "id": "fireworks-nexus",
                "driver": "claude",
                "displayName": "Fireworks Nexus",
                "config": {
                    "configDir": str(fw_dir),
                    "models": [{"id": "deepseek-v4p1-flash-1214[1m]", "label": "DeepSeek V4.1 Flash"}],
                    "efforts": ["low", "high", "max", "ultracode"],
                    "defaultEffort": "max",
                    "modelEfforts": {"deepseek-v4p1-flash-1214[1m]": ["low", "high", "max", "ultracode"]},
                },
            },
        })
        deadline = time.monotonic() + 10
        while True:
            result = client.call("/api/agent-statuses")
            rows = {row["kind"]: row for row in result["windows"]}
            for name in ["qwen", "codex"]:
                row = rows[name]
                assert row["installed"] and row["authState"] == "authenticated", row
                assert row["capabilities"]["presentationModes"] == ["terminal", "gui"]
                assert row["capabilities"]["models"]
            fw = rows["claude:fireworks-nexus"]
            assert fw["installed"] and fw["label"] == "Fireworks Nexus", fw
            fw_caps = fw["capabilities"]
            assert fw_caps["efforts"] == ["low", "high", "max"], fw_caps
            assert fw_caps["defaultEffort"] == "max", fw_caps
            fw_model_ids = [m["id"] for m in fw_caps["models"]]
            assert "stale-cached" not in fw_model_ids, fw_caps
            assert "claude-opus-5" in fw_model_ids and "claude-sonnet-5" in fw_model_ids, fw_caps
            assert any(m["id"] == "deepseek-v4p1-flash-1214[1m]" and m["label"] == "DeepSeek V4.1 Flash" for m in fw_caps["models"]), fw_caps
            assert fw_caps["modelEfforts"]["deepseek-v4p1-flash-1214[1m]"] == ["low", "high", "max"], fw_caps
            assert fw_caps["modelContextSizes"]["deepseek-v4p1-flash-1214[1m]"] == ["400k", "1m"], fw_caps
            assert "deepseek-v4p1-flash-1214[1m]" in fw_caps["workflowModels"], fw_caps
            assert marker not in json.dumps(result)
            if rows["qwen"].get("version") == "1.2.3":
                break
            assert time.monotonic() < deadline, "stderr-only version probe did not settle"
            time.sleep(0.05)
        # Widening/removing efforts and dropping custom models must take effect immediately without stale cache poisoning.
        client.call("/api/settings/agent-profiles/command", {
            "kind": "update",
            "instanceId": "fireworks-nexus",
            "config": {"configDir": str(fw_dir)},
        })
        updated = {row["kind"]: row for row in client.call("/api/agent-statuses")["windows"]}
        updated_caps = updated["claude:fireworks-nexus"]["capabilities"]
        assert updated_caps["efforts"] == ["low", "medium", "high", "xHigh", "max"], updated_caps
        assert updated_caps["defaultEffort"] == "medium", updated_caps
        updated_ids = [m["id"] for m in updated_caps["models"]]
        assert "deepseek-v4p1-flash-1214[1m]" not in updated_ids, updated_caps
        assert "stale-cached" not in updated_ids and "claude-opus-5" in updated_ids, updated_caps
        cached = path.read_text()
        assert marker not in cached
        saved = {row["kind"]: row for row in json.loads(cached)["windows"]}
        assert saved["qwen"]["version"] == "1.2.3"
        assert saved["codex"]["authState"] == "authenticated"


if __name__ == "__main__":
    run(Path(sys.argv[1]))
    print("Live native detection, status cache refresh and secret exclusion passed")
