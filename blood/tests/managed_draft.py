"""Verify the managed desktop's entry-scoped composer transaction."""
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

from managed import APP, REPO, TMP, isolated, read_record, run

sys.path.insert(0, str(REPO / "blood/scripts"))
from visual_fixture import FIXTURES, seed


def exercise(folder):
    namespace = folder / "Desktop"
    env = isolated(folder, namespace)
    inventory = folder / "agents.json"
    kind = read_record(FIXTURES / "thread-history.json")["thread"]["agentKind"]
    inventory.write_text(json.dumps({
        "version": 99, "wsl": [],
        "windows": [{"kind": kind, "version": "1.0.0", "installed": True}],
    }))
    env.update(PORACODE_DEV_AGENT_STATUS_SEED=str(inventory), PORACODE_IS_DEV="1")
    fixture = folder / "sample"
    seed(fixture, env, False)
    root = Path(str(namespace) + ".host-v1")
    # Let the real owner establish layout, vault and lease before seeding
    # only the stopped disposable catalog. Its provenance must stay intact.
    run(folder, env)
    assert read_record(Path(str(namespace) + ".host-owner.json"))["phase"] == "stopped"
    src = sqlite3.connect(fixture / "data/state.sqlite")
    dest = sqlite3.connect(root / "state.sqlite")
    try:
        src.backup(dest)
    finally:
        src.close()
        dest.close()
    file = root / "settings.json"
    initial = read_record(file) if file.is_file() else {}
    initial.update(providerConfigs={"other": {"model": "unrelated"}},
                   providerModelPreferences={kind: {"previous": {"fast": False}}})
    file.write_text(json.dumps(initial))
    script = folder / "select.json"
    script.write_text(json.dumps({"events": [{
        "t": 0.01, "type": "activate",
        "key": "surface/workspace/body/stage/compose/target/cli/action",
    }]}))
    result = subprocess.run(
        [APP, "--scene", "workspace", "--size", "1440x900", "--frames", "5",
         "--script", script, "--snap", folder / "draft.png"],
        cwd=folder, env=env, capture_output=True, timeout=50)
    assert result.returncode == 0, result.stderr[:240]
    stored = read_record(file)
    config = stored["providerConfigs"][kind]
    assert config["model"]
    assert "crew" not in config and "agentKind" not in config
    assert stored["providerConfigs"]["other"] == {"model": "unrelated"}
    values = stored["providerModelPreferences"][kind]
    assert values["previous"] == {"fast": False}
    assert config["model"] in values
    assert "lastPresentationModeByAgent" not in stored or not stored["lastPresentationModeByAgent"].get(kind)
    run(folder, env)
    restored = read_record(file)
    assert restored["providerConfigs"] == stored["providerConfigs"]
    assert restored["providerModelPreferences"] == stored["providerModelPreferences"]
    assert read_record(Path(str(namespace) + ".host-owner.json"))["phase"] == "stopped"
    print("PASS  managed composer saves two scoped entries and retains other defaults across restart")


if __name__ == "__main__":
    TMP.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="draft-owner-", dir=TMP) as temp:
        exercise(Path(temp))
