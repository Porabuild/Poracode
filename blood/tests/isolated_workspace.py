"""Disposable native checks that need fixtures outside the normal package set."""

from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory


SOURCE = Path(__file__).resolve().parents[1]


@contextmanager
def isolated_workspace(name):
    scratch = SOURCE.parent / "tmp" / "blood"
    scratch.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=name + "-", dir=scratch) as area, \
            TemporaryDirectory(prefix="blood-" + name + "-db-") as db:
        work = Path(area) / "blood"
        work.mkdir()
        for directory in ("contracts", "libs", "packages", "tests/live"):
            origin = SOURCE / directory
            if any(path.is_symlink() for path in [origin, *origin.rglob("*")]):
                raise RuntimeError(f"symlink in {directory}")
            shutil.copytree(origin, work / directory)
        for file in ("workspace.blood", "package.lock"):
            shutil.copyfile(SOURCE / file, work / file)
        fixtures = Path("protocol/remote/v3/fixtures")
        shutil.copytree(SOURCE.parent / fixtures, work.parent / fixtures)
        env = dict(os.environ, PORACODE_BASE_DIR=str(Path(area) / "profile"),
                   PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1",
                   BLOOD_DB=db, BLOOD_NO_VERDICT_CACHE="1")
        if os.name != "nt":
            env["BLOOD_CC"] = str(SOURCE / "scripts/blood-cc")
        yield work, env


def run_guarded(work, env, targets):
    for args in (["load", "."], ["test", "--guard", *targets]):
        subprocess.run(["blood", *args], cwd=work, env=env, check=True)
