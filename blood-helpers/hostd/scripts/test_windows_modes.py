"""Drive the Windows helper protocols against disposable staging data."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def run(binary: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="poracode-windows-modes-") as temp:
        base = Path(temp)
        env = {
            key: value
            for key, value in os.environ.items()
            if key.upper() in {"SYSTEMROOT", "WINDIR", "LANG", "TEMP", "TMP", "PATH"}
        }
        env.update(HOME=temp, USERPROFILE=temp, PORACODE_BASE_DIR=temp, DO_NOT_TRACK="1")
        registry = json.loads(subprocess.check_output(
            [binary, "--windows-registry-path-stdio"], env=env, timeout=10,
        ))
        assert registry.keys() == {"machinePath", "userPath"}
        assert all(value is None or (sys.platform == "win32" and isinstance(value, str))
                   for value in registry.values())

        root = base / "staging"
        root.mkdir()
        other = root / "unrelated" / "keep"
        other.parent.mkdir()
        other.write_bytes(b"untouched")
        payloads = {"poracode-wslfs": b"two", "poracode-hook": b"one" * 25000}
        for name, blob in payloads.items():
            (base / name).write_bytes(blob)
        key = hashlib.sha256(b"".join(
            name.encode() + b"\0" + payloads[name] + b"\0" for name in sorted(payloads)
        )).hexdigest()

        def call(*commands, prefix=b""):
            data = prefix + b"\n".join(
                json.dumps(dict(command, id=i)).encode() for i, command in enumerate(commands)
            )
            output = subprocess.check_output(
                [binary, "--wsl-staging-v1"], input=data, env=env, timeout=15,
            )
            replies = [json.loads(line) for line in output.splitlines()]
            if prefix:
                assert replies.pop(0)["ok"] is False
            assert [row["id"] for row in replies] == list(range(len(commands)))
            return replies

        stage = {"op": "stage", "stagingRoot": str(root), "artifacts": [
            {"name": name, "sourcePath": str(base / name)} for name in payloads
        ]}
        ok, first, second = call({"op": "ping"}, stage, stage, prefix=b"X" * 1048577 + b"\n")
        assert ok == {"id": 0, "ok": True}
        assert first["ok"] and not first["reused"] and second["reused"]
        assert first["contentKey"] == second["contentKey"] == key
        for name, blob in payloads.items():
            staged = root / key / name
            assert Path(first["stagedPaths"][name]) == staged and staged.read_bytes() == blob
            assert os.name == "nt" or os.access(staged, os.X_OK)
        target = root / key / "poracode-hook"
        target.write_bytes(b"damaged")
        assert not call(stage)[0]["reused"]
        assert target.read_bytes() == payloads[target.name]
        unc, loc, spec, access, bad, prune = call(
            {"op": "uncPath", "distro": "Ubuntu 24.04", "linuxPath": "/home/me"},
            {"op": "projectLocation", "distro": "Debian", "windowsPath": r"C:\Work\Proj"},
            {"op": "wslCommandSpec", "distro": "Demo", "stagedPath": "/helpers",
             "tool": "wslfs", "args": ["a b"]},
            {"op": "hostAccess", "distro": "Demo", "port": 1234,
             "resolvConfText": "nameserver 172.20.144.1\n"},
            {"op": "uncPath", "distro": "../bad", "linuxPath": "/home/me"},
            {"op": "prune", "stagingRoot": str(root), "keepCount": 0},
        )
        assert unc["uncPath"] == r"\\wsl.localhost\Ubuntu 24.04\home\me"
        assert loc["linuxPath"] == "/mnt/c/Work/Proj"
        assert spec["args"] == ["-d", "Demo", "--exec", "/helpers/poracode-wslfs", "a b"]
        assert access["candidates"][0]["url"] == "http://172.20.144.1:1234"
        assert not bad["ok"] and prune["removed"] == [key] and not target.exists()
        assert other.read_bytes() == b"untouched"


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve())
    print("Registry, WSL staging, content reuse, repair and bounded pruning passed")
