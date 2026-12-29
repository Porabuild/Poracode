"""Build the side-by-side computer-use image without changing Rust selection.

Run under scripts/heavy-run-gate.mjs locally. All compiler state is unique to
this invocation. Tests use the same release image that is staged.
"""

import argparse
import json
import os
import platform
import runpy
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent / "tests"))
import rust_suite
from fixtures import SUFFIX, compare, workspace
from fixtures import build as build_fixtures
from lab import digest
from parity import check_receipt, sources
from verify_computer_use import Comparison, driver_digests, isolated, report, run

from build import compiler_env

HERE = Path(__file__).resolve().parent
HELPERS = HERE.parent
REPO = HELPERS.parent
RUST = REPO / "native/computer-use-helper"
SYSTEM = platform.system()
EXE = "poracode-computer-use" + (".exe" if os.name == "nt" else "")


def setup(directory, installed):
    if SYSTEM == "Windows":
        build_script = runpy.run_path(str(REPO / "scripts/build-blood-helpers.py"))
        build_script["prefer_msvc_linker"]()
    if installed:
        name = "blood.exe" if os.name == "nt" else "blood"
        found = [p for p in (REPO / "tmp/blood-toolchain").rglob(name) if p.is_file()]
        if len(found) != 1:
            raise RuntimeError("expected the single toolchain verified by build-blood-helpers.py")
        os.environ["BLOOD"] = str(found[0])
    compiler = os.environ.get("BLOOD") or shutil.which("blood")
    if not compiler:
        raise RuntimeError("install Blood 0.0.25")
    os.environ["PATH"] = str(Path(compiler).parent) + os.pathsep + os.environ["PATH"]
    env = compiler_env(directory)
    version = sp.check_output([compiler, "--version"], env=env, cwd=HELPERS, text=True)
    if version.split()[:2] != ["blood", "0.0.25"]:
        raise RuntimeError("expected Blood 0.0.25")
    if SYSTEM == "Darwin":
        # UPSTREAM(blood/macos-deployment-floor): use the compiler's minimum.
        env["MACOSX_DEPLOYMENT_TARGET"] = "15.0"
    if SYSTEM == "Linux":
        # UPSTREAM(blood/packed-relocations-linker): same GNU linker as execd.
        driver = directory / "clang-lld"
        driver.write_text('#!/bin/sh\nexec clang -fuse-ld=lld "$@"\n')
        driver.chmod(0o700)
        env["BLOOD_CC"] = str(driver)
    env.update(PYTHONDONTWRITEBYTECODE="1", RUST_TEST_THREADS="2")
    return env


def blood(env, cwd, *args):
    command = [env.get("BLOOD", "blood"), *args]
    p = sp.run(command, env=env, cwd=cwd, stdout=sp.PIPE, stderr=sp.STDOUT, text=True, check=False)
    if p.returncode or ("lint" in args and "lint[" in p.stdout):
        raise RuntimeError(f"Blood {args[0]} failed\n{p.stdout[-5000:]}")
    print(
        "\n".join(line for line in p.stdout.splitlines() if not line.startswith("skipped "))[-1000:], flush=True
    )


def rust_reference(root, env, triple=None):
    target = root / "rust"
    argv = ["cargo", "build", "--locked", "--release", "-p", "poracode-computer-use"]
    if triple:
        argv.extend(["--target", triple])
    sp.run(
        argv,
        cwd=RUST,
        env=dict(env, CARGO_TARGET_DIR=str(target), CARGO_BUILD_BUILD_DIR=str(target)),
        check=True,
    )
    return (target / triple if triple else target) / "release" / EXE


