#!/usr/bin/env python3
"""Compare macOS WindowServer frames from the managed mock and its paired desktop."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[2]


def verify(session, data, env):
    if not data["appPid"] or data["mode"] != "mock" or data["state"] != "ready":
        raise RuntimeError("Missing disposable Electron process")
    with tempfile.TemporaryDirectory(prefix="chrome-", dir=session.parent) as tmp:
        probe = Path(tmp) / "window"
        subprocess.run(["swiftc", "blood/tests/window-probe.swift", "-o", probe],
                       cwd=REPO, env=env, check=True)
        result = subprocess.run(["node", "blood/tests/live-chrome.mjs", session, probe],
                                cwd=REPO, env=env)
        if result.returncode:
            raise SystemExit(result.returncode)


if __name__ == "__main__":
    if sys.platform != "darwin":
        print("SKIP live traffic lights require macOS")
    else:
        os.execv(sys.executable, [sys.executable, "-B", str(REPO / "blood/scripts/visual_parity.py"),
                                  "--verify-live-chrome", *sys.argv[1:]])
