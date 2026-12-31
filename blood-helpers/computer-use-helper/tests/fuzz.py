"""Run the tape fuzz corpus for computer-use-helper."""

import os
import subprocess as sp
import sys
import tempfile
from pathlib import Path

from fixtures import workspace


def run(cases=250):
    with tempfile.TemporaryDirectory(prefix="cu-fuzz-") as raw:
        root = Path(raw)
        work = root / "workspace"
        helper = workspace(work)
        path = helper / "fuzz_tests.blood"
        env = dict(os.environ, BLOOD_DB=str(root / "db"))
        env.setdefault("BLOOD_CACHE_DIR", str(root / "cache"))
        env.setdefault("BLOOD_PKG_CACHE", str(root / "pkg-cache"))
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
