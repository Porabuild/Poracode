"""Qualify Windows build metadata in a standalone scratch package."""

from __future__ import annotations

import hashlib
import json
import os
import runpy
import shutil
import subprocess as sp
import tomllib
from pathlib import Path

HERE = Path(__file__).resolve().parent
METADATA = runpy.run_path(str(HERE / "metadata.py"))
ROOT = METADATA["ROOT"]
NATIVE = ROOT / "native"
TARGET = "x86_64-pc-windows-msvc"
WINDOWS = {"windows_reads_the_version_strings", "windows_loads_the_icon"}


def _env(env, work, name):
    return dict(env, BLOOD_DB=str(work / (name + "-db")), BLOOD_NO_VERDICT_CACHE="1", W3B_WINRES=str(work))


def _run(args, package, env):
    proc = sp.run(
        args, cwd=package, env=env, capture_output=True, encoding="utf-8", errors="replace", check=False
    )
    if proc.returncode or ("lint" in args and "lint[" in proc.stdout + proc.stderr):
        raise RuntimeError(f"{args}: {(proc.stdout + proc.stderr)[:2000]}")
    return proc.stdout


def _stage(
    work,
    label,
    channel,
    *,
    binary="poracode-test-helper",
    version="1.2.3",
    description="Poracode Test Helper",
    missing_icon=False,
):
    package = work / label
    package.mkdir()
    fields = METADATA["windows_fields"](package, description, channel)
    if missing_icon:
        fields = fields.replace('icon: "icon.ico", ', "")
    (package / "package.blood").write_text(
        f'''Package {{
    name: "{binary}"
    version: "{version}"
    toolchain: "0.0.25"
    entry: "winres.main"
    caps: []
    {fields}
}}
''',
        encoding="utf-8",
    )
    (package / "main.blood").write_text("namespace winres\npub fn main() -> u8 { 0 }\n", encoding="utf-8")
    shutil.copyfile(package / "icon.ico", work / (label + ".ico"))
    return package


def _icons(work):
    shutil.copyfile(ROOT / "build/icon.ico", work / "application.ico")
    shutil.copyfile(ROOT / "build/icon-nightly.ico", work / "application-nightly.ico")
    # Keep one directory entry, but no image payload.
    source = (work / "application.ico").read_bytes()
    truncated = source[:4] + b"\1\0" + source[6:22]
    for name, bad in (("non-icon", b"not an icon"), ("empty", b"\0\0\1\0\0\0"), ("truncated", truncated)):
        where = work / name
        where.mkdir()
        original = where / "input.ico"
        original.write_bytes(bad)
        try:
            METADATA["stage_icon"](where, original)
        except ValueError:
            pass


def _guard(compiler, checker, env, names=()):
    args = [compiler, "--json", "test", "--guard", *("winres." + n for n in names)]
    proc = sp.run(
        args, cwd=checker, env=env, capture_output=True, encoding="utf-8", errors="replace", check=False
    )
    if proc.returncode != int(bool(names)):
        raise RuntimeError(f"{args}: {(proc.stdout + proc.stderr)[:2000]}")
    report = json.loads(proc.stdout)
    if not report["executed"] or report["refused"] or report["cached"]:
        raise ValueError(f"resource guard did not execute: {str(report)[:700]}")
    if not names:
        if not report["ok"] or report["failed"]:
            raise ValueError("unmutated resource guard failed")
        return {entry["name"].removeprefix("winres.") for entry in report["choices"]}
    failed = {
        entry["name"].removeprefix("winres.")
        for entry in report["choices"]
        if entry["observation"]["stop"] == "Failed" and "assert failed" in entry["observation"]["detail"]
    }
    if failed != set(names):
        raise ValueError(f"expected resource assertion failures {names}, got {failed}")
    return failed