def universal(work, env, arm, output, reference, home, intel_rust):
    intel = work.parent / "intel"
    blood(env, work, "build", "computer_use.main", "--target", "x86_64-apple-darwin", "--release", "-o", intel)
    sp.run(["lipo", "-create", arm, intel, "-output", output], check=True)
    slices = sp.check_output(["lipo", "-archs", output], text=True).split()
    if sorted(slices) != ["arm64", "x86_64"]:
        raise ValueError(f"unexpected Mach-O architectures: {slices}")
    proof = {"image": digest(output)}
    for arch, source in [("arm64", arm), ("x86_64", intel)]:
        extracted = work.parent / ("slice-" + arch)
        sp.run(["lipo", output, "-thin", arch, "-output", extracted], check=True)
        if extracted.read_bytes() != source.read_bytes():
            raise ValueError(f"unexpected Mach-O slice content: {arch}")
        actual = sp.check_output(
            ["/usr/bin/arch", "-" + arch, output, "--hello"], env=isolated(home), timeout=10
        )
        expected = sp.check_output([source, "--hello"], env=isolated(home), timeout=10)
        if actual != expected or json.loads(actual)["arch"] != ("x64" if arch == "x86_64" else "arm64"):
            raise ValueError(f"{arch} universal slice handshake differs")
        if reference:
            rust = (
                reference
                if arch == "arm64"
                else intel_rust or rust_reference(work.parent, env, "x86_64-apple-darwin")
            )
            if actual != sp.check_output([rust, "--hello"], env=isolated(home), timeout=10):
                raise ValueError(f"{arch} handshake differs from Rust")
            proof[arch] = {"blood": digest(extracted), "rust": digest(rust)}
        print(f"{arch} slice verified", flush=True)
    return proof


def qualify(candidate, rust, libraries, env, work, root, benchmarks):
    run_pair = Comparison(rust, candidate)
    run(run_pair, job_root=root)
    original = sp.check_output(
        [sys.executable, HERE / "tests/original.py", *run_pair.programs, libraries],
        cwd=work,
        env=env,
        text=True,
    )
    for name in json.loads(original):
        if name in ("replays_protocol_v1_fixture", "hello_flag_emits_bare_handshake"):
            run_pair.record("original." + name)
    print(f"{sum(run_pair.cases.values())} paired CLI and protocol comparisons", flush=True)
    for script in ("mock_host", "fuzz"):
        # The private workspace includes the exact native adapter archive
        # already built for this release. The mock replaces its entire link.
        args = [sys.executable, work / "computer-use-helper/tests" / (script + ".py")]
        if script == "mock_host":
            args.append(root)
        sp.run(args, cwd=work, env=env, check=True)
    sp.run(
        [sys.executable, HERE / "tests/retirement.py", root / ("mock" + (".exe" if os.name == "nt" else ""))],
        cwd=work,
        env=env,
        check=True,
    )
    hosted = False
    # A fixture includes no stdio desktop entry point. Keep drivers out of
    # the staging path even when validating the platform-native encoders.
    fixture_dir = root / "drivers"
    sdk = None if SYSTEM == "Darwin" else work / "computer-use-helper/vendor/lib"
    # Never point Cargo's test or fixture builds at a caller's release directory.
    target = root / "rust"
    build_fixtures(target / "release", fixture_dir, env, sdk)
    mock = "mock" + SUFFIX
    shutil.copy2(root / mock, fixture_dir / mock)
    drivers = driver_digests(fixture_dir)
    metrics = compare(fixture_dir)
    for item in metrics:
        run_pair.record("fixture." + item.get("task", item.get("format", "unknown")))
    if SYSTEM == "Darwin":
        from mock_compare import compare as compare_mock

        sp.run([sys.executable, HERE / "tests/adapters.py"], env=env, cwd=work, check=True)
        for action, count in compare_mock(fixture_dir).items():
            run_pair.record("mock." + action, count)
    if drivers != driver_digests(fixture_dir):
        raise ValueError("fixture changed during qualification")
    library, smoke = rust_suite.binaries(target, env)
    home = root / "home"
    suite = rust_suite.run(library, isolated(home), home)
    integration = []
    if smoke and SYSTEM == "Darwin":
        integration = rust_suite.run(smoke, isolated(home), home, smoke=True)
        hosted = True
    elif smoke:
        from platform_smoke import compare as compare_hosted

        integration = compare_hosted(run_pair.programs, smoke)
        hosted = True
    result = report(run_pair, metrics, hosted, drivers)
    result["referenceTests"] = {"library": suite, "protocol": json.loads(original), "platform": integration}
    if benchmarks:
        from parity import check_benchmarks

        bench = root / "measured.json"
        sp.run(
            [
                sys.executable,
                HERE / "tests/bench.py",
                "--rust",
                rust,
                "--blood",
                candidate,
                "--fixtures",
                fixture_dir,
                "--output",
                bench,
            ],
            cwd=work,
            env=env,
            check=True,
        )
        check_benchmarks(result, json.loads(bench.read_text()))
        benchmarks.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(bench, benchmarks)
    return result


