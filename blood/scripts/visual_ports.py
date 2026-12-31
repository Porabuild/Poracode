"""Provide a deterministic, private listener table to the mock Electron process."""

import os
from pathlib import Path
import shlex
import sys


def prepare(profile: Path, env: dict[str, str]):
    if sys.platform not in {"darwin", "linux"}:
        raise ValueError("The deterministic local port reference requires lsof or ss.")
    # Only the disposable child's command lookup changes. The test never
    # captures a workstation process name, owner or listening service.
    folder = profile.parent / "port-fixture"
    folder.mkdir(mode=0o700)
    def command(name, expected, rows):
        system = "/bin/" + name if name == "ps" else "/usr/bin/" + name
        if name == "lsof":
            system = "/usr/sbin/lsof"
        file = folder / name
        file.write_text(
            "#!/bin/sh\n"
            f'if [ "$*" != {shlex.quote(expected)} ]; then exec {system} "$@"; fi\n'
            f"printf 'used' > {shlex.quote(str(folder / (name+'.used')))}\n"
            f"printf '%s\\n' {shlex.quote(rows)}\n")
        file.chmod(0o700)
    command("ps", "-axo pid=,lstart=,comm=", "3123456 Mon Dec 28 00:00:00 2026 Preview\n3123457 Mon Dec 28 00:00:01 2026 Docs")
    if sys.platform == "darwin":
        command("lsof", "-nP -iTCP -sTCP:LISTEN -Fpn", "p3123456\nn127.0.0.1:3000\np3123457\nn127.0.0.1:5173")
    else:
        command("ss", "-H -ltnp", 'LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:(("Preview",pid=3123456,fd=1))\nLISTEN 0 128 127.0.0.1:5173 0.0.0.0:* users:(("Docs",pid=3123457,fd=2))')
    env["PATH"] = str(folder) + os.pathsep + env["PATH"]


def require(profile: Path):
    folder = profile.parent / "port-fixture"
    if not (folder / "ps").is_file() or not (folder / ("lsof" if sys.platform == "darwin" else "ss")).is_file():
        raise ValueError("Launch a separate mock port capture with visual_parity.py and no --session.")