def _mutations(work, compiler, checker, env):
    # Mutate the actual build outputs, never a source assertion or expectation.
    stable = (work / "stable.res").read_bytes()
    icon = (work / "stable.ico").read_bytes()
    image = int.from_bytes(icon[18:22], "little")
    targets = [
        ("stable.res", 10, "starts_with_the_empty_entry"),
        ("stable.res", stable.index(icon[image : image + 80]), "icon_group_lists_every_image_of_the_icon"),
        ("stable.res", stable.index(b"\xbd\x04\xef\xfe"), "version_block_carries_the_numbers_and_strings"),
        (
            "short.res",
            (work / "short.res").read_bytes().index("FileDescription".encode("utf-16-le")) - 4,
            "string_values_count_characters_with_their_terminator",
        ),
        ("stable.ico", 1, "icon_matches_the_application_icon"),
        ("legacy.ico", 1, "nightly_icon_matches_application_nightly_icon_and_embeds_nightly_product_name"),
    ]
    caught = set()
    for filename, offset, test in targets:
        file = work / filename
        original = file.read_bytes()
        modified = bytearray(original)
        modified[offset] ^= 1
        try:
            file.write_bytes(modified)
            caught.update(_guard(compiler, checker, env, [test]))
        finally:
            file.write_bytes(original)
    # Model a publisher that allowed a truncated ICO into the package.
    path = work / "truncated/icon.ico"
    try:
        shutil.copyfile(work / "truncated/input.ico", path)
        caught.update(_guard(compiler, checker, env, ["rejects_files_that_are_not_icons"]))
    finally:
        path.unlink(missing_ok=True)
    return caught


def _probe(work, env):
    # UPSTREAM(blood/windows-resource-export): install a link observer for test builds only.
    version = tomllib.loads((NATIVE / "rust-toolchain.toml").read_text(encoding="utf-8"))["toolchain"][
        "channel"
    ]
    rustc = ["rustc", "+" + version]
    clang = shutil.which(env.get("BLOOD_CC") or "clang", path=env["PATH"])
    if not clang:
        raise RuntimeError("Windows resource qualification requires Clang")
    lld = ""
    if os.name != "nt":
        bindir = Path(_run([*rustc, "--print", "target-libdir"], work, env).strip()).parent / "bin"
        lld = str(bindir / "rust-lld")
    driver = work / ("clang.exe" if os.name == "nt" else "clang")
    _run(
        [*rustc, "--edition=2024", HERE / "compiler_probe.rs", "-o", driver],
        work,
        dict(env, W3B_CC=clang, W3B_LLD=lld),
    )
    return driver


def _build_resources(compiler, work, env, package, driver):
    # UPSTREAM(blood/windows-resource-export): use the final PE link input.
    # The standalone IR export embeds the bootstrap compiler's own identity.
    name = "poracode-test-helper"
    target = package / (name + ".exe")
    tools = _env(env, work, package.name)
    tools.update(BLOOD_CC=str(driver), BLOOD_WIN_DIRECT_LLD="0")
    _run([compiler, "build", "winres.main", "--release", "--target", TARGET, "-o", target], package, tools)
    if os.name != "nt":
        target = target.rename(target.with_suffix(".dll"))
    pe = target.read_bytes()
    offset = int.from_bytes(pe[60:64], "little")
    if (
        pe[:2] != b"MZ"
        or offset + 24 > len(pe)
        or pe[offset : offset + 6] != b"PE\0\0\x64\x86"
        or b".rsrc" not in pe
        or bool(pe[offset + 23] & 32) != (os.name != "nt")
    ):
        raise ValueError(f"{target}: missing x64 PE resource image")
    shutil.copyfile(package / "compiled.res", work / (package.name + ".res"))
    if package.name != "short":
        # Run the unedited Rust resource writer on this host with the same
        # target identity. The encoders use different casing for the table key.
        rust = dict(
            env,
            CARGO_CFG_TARGET_OS="windows",
            CARGO_CFG_TARGET_ENV="msvc",
            CARGO_PKG_NAME=name,
            CARGO_PKG_VERSION="1.2.3",
            CARGO_PKG_VERSION_MAJOR="1",
            CARGO_PKG_VERSION_MINOR="2",
            CARGO_PKG_VERSION_PATCH="3",
            OUT_DIR=str(package),
            PORACODE_RELEASE_CHANNEL=package.name,
        )
        _run([driver, "--reference"], package, rust)
        shutil.copyfile(package / (name + ".res"), work / (package.name + "-rust.res"))
    return target


