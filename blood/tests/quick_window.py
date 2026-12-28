"""Run one guarded window test on a machine with a graphical session.

Only the test process registers a temporary chord. Events are addressed to
that process's own Window handles. No global keyboard simulation is needed.
"""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
from urllib.parse import urlsplit
from tempfile import TemporaryDirectory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", action="store_true", help="read the mock host link from stdin")
    options = parser.parse_args()
    source = Path(__file__).resolve().parents[1]
    fixtures = Path("protocol/remote/v3/fixtures")
    scratch = source.parent / "tmp" / "blood"
    scratch.mkdir(parents=True, exist_ok=True)
    # This one test needs a real window. Keep it outside the normal guarded
    # package set, including on headless builders. Never edit the user's copy.
    with TemporaryDirectory(prefix="window-", dir=scratch) as area, \
            TemporaryDirectory(prefix="blood-window-db-") as db:
        work = Path(area) / "blood"
        work.mkdir()
        for directory in ("contracts", "libs", "packages", "tests/live"):
            origin = source / directory
            if any(path.is_symlink() for path in [origin, *origin.rglob("*")]):
                raise RuntimeError(f"symlink in {directory}")
            shutil.copytree(origin, work / directory)
        for file in ("workspace.blood", "package.lock"):
            shutil.copyfile(source / file, work / file)
        shutil.copytree(source.parent / fixtures, work.parent / fixtures)
        test = "packages/shell_desktop/quick_native_tests.blood"
        shutil.copyfile(source / "tests/quick_window_native.blood", work / test)
        env = dict(os.environ, PORACODE_BASE_DIR=str(Path(area) / "profile"),
                   PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1",
                   BLOOD_DB=db, BLOOD_NO_VERDICT_CACHE="1")
        targets = [test]
        if options.owner:
            data = sys.stdin.buffer.read(16385)
            url = urlsplit(data.decode("utf8"))
            if (env.get("PORACODE_MOCK_AGENTS") != "1" or len(data) > 16384
                    or url.hostname != "127.0.0.1" or url.scheme != "http"):
                raise RuntimeError("expected an isolated mock host on loopback")
            secret = work.parent / "pairing-url"
            with secret.open("xb") as file:
                file.write(data)
            secret.chmod(0o600)
            extra = "packages/shell_desktop/quick_owner_tests.blood"
            shutil.copyfile(source / "tests/quick_window_owner.blood", work / extra)
            targets.append(extra)
        for args in (["load", "."], ["test", "--guard", *targets]):
            subprocess.run(["blood", *args], cwd=work, env=env, check=True)


if __name__ == "__main__":
    main()
