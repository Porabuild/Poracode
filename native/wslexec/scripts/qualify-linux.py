#!/usr/bin/env python3
"""Portable Linux qualification probe for poracode-wslexec.

Exercises the shipped static musl binary on a real Linux/WSL kernel:
  1. --hello capability handshake
  2. --serve-v1 process-tree containment: spawns a HUP-immune, double-forked
     setsid grandchild with stdio redirected to /dev/null and verifies that
     shutdown tears down the daemon, direct child, and escaped grandchild.

Usage:
  python3 native/wslexec/scripts/qualify-linux.py <path-to-poracode-wslexec>
"""

import json
import os
import subprocess
import sys
import tempfile
import time


def wait_for_file(path: str, timeout_s: float) -> str | None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if os.path.exists(path):
            data = open(path, "r", encoding="utf-8").read().strip()
            if data:
                return data
        time.sleep(0.05)
    return None


def pid_alive(pid: int) -> bool:
    return os.path.exists(f"/proc/{pid}")


def probe_hello(binary: str) -> None:
    out = subprocess.check_output([binary, "--hello"], text=True, timeout=10)
    info = json.loads(out)
    assert info.get("helper") == "poracode-wslexec", f"unexpected helper: {info}"
    assert info.get("platform") == "linux", f"unexpected platform: {info}"
    print(f"PASS --hello: protocolVersion={info.get('protocolVersion')} pid={info.get('pid')}")


def probe_escape_reap(binary: str) -> None:
    with tempfile.TemporaryDirectory(prefix="poracode-wslexec-qualify-") as td:
        pid_file = os.path.join(td, "grandchild.pid")
        proc = subprocess.Popen(
            [binary, "--serve-v1"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            hello = json.loads(proc.stdout.readline())
            assert hello.get("helper") == "poracode-wslexec", f"unexpected first frame: {hello}"
            assert hello.get("protocolVersion") == 1, f"unexpected protocolVersion: {hello}"

            # Double-fork + setsid + HUP-ignore + closed stdio grandchild.
            escape_py = (
                "import os, signal, time\n"
                "signal.signal(signal.SIGHUP, signal.SIG_IGN)\n"
                "pid1 = os.fork()\n"
                "if pid1 == 0:\n"
                "    os.setsid()\n"
                "    pid2 = os.fork()\n"
                "    if pid2 > 0:\n"
                "        os._exit(0)\n"
                f"    with open({pid_file!r}, 'w', encoding='utf-8') as f:\n"
                "        f.write(str(os.getpid()))\n"
                "    fd = os.open('/dev/null', os.O_RDWR)\n"
                "    os.dup2(fd, 0); os.dup2(fd, 1); os.dup2(fd, 2)\n"
                "    time.sleep(60)\n"
                "time.sleep(60)\n"
            )
            req = {
                "protocolVersion": 1,
                "id": 1,
                "request": {
                    "op": "spawn",
                    "command": "python3",
                    "argv": ["-c", escape_py],
                    "cwd": td,
                    "env": {},
                    "cols": 80,
                    "rows": 24,
                },
            }
            proc.stdin.write(json.dumps(req) + "\n")
            proc.stdin.flush()

            grandchild_raw = wait_for_file(pid_file, 5.0)
            assert grandchild_raw is not None, "grandchild did not write its pid file"
            grandchild_pid = int(grandchild_raw)
            assert pid_alive(grandchild_pid), f"grandchild {grandchild_pid} not alive before shutdown"

            proc.stdin.write(
                json.dumps({"protocolVersion": 1, "id": 2, "request": {"op": "shutdown"}}) + "\n"
            )
            proc.stdin.flush()
            proc.wait(timeout=10)

            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and pid_alive(grandchild_pid):
                time.sleep(0.05)

            assert not pid_alive(grandchild_pid), (
                f"escaped grandchild {grandchild_pid} survived daemon shutdown"
            )
            print(f"PASS --serve-v1 escape reap: grandchild pid={grandchild_pid} terminated on shutdown")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        return 0 if len(sys.argv) == 2 else 2

    binary = sys.argv[1]
    if not os.path.isfile(binary):
        print(f"ERROR: binary not found: {binary}", file=sys.stderr)
        return 1

    probe_hello(binary)
    probe_escape_reap(binary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
