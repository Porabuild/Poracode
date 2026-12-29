"""Build a test-only Rust driver without writing into the native workspace."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess as sp
import sys
import tomllib
from collections import Counter
from pathlib import Path

CRATES = Path(__file__).resolve().parents[1]
NATIVE = CRATES.parents[1] / "native"
RUNTIME = (
    "custody",
    "forge-http",
    "framing",
    "hello",
    "hook-contract",
    "json-fields",
    "paths",
    "supervisor",
    "terminal",
    "watch",
)
RUSTC = tomllib.loads((NATIVE / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
EXE = ".exe" if os.name == "nt" else ""


def cargo(directory, env, *args):
    sp.run(["cargo", "+" + RUSTC, *args], cwd=directory, env=env, check=True)


def cargo_cases(directory, env, *args):
    child = sp.run(
        ["cargo", "+" + RUSTC, "test", "--color", "never", *args],
        text=True,
        encoding="utf-8",
        errors="replace",
        cwd=directory,
        env=env,
        stdout=sp.PIPE,
        check=False,
    )
    if child.returncode:
        raise RuntimeError(f"Rust tests failed:\n{child.stdout[-4000:]}")
    return Counter(
        test.split("::")[-1] for test in re.findall(r"^test (\S+) \.\.\. ok$", child.stdout, re.MULTILINE)
    )


def staged_manifest(slot):
    """Keep package defaults, lints and the release profile for this one crate."""
    project = tomllib.loads((NATIVE / "Cargo.toml").read_text(encoding="utf-8"))
    member = tomllib.loads((NATIVE / slot / "Cargo.toml").read_text(encoding="utf-8"))
    workspace = project["workspace"]
    inherited = {
        name: workspace["dependencies"][name]
        for name, spec in member["dependencies"].items()
        if isinstance(spec, dict) and spec.get("workspace")
    }
    tables = {
        "workspace": {"resolver": workspace["resolver"], "members": [slot]},
        "workspace.package": workspace["package"],
        "workspace.dependencies": inherited,
        **{f"workspace.lints.{key}": values for key, values in workspace["lints"].items()},
        "profile.release": {k: v for k, v in project["profile"]["release"].items() if k != "package"},
    }
    lines = []
    for section, fields in tables.items():
        lines.append(f"[{section}]")
        for name, value in fields.items():
            lines.append(f"{name} = {json.dumps(value)}")
    return "\n".join(lines) + "\n"


def staged_contract(env, resources):
    """Keep the original test's manifest-relative resources lookup intact."""
    root = Path(env["CARGO_TARGET_DIR"]).parent / "staged-reference"
    package = root / "reference"
    slot = "crates/poracode-hello"
    shutil.copytree(NATIVE / slot, package / slot)
    shutil.copytree(resources / "blood-helpers", root / "resources/blood-helpers")
    (package / "Cargo.toml").write_text(staged_manifest(slot), encoding="utf-8")
    shutil.copyfile(NATIVE / "Cargo.lock", package / "Cargo.lock")
    passed = cargo_cases(
        package,
        env,
        "--offline",
        "--release",
        "-p",
        "poracode-hello",
        "backend::tests::staged_bundle_matches_host_contract",
        "--",
        "--ignored",
        "--exact",
    )
    check_lock(package, set())
    return passed


def baseline(env, *, tests=True):
    """Require each active name, including repeats across Rust modules."""
    passed = Counter()
    if tests:
        packages = [arg for name in (*RUNTIME, "winres") for arg in ("-p", "poracode-" + name)]
        passed = cargo_cases(NATIVE, env, "--locked", "--release", *packages)
        if bundle := env.get("PORACODE_TEST_RESOURCES"):
            passed.update(staged_contract(env, Path(bundle)))
    cargo(
        NATIVE,
        env,
        "build",
        "--locked",
        "--release",
        "-p",
        "poracode-supervisor",
        "--bin",
        "fake_acp_agent",
        "-p",
        "poracode-forge-http",
        "--bin",
        "poracode-forge-http",
    )
    return passed