def publish(image, directory):
    if directory.is_symlink():
        raise ValueError("refusing linked output directory")
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        staged = Path(tmp) / EXE
        shutil.copy2(image, staged)
        staged.replace(directory / EXE)


def build(options):
    with tempfile.TemporaryDirectory(prefix="cu-build-") as directory:
        root = Path(directory).resolve()
        if root.is_relative_to(REPO):
            raise ValueError("use a scratch directory outside the checkout")
        home = root / "home"
        home.mkdir()
        env = setup(root, options.installed)
        env["PORACODE_BASE_DIR"] = str(home)
        fingerprint = sources("blood"), sources("rust")
        work = root / "workspace"
        helper = workspace(work)
        sp.run([sys.executable, helper / "native.py"], cwd=work, env=env, check=True)
        if options.verify:
            blood(env, work, "check", "computer-use-helper")
            blood(env, work, "lint", "computer-use-helper")
            blood(env, work, "test", "--guard", "computer-use-helper")
            blood(env, work, "test", "--guard", "--seeds", "150", "computer-use-helper")
        candidate = root / EXE
        blood(env, work, "build", "computer_use.main", "--release", "-o", candidate)
        if SYSTEM == "Windows":
            from windows_release import finish

            finish(env, "computer-use", candidate)
        if SYSTEM == "Linux":
            from linux_release import linkage

            assert linkage(candidate) == {
                "arch": "arm64" if platform.machine() == "aarch64" else "x64",
                "static": False,
            }
        rust = None
        if options.verify:
            release = options.rust.absolute() if options.rust else rust_reference(root, env)
            rust = rust_suite.freeze(root, release)
            result = qualify(candidate, rust, release.parent, env, work, root, options.benchmarks)
        out = options.output.absolute()
        if out.is_symlink():
            raise ValueError("refusing linked staging directory")
        if SYSTEM == "Darwin":
            merged = root / "universal"
            proof = universal(work, env, candidate, merged, rust, home, options.intel_rust)
            if options.verify:
                result["universal"] = proof
        if fingerprint != (sources("blood"), sources("rust")):
            raise RuntimeError("inputs changed during staging")
        if options.verify:
            if options.receipt:
                check_receipt(result, SYSTEM.lower())
                options.receipt.parent.mkdir(parents=True, exist_ok=True)
                options.receipt.write_text(json.dumps(result, indent=2) + "\n")
            print(f"Qualified {result['total']} paired cases on {SYSTEM} {platform.machine()}", flush=True)
        if SYSTEM == "Darwin":
            publish(merged, out / "darwin-universal")
        publish(candidate, out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=HELPERS / "bin")
    parser.add_argument("--rust", type=Path, help="independent release reference for this architecture")
    parser.add_argument("--intel-rust", type=Path, help="prebuilt x86_64-apple-darwin reference")
    parser.add_argument("--installed", action="store_true", help="use the CI checksum-verified compiler")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--receipt", type=Path, help="write source-bound release qualification evidence")
    parser.add_argument(
        "--benchmarks", type=Path, help="record paired macOS measurements with the verified images"
    )
    if not __debug__:
        parser.error("assertions are required")
    options = parser.parse_args()
    if (options.receipt or options.benchmarks) and not options.verify:
        parser.error("evidence requires --verify")
    if options.benchmarks and SYSTEM != "Darwin":
        parser.error("benchmarks require macOS wait4 and strip")
    build(options)
