"""Run the tape corpus outside the ordinary guarded suite."""

import os
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path

from fixtures import TESTS, workspace


def run(cases=250):
    # UPSTREAM(blood/tape-needs-vm): tape tests run separately under the VM.
    with tempfile.TemporaryDirectory(prefix="cu-fuzz-") as raw:
        root = Path(raw)
        work = root / "workspace"
        helper = workspace(work)
        path = helper / "fuzz_tests.blood"
        shutil.copyfile(TESTS / "fuzz.blood.in", path)
        env = dict(os.environ, BLOOD_DB=str(root / "db"))
        if sys.platform in ("win32", "linux"):
            archive = "cu_desktop.lib" if sys.platform == "win32" else "libcu_desktop.a"
            if not (helper / "vendor/lib" / archive).is_file():
                sp.run([sys.executable, helper / "native.py"], cwd=work, env=env, check=True)
        target = path.relative_to(work).as_posix()
        lint = sp.run(["blood", "lint", target], env=env, cwd=work, capture_output=True, text=True, check=False)
        if lint.returncode or "lint[" in lint.stdout + lint.stderr:
            raise ValueError(lint.stdout + lint.stderr)
        sp.run(["blood", "test", "--fuzz", str(cases), target], cwd=work, env=env, check=True)


if __name__ == "__main__":
    run()