def _image(compiler, work, env, label, version, *, broken=False):
    package = _stage(
        work,
        label,
        {},
        binary="poracode-winres",
        version=version,
        description="Incorrect identity" if broken else "Poracode Resource Test",
        missing_icon=broken,
    )
    target = package / "poracode-winres.exe"
    _run(
        [compiler, "build", "winres.main", "--release", "--target", TARGET, "-o", target],
        package,
        _env(env, work, label),
    )
    if target.read_bytes()[:2] != b"MZ":
        raise ValueError(f"{target} is not a Windows image")
    return target


def _evidence(path, work):
    with path.open("rb") as stream:
        return {
            "name": path.relative_to(work).as_posix(),
            "sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
        }


def verify(work: Path, compiler: str, env: dict[str, str], *, mutations=True, build=False):
    """Run on a disposable directory under the caller's heavy gate."""
    if work.resolve().is_relative_to(ROOT):
        raise ValueError("use a scratch directory outside the checkout")
    if os.name == "nt" and not build:
        raise ValueError("the Windows loader needs a linked test image")
    work.mkdir(parents=True)
    checker = work / "checker"
    checker.mkdir()
    shutil.copyfile(HERE / "checker.blood.in", checker / "package.blood")
    for filename in ("resource_tests.blood", "loader.c"):
        shutil.copyfile(HERE / filename, checker / filename)
    check_env = _env(env, work, "checker")
    _icons(work)
    stable = _stage(work, "stable", {"PORACODE_RELEASE_CHANNEL": "stable", "PORACODE_CHANNEL": "nightly"})
    nightly = _stage(work, "nightly", {"PORACODE_RELEASE_CHANNEL": " nightly "})
    _stage(work, "legacy", {"PORACODE_RELEASE_CHANNEL": " ", "PORACODE_CHANNEL": "Nightly"})
    short = _stage(work, "short", {}, description="ab")
    driver = _probe(work, env)
    images = [
        _evidence(_build_resources(compiler, work, env, package, driver), work)
        for package in (stable, nightly, short)
    ]
    version = tomllib.loads((NATIVE / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]["package"][
        "version"
    ]
    if build:
        image = _image(compiler, work, env, "loader", version)
        images.append(_evidence(image, work))
        check_env.update(W3B_WINRES_IMAGE=str(image), W3B_WINRES_VERSION=version)
    _run([compiler, "check"], checker, check_env)
    _run([compiler, "lint"], checker, check_env)
    passed = _guard(compiler, checker, check_env)
    excluded = set() if os.name == "nt" else WINDOWS
    if len(passed) != 9 - len(excluded) or (passed & WINDOWS) != WINDOWS - excluded:
        raise ValueError(f"unexpected Windows resource test selection: {passed}")
    caught = set()
    if mutations:
        caught = _mutations(work, compiler, checker, check_env)
        if os.name == "nt":
            broken = _image(compiler, work, env, "broken", version, broken=True)
            caught.update(
                _guard(compiler, checker, dict(check_env, W3B_WINRES_IMAGE=str(broken)), sorted(WINDOWS))
            )
        if caught != passed:
            raise ValueError(f"resource assertions missing mutations: {passed - caught}")
        if _guard(compiler, checker, check_env) != passed:
            raise ValueError("restored Windows resource tests differ from baseline")
    print(
        f"Windows resources: {len(passed)} guarded, {len(caught)} mutations caught, "
        f"{len(excluded)} Windows-only exclusions",
        flush=True,
    )
    return {"passed": sorted(passed), "mutated": sorted(caught), "excluded": sorted(excluded), "images": images}