def platform_reference(env, cases):
    """Run the child integration and the additional OS-specific Rust contracts."""
    child_tests = cargo_cases(NATIVE, env, "--locked", "-p", "poracode-supervisor", "--test", "acp_process")
    if child_tests.total() != 3:
        raise ValueError(f"missing ACP child integration tests: {child_tests}")
    agent = Path(env["CARGO_TARGET_DIR"]) / "debug" / ("fake_acp_agent" + EXE)
    if not agent.is_file():
        raise ValueError(f"Cargo did not build the ACP fixture at {agent}")
    env["PORACODE_TEST_ACP_AGENT"] = str(agent)
    if sys.platform == "darwin":
        return
    names = {key.split("::")[-1] for key in cases if "staged_bundle" not in key}
    crates = ["poracode-watch"]
    if sys.platform == "linux":
        crates.append("poracode-terminal")
    else:
        crates.extend(["poracode-paths", "poracode-hello", "poracode-winres"])
        names.update(("windows_reads_the_version_strings", "windows_loads_the_icon"))
    args = [arg for crate in crates for arg in ("-p", crate)]
    passed = cargo_cases(NATIVE, env, "--locked", *args, "--", *sorted(names))
    if not names.issubset(passed):
        raise ValueError(f"missing native Rust tests: {names - set(passed)}")
    print(f"{sys.platform}: {len(names)} OS-specific Rust tests passed", flush=True)


def check_lock(pkg, local):
    def versions(path):
        return {
            (p["name"], p["version"], p.get("source"), p.get("checksum"))
            for p in tomllib.loads(path.read_text(encoding="utf-8"))["package"]
        }

    extra = versions(pkg / "Cargo.lock") - versions(NATIVE / "Cargo.lock") - local
    if extra:
        raise ValueError(f"Rust driver selected unpinned versions: {extra}")


def driver(work: Path, groups: list[str], env, *, bench=False):
    """Use only the original library code, through test adapters outside native/."""
    pkg = work / ("bench-reference" if bench else "reference")
    pkg.mkdir(parents=True, exist_ok=True)
    name = "bench-rust" if bench else "crates-rust"
    source = CRATES / "bench" / "reference.rs" if bench else pkg / "main.rs"
    if not bench:
        # The framed-mode match arms exit directly. Keep one ordinary JSON
        # operation available for a focused transport-only build too.
        groups = groups or ["base"]
        modules = []
        arms = []
        for group in groups:
            if not re.fullmatch("[a-z][a-z0-9_]*", group):
                raise ValueError(f"invalid driver name: {group!r}")
            module = CRATES / "contracts" / group / "reference.rs"
            if not module.is_file():
                raise FileNotFoundError(module)
            modules.append(f"#[path = {json.dumps(module.as_posix())}] mod case_{group};")
            arms.append(f'        "{group}" => case_{group}::run,')
        template = (CRATES / "contracts" / "main.rs.in").read_text(encoding="utf-8")
        source.write_text(
            template.replace("// MODULES", "\n".join(modules)).replace("        // ARMS", "\n".join(arms)),
            encoding="utf-8",
        )
    manifest = f'''[workspace]
[package]
name = "{name}"
version = "0.0.0"
edition = "2024"
publish = false
[[bin]]
name = "{name}"
path = {json.dumps(source.as_posix())}

[profile.release]
opt-level = "s"
lto = "thin"
codegen-units = 16
strip = true

[dependencies]
serde_json = "1"
'''
    if bench:
        required = {"framing", "supervisor", "terminal"}
    else:
        required = {"supervisor", "forge-http"}
        if "base" in groups:
            required.update(("custody", "framing", "json-fields"))
        if "control" in groups:
            required.add("custody")
        if "helpers" in groups:
            required.add("hello")
            manifest += 'url = "2"\n'
        if "terminal" in groups:
            required.add("terminal")
        if "trees" in groups:
            required.update(("paths", "watch"))
            manifest += 'tempfile = "3"\nnotify = "=9.0.0"\n'
    for runtime in sorted(required):
        dep = "poracode-" + runtime
        path = (NATIVE / "crates" / dep).as_posix()
        manifest += f"{dep} = {{ path = {json.dumps(path)} }}\n"
    (pkg / "Cargo.toml").write_text(manifest, encoding="utf-8")
    # Cargo drops unrelated workspace members in this disposable lockfile.
    # Require the resulting set to be a subset of the pinned dependencies.
    lock = NATIVE / "Cargo.lock"
    shutil.copyfile(lock, pkg / "Cargo.lock")
    cargo(pkg, env, "build", "--release", "--offline")

    check_lock(pkg, {(name, "0.0.0", None, None)})
    return Path(env["CARGO_TARGET_DIR"]) / "release" / (name + EXE)
