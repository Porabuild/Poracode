"""Run the original protocol tests with each executable selected at compile time."""

import json
import os
import re
import subprocess as sp
import sys
import tempfile
import tomllib
from pathlib import Path

HELPERS = Path(__file__).resolve().parents[2]
NATIVE = HELPERS.parent / "native"
CRATE = NATIVE / "computer-use-helper"
SOURCE = CRATE / "tests/protocol_roundtrip.rs"
sys.path.insert(0, str(HELPERS / "scripts"))


def run(rust, blood, libraries=None):
    # The shared adapter also accounts for Cargo's split build directory.
    os.environ["RUST_BIN_DIR"] = str(libraries or rust.parent)
    from rust_contracts import link_dir, locate, target_flags
    from verify_computer_use import Comparison, isolated

    version = tomllib.loads((CRATE / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
    pair = Comparison(rust, blood)
    with tempfile.TemporaryDirectory(prefix="cu-original-") as raw:
        root = Path(raw)
        deps = link_dir(root)
        passed = []
        for label, image in (("rust", pair.rust), ("blood", pair.blood)):
            program = root / (label + (".exe" if os.name == "nt" else ""))
            flags = [
                "rustc",
                "--edition",
                "2024",
                "-Clto=thin",
                "-Copt-level=1",
                "--test",
                SOURCE,
                "-L",
                f"dependency={deps}",
                "-o",
                program,
                *target_flags(),
            ]
            for dependency in ("serde_json", "poracode_computer_use"):
                flags.extend(["--extern", f"{dependency}={locate(deps, dependency)}"])
            env = dict(os.environ, CARGO_PKG_VERSION=version, CARGO_MANIFEST_DIR=str(CRATE))
            env["CARGO_BIN_EXE_poracode-computer-use"] = str(image)
            sp.run(flags, cwd=CRATE, env=env, check=True)
            home = root / ("data-" + label)
            home.mkdir()
            result = sp.run(
                [program, "--test-threads=2"],
                env=isolated(home),
                cwd=home,
                timeout=45,
                capture_output=True,
                check=True,
                text=True,
            )
            tests = sorted(re.findall(r"^test (\w+) \.\.\. ok$", result.stdout, re.MULTILINE))
            if len(tests) != SOURCE.read_text().count("#[test]"):
                raise AssertionError(f"unrecognized original test report on {label}: {result.stdout[:400]}")
            passed.append(tests)
        if passed[0] != passed[1]:
            raise AssertionError("different original test selections")
        return passed[0]


if __name__ == "__main__":
    print(json.dumps(run(*(Path(p).absolute() for p in sys.argv[1:]))))
