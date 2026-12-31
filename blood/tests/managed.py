#!/usr/bin/env python3
"""Exercise the actual desktop binary with private roots and real host helpers."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[2]
DESKTOP = REPO / "dist/desktop-blood"
SUFFIX = ".exe" if os.name == "nt" else ""
APP = DESKTOP / ("Poracode" + SUFFIX)
HOST = DESKTOP / "libexec" / ("poracode-hostd" + SUFFIX)
TMP = REPO / "tmp/blood"


def isolated(folder, namespace):
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "DISPLAY",
        "XAUTHORITY", "XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "LD_LIBRARY_PATH",
        "VK_ICD_FILENAMES", "VK_DRIVER_FILES", "LP_NUM_THREADS", "LANG", "LC_ALL",
    }}
    return dict(env, HOME=str(folder), USERPROFILE=str(folder), TMPDIR=str(folder),
                TMP=str(folder), TEMP=str(folder), APPDATA=str(folder), LOCALAPPDATA=str(folder),
                SHELL="/bin/bash", DO_NOT_TRACK="1", PORACODE_TELEMETRY_ENABLED="0",
                PORACODE_MOCK_AGENTS="1", PORACODE_BASE_DIR=str(namespace),
                PORACODE_REMOTE_ACCESS_HOST="127.0.0.1", PORACODE_REMOTE_ACCESS_PORT="0",
                PORACODE_CREDSTORE_TEST_VAULT_DIR=str(folder / "vault"))


def run(folder, env, expect_ok=True, output=None, scene="workspace"):
    target = output or folder / "test.png"
    result = subprocess.run([APP, "--scene", scene, "--size", "1280x800",
                             "--theme", "dark", "--scale", "2", "--snap", target],
                            cwd=folder, env=env, capture_output=True, timeout=50)
    for forbidden in (b"pairingUrl", b"#token=", b"accessToken", b"refreshToken", b"keyBase64"):
        assert forbidden not in result.stdout + result.stderr, "credential printed"
    if expect_ok:
        assert result.returncode == 0, result.stderr[:300]
        assert b"Managed session connected. Protocol 17" in result.stdout
        assert target.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    else:
        assert result.returncode != 0 and b"Managed session connected" not in result.stdout
    return result


def read_record(path):
    return json.loads(path.read_text())


def children(pid):
    # Query only direct children of the disposable test desktop.
    output = subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True)
    return [int(value) for value in output.stdout.split()]


def wait_ready(record, process):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline and process.poll() is None:
        if record.is_file():
            entry = read_record(record)
            if entry["pid"] == process.pid and entry["phase"] == "ready":
                return entry
        time.sleep(0.05)
    raise RuntimeError("The test desktop did not publish its own live generation")


def exercise_loss(folder, env, record):
    process = subprocess.Popen([APP], cwd=folder, env=env, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, start_new_session=True)
    try:
        entry = wait_ready(record, process)
        assert entry["kind"] == "desktop"
        duplicate = run(folder, env, False)
        assert b"in use" in duplicate.stderr
        assert read_record(record)["generation"] == entry["generation"]
        lease = None
        for pid in children(process.pid):
            arguments = subprocess.run(["ps", "-p", str(pid), "-o", "command="],
                                       check=True, capture_output=True, text=True).stdout
            if "--own-desktop-v2" in arguments and entry["dataRoot"] in arguments:
                lease = pid
        assert lease is not None, "managed desktop does not own the profile helper"
        # Test abrupt loss of only this run's lease. No other PID is eligible.
        os.kill(lease, signal.SIGKILL)
        stdout, stderr = process.communicate(timeout=14)
        assert process.returncode == 1, (stdout[:100], stderr[:100])
        assert not children(process.pid)
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def exercise_preferences(folder, env, root):
    script = folder / "preference.json"
    script.write_text(json.dumps({"events": [{
        "t": 0.01, "type": "activate",
        "key": "surface/settings/detail/page/appearance/sections/typography/rows/word-wrap/toggle/action",
    }]}))
    for enabled in (True, False):
        result = subprocess.run(
            [APP, "--scene", "settings-appearance", "--size", "1280x1440",
             "--frames", "5", "--script", script, "--snap", folder / "preference.png"],
            cwd=folder, env=env, capture_output=True, timeout=50)
        assert result.returncode == 0, result.stderr[:250]
        stored = read_record(root / "settings.json")
        assert stored["codeWordWrap"] is enabled
    print("PASS  managed setting commits through the owner and survives restart")


def exercise_server_tools(folder, env, root):
    script = folder / "mcp.json"
    script.write_text(json.dumps({"events": [
        {"t": 0.01, "type": "activate",
         "key": "surface/settings/detail/page/mcp-servers/sections/manager/builtins/list/builtin-row/#0/body/tools-row/tools/action"},
        {"t": 0.06, "type": "activate",
         "key": "surface/server-page-builtin/place/panel/tools/#0/toggle/action"},
    ]}))
    for disabled in (True, False):
        result = subprocess.run(
            [APP, "--scene", "settings-mcp", "--size", "1280x1000",
             "--frames", "8", "--script", script, "--snap", folder / "mcp-test.png"],
            cwd=folder, env=env, capture_output=True, timeout=50)
        assert result.returncode == 0, result.stderr[:250]
        stored = read_record(root / "settings.json")
        assert ("api" in stored.get("disabledBuiltInMcpTools", {}).get("browser", [])) is disabled
        assert stored["codeWordWrap"] is False
    print("PASS  desktop MCP permissions survive restart and retain unrelated preferences")


def exercise(folder, window):
    namespace = folder / "Desktop Ω"
    root = Path(str(namespace) + ".host-v1")
    record = Path(str(namespace) + ".host-owner.json")
    env = isolated(folder, namespace)
    run(folder, env)
    first = read_record(record)
    assert first["phase"] == "stopped" and first["kind"] == "desktop"
    assert first["dataRoot"] == str(root)
    manifest = read_record(root / "host-root.json")
    assert manifest["layoutVersion"] == 2 and len(manifest["createdAt"]) == 24
    state = root / "host-credentials.json"
    provenance = state.read_bytes()
    assert read_record(state)["mode"] == "os-sealed"
    run(folder, env)
    assert read_record(record)["generation"] != first["generation"]
    assert state.read_bytes() == provenance
    print("PASS  desktop admission, delegated grant, HTTP, WS, clean stop and restart")
    run(folder, env, scene="composer-memory")
    assert read_record(record)["phase"] == "stopped"
    assert state.read_bytes() == provenance
    print("PASS  composer reads memory status on the private managed control connection")
    exercise_preferences(folder, env, root)
    exercise_server_tools(folder, env, root)
    if window:
        exercise_loss(folder, env, record)
        run(folder, env)
        print("PASS  live duplicate refusal, abrupt lease loss and safe re-admission")
    changed = read_record(state)
    changed["keyFingerprint"] = "0" * 64
    state.write_text(json.dumps(changed))
    vault = next((folder / "vault").glob("vault-*.json"))
    original = hashlib.sha256(vault.read_bytes()).digest()
    assert b"credential" in run(folder, env, False).stderr
    assert hashlib.sha256(vault.read_bytes()).digest() == original
    assert read_record(state) == changed
    state.write_bytes(provenance)
    vault.unlink()
    assert b"credential" in run(folder, env, False).stderr
    assert not vault.exists() and state.read_bytes() == provenance
    print("PASS  missing and mismatched established keys fail closed without replacement")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--window", action="store_true", help="exercise POSIX owner-loss display path")
    args = parser.parse_args()
    if args.window and sys.platform == "win32":
        parser.error("--window uses POSIX child process observers")
    TMP.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="owner-", dir=TMP) as temp:
        exercise(Path(temp), args.window)
