"""Build unmodified Rust tests out of tree and run them with disposable state."""

import json
import os
import platform
import re
import shutil
import subprocess as sp
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
CRATE = REPO / "native/computer-use-helper"
SMOKE = {"Linux": "x11_xvfb", "Windows": "win32_window", "Darwin": "macos_smoke"}


def hosted():
    return (
        os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    )


def freeze(root, executable):
    # Cargo test --test also builds the package binary. On Linux its dev
    # features can replace target/release/<name> while the suite runs.
    # Keep one executable for all observations, including the hosted window.
    if not executable.is_file() or executable.is_symlink():
        raise ValueError("the reference must be a regular file")
    name = "poracode-computer-use.exe" if os.name == "nt" else executable.name
    destination = root / "rust-reference" / name
    destination.parent.mkdir()
    shutil.copy2(executable, destination)
    return destination


def compile_fixture(name, output):
    source = Path(__file__).parent / "windows" / name
    sp.run(
        ["cl.exe", "/nologo", "/W3", "/WX", "/MT", "/std:c17", source, "/Fe" + str(output)],
        cwd=output.parent,
        stdout=sys.stderr,
        check=True,
    )


def windows_job(directory, reference):
    """Contain only the unmodified reference's background children."""
    home = directory / "rust-reference"
    home.mkdir(exist_ok=True)
    image = home / "poracode-computer-use.exe"
    if reference != image:
        shutil.copy2(reference, image)
    runner = home / "scope.exe"
    compile_fixture("reference_job.c", runner)

    # First prove the launcher preserves arguments, all streams and the
    # original exit status when a second process retains the pipe ends.
    trial = directory / "inherited-pipes"
    trial.mkdir()
    compile_fixture("inherited.c", trial / image.name)
    shutil.copy2(runner, trial / runner.name)
    result = sp.run(
        [trial / runner.name, "fixture argument"],
        input=b"q",
        cwd=trial,
        capture_output=True,
        timeout=3,
        check=False,
    )
    if (result.returncode, result.stdout, result.stderr) != (37, b"reply", b"diagnostic"):
        raise AssertionError(f"reference job did not preserve streams and status: {result!r}")
    print("verified reference child cleanup and exact stdio", file=sys.stderr, flush=True)
    return runner, image


def binaries(target, env):
    if target.resolve().is_relative_to(REPO):
        raise ValueError("the reference target must be outside the checkout")
    args = [
        "cargo",
        "test",
        "--locked",
        "--release",
        "-p",
        "poracode-computer-use",
        "--lib",
        "--no-run",
        "--message-format",
        "json-render-diagnostics",
    ]
    suite = SMOKE[platform.system()]
    names = {"poracode_computer_use"}
    if hosted():
        args.extend(["--test", suite])
        names.add(suite)
    build_env = dict(env, CARGO_TARGET_DIR=str(target), CARGO_BUILD_BUILD_DIR=str(target))
    log = sp.check_output(args, cwd=CRATE, env=build_env, text=True)
    programs = {}
    for packet in map(json.loads, log.splitlines()):
        if packet["reason"] != "compiler-artifact" or not packet.get("executable"):
            continue
        if packet["profile"]["test"] and packet["target"]["name"] in names:
            path = Path(packet["executable"]).resolve(strict=True)
            if not path.is_relative_to(target.resolve()):
                raise ValueError("unexpected test binary location")
            programs[packet["target"]["name"]] = path
    if programs.keys() != names:
        raise ValueError("Cargo did not build all requested Rust test binaries")
    return programs["poracode_computer_use"], programs.get(suite)


def run(program, env, cwd, *, smoke=False):
    if smoke and not hosted():
        raise ValueError("desktop tests require a disposable hosted runner")
    if smoke and platform.system() == "Linux" and not (env.get("CU_XVFB_ISOLATED") and env.get("DISPLAY")):
        raise ValueError("the X11 test would have no private display")
    # Include the single opt-in synthetic screenshot benchmark. No live
    # captures are made by the library tests.
    result = sp.run(
        [program, "--test-threads=1", "--include-ignored"],
        cwd=cwd,
        env=env,
        stdout=sp.PIPE,
        stderr=sp.STDOUT,
        check=False,
        text=True,
    )
    if result.returncode:
        raise RuntimeError(f"Rust reference failed\n{result.stdout[-1800:]}")
    names = sorted(re.findall(r"^test ([\w:]+) \.\.\. ok$", result.stdout, re.MULTILINE))
    if not names or f"{len(names)} passed; 0 failed; 0 ignored" not in result.stdout:
        raise ValueError("incomplete reference test run")
    print(f"Rust {program.name.split('-')[0]} passed {len(names)} tests", flush=True)
    return names
