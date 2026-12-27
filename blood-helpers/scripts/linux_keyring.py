"""End-to-end credstore check on a private D-Bus and GNOME Keyring."""
from __future__ import annotations

import os
from pathlib import Path
import secrets
import shutil
import subprocess as sp
import sys
import tempfile
import time
import uuid

from lab import BIN, RUST, SYSTEM, executable, identical, isolated, require, running
from verify_credstore import KEY, OTHER, VAULT, invoke


def inside(root):
    # The outer process provided a new HOME with no bus or keyring environment.
    # Require the freshly allocated bus and a private control directory.
    require(os.environ.get("DBUS_SESSION_BUS_ADDRESS"), "no session bus")
    require(Path.home() == root / "home" and not (root / "home/.local").exists(), "unexpected home")
    ctl = root / "control"
    ctl.mkdir(mode=0o700)
    env = os.environ.copy()
    env["GNOME_KEYRING_CONTROL"] = str(ctl)
    service = ["gnome-keyring-daemon", "--foreground", "--components=secrets",
               "--control-directory", str(ctl), "--unlock"]
    with sp.Popen(service, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.PIPE) as daemon:
        try:
            daemon.stdin.write(secrets.token_hex(32).encode())
            daemon.stdin.close()
            until = time.monotonic() + 6
            while True:
                require(daemon.poll() is None and time.monotonic() < until, "private keyring did not open")
                query = ["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus",
                         "--object-path", "/org/freedesktop/DBus", "--method",
                         "org.freedesktop.DBus.GetConnectionUnixProcessID", "org.freedesktop.secrets"]
                check = sp.run(query, capture_output=True, timeout=3, env=env)
                if check.returncode == 0:
                    require(f"uint32 {daemon.pid},".encode() in check.stdout, "secret service owner mismatch")
                    break
                time.sleep(0.02)
            rust, blood = (executable(folder, "credstore") for folder in (RUST, BIN))
            for writer, reader in [(rust, blood), (blood, rust)]:
                target = dict(service="com.poracode.fixture." + uuid.uuid4().hex, recordId="smoke-root")

                def operation(binary, kind, **args):
                    require(daemon.poll() is None, "lost private keyring")
                    return invoke(binary, root, env, {**target, "op": kind, **args})

                require(operation(writer, "status")["available"], "service unavailable")
                identical("absent", "not_found", operation(reader, "unseal")["code"])
                require(operation(writer, "seal", keyBase64=KEY)["created"], "key not written")
                identical("cross-process read", KEY, operation(reader, "unseal")["keyBase64"])
                require(not operation(reader, "seal", keyBase64=KEY)["created"], "duplicate create")
                identical("different key", "collision", operation(reader, "seal", keyBase64=OTHER)["code"])
                require(operation(reader, "delete")["deleted"], "delete failed")
                identical("post-delete", "not_found", operation(writer, "unseal")["code"])
            print("Private Secret Service passed both Rust/Blood directions")
        finally:
            if daemon.poll() is None:
                daemon.terminate()
            try:
                daemon.wait(timeout=5)
            except sp.TimeoutExpired:
                daemon.kill()
                daemon.wait(timeout=5)


def verify_private_keyring():
    require(SYSTEM == "linux", "run on Linux")
    optional_prefix = os.environ.get("BH_KEYRING_TOOLS")
    search = os.environ["PATH"]
    if optional_prefix:
        prefix = Path(optional_prefix).resolve(strict=True)
        search = str(prefix / "usr/bin") + os.pathsep + search
    for tool in ["dbus-run-session", "gdbus", "secret-tool", "gnome-keyring-daemon"]:
        require(shutil.which(tool, path=search), f"{tool} required")
    with tempfile.TemporaryDirectory(prefix="bh-keys-", dir="/tmp") as work:
        root = Path(work)
        env = isolated(root)
        del env[VAULT]
        env.update(BH_PRIVATE_BUS=str(root), XDG_RUNTIME_DIR=work, RUST_BIN_DIR=str(RUST),
                   XDG_DATA_DIRS="/usr/share", GSETTINGS_BACKEND="memory", HOME=str(root / "home"))
        for key in ["LD_LIBRARY_PATH", "GSETTINGS_SCHEMA_DIR"]:
            if key in os.environ:
                env[key] = os.environ[key]
        env["PATH"] = search
        if optional_prefix:
            dirs = [str(p) for p in (prefix / "usr/lib").glob("*-linux-gnu") if p.is_dir()]
            env["LD_LIBRARY_PATH"] = os.pathsep.join(dirs + ([env["LD_LIBRARY_PATH"]] if env.get("LD_LIBRARY_PATH") else []))
            env["GSETTINGS_SCHEMA_DIR"] = str(prefix / "usr/share/glib-2.0/schemas")
        cmd = ["dbus-run-session", "--", sys.executable, str(Path(__file__).resolve()), "--child"]
        with running(cmd, root, env) as child:
            stdout, stderr = child.communicate(timeout=60)
            require(child.returncode == 0, f"secret service test failed: {stderr[-800:]!r}")
            require(b"Private Secret Service passed both Rust/Blood directions" in stdout, "incomplete keyring exercise")
            print(stdout.decode().strip())


if __name__ == "__main__":
    if len(sys.argv) > 1:
        require(sys.argv[1:] == ["--child"] and os.environ.get("BH_PRIVATE_BUS"), "missing private bus")
        inside(Path(os.environ["BH_PRIVATE_BUS"]))
    else:
        verify_private_keyring()
