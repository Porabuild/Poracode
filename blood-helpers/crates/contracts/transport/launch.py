"""Launch fixtures for descriptor isolation and admitted executable lookup."""

from __future__ import annotations

import base64
import os
import runpy
import sys
import tempfile
from pathlib import Path

exchange = runpy.run_path(str(Path(__file__).with_name("channel.py")))["exchange"]


def stdout(peer):
    rows = peer.through_exit()
    peer.finish()
    assert rows[-1] == {"kind": "exit", "code": 0, "signal": None}
    assert all(r["kind"] == "terminalOutput" and r["stream"] == "stdout" for r in rows[:-1])
    return b"".join(base64.b64decode(r["data"], validate=True) for r in rows[:-1])


def lookup(cmd, root):
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        cwd = Path(tmp)
        for directory in ("host", "bin", "denied", "."):
            folder = cwd / directory
            folder.mkdir(exist_ok=True)
            helper = folder / "test-lookup"
            helper.write_text(f"#!/bin/sh\nprintf '%s' '{directory}'\n", encoding="utf-8")
            helper.chmod(0o600 if directory == "denied" else 0o700)

        for path, want in ((str(cwd / "bin"), b"bin"), ("denied:bin", b"bin"), (":bin", b".")):
            with exchange(cmd, cwd, path=cwd / "host") as peer:
                peer.start("lookup", command="test-lookup", args=[], env={"PATH": path})
                result = stdout(peer)
                assert result == want, (result, want)
                yield result


def refusals(cmd, root):
    """A program or working directory that cannot be used never starts."""
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        cwd = Path(tmp)
        for directory in ("plain", "closed"):
            (cwd / directory).mkdir()
            (cwd / directory / "test-refused").write_text("#!/bin/sh\n", encoding="utf-8")
        (cwd / "closed").chmod(0)
        try:
            cases = [(str(cwd / path), cwd) for path in ("missing", "plain", "closed")]
            # Relative entries belong to the provider's directory, not the owner's.
            cases += [("../closed", cwd / "plain"), (os.defpath, cwd / "plain/test-refused")]
            # The directory refuses the launch even when no PATH entry is searchable.
            cases += [(str(cwd / "closed"), cwd / "closed")]
            if sys.platform == "darwin":
                (cwd / "loop").symlink_to("loop")
                cases += [("loop:missing", cwd)]
            for path, folder in cases:
                with exchange(cmd, cwd) as peer:
                    peer.request("refused", command="test-refused", args=[], cwd=str(folder), env={"PATH": path})
                    reply = peer.recv()
                    assert reply["kind"] == "error", reply
                    yield reply, peer.child.wait(timeout=10)
        finally:
            (cwd / "closed").chmod(0o700)


def script(cmd, root, *, forms=("named", "direct", "dashed")):
    """A wrapper without an interpreter line still runs, with arguments intact.

    Rust launches a direct path with posix_spawnp, which glibc no longer
    retries through sh. A name found through PATH runs on both systems. Only
    Blood keeps a name that starts with a dash from becoming a shell option.
    """
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        cwd = Path(tmp)
        for name in ("plain wrapper", "-wrapper"):
            (cwd / name).write_text("printf '%s|' \"$@\"\n", encoding="utf-8")
            (cwd / name).chmod(0o700)
        launches = {
            "named": ("plain wrapper", tmp),
            "direct": (str(cwd / "plain wrapper"), tmp),
            "dashed": ("-wrapper", ""),
        }
        for form in forms:
            command, path = launches[form]
            with exchange(cmd, cwd) as peer:
                peer.start("script", command=command, args=["a b", "$HOME;", ""], env={"PATH": path})
                assert stdout(peer) == b"a b|$HOME;||"


def isolated(cmd, root):
    if os.name != "posix":
        return
    with tempfile.TemporaryFile(dir=root) as marker:
        info = os.fstat(marker.fileno())
        code = """
import os, sys
try:
    st = os.fstat(int(sys.argv[1]))
    inherited = (st.st_dev, st.st_ino) == tuple(map(int, sys.argv[2:]))
except OSError:
    inherited = False
sys.stdout.write("inherited" if inherited else "closed")
"""
        args = ["-I", "-S", "-c", code, str(marker.fileno()), str(info.st_dev), str(info.st_ino)]
        with exchange(cmd, root, pass_fds=(marker.fileno(),)) as peer:
            peer.start("descriptor", command=sys.executable, args=args)
            assert stdout(peer) == b"closed"
