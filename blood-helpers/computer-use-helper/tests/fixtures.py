"""Build independent test-only drivers and check their synthetic workloads."""

import base64
import json
import math
import os
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path

TESTS = Path(__file__).resolve().parent
HELPERS = TESTS.parents[1]
SUFFIX = ".exe" if os.name == "nt" else ""


def reference(release, dest):
    """Compile against the existing library sources without writing to native/."""
    import tomllib

    native = HELPERS.parent / "native"
    if release.resolve().is_relative_to(HELPERS.parent):
        raise ValueError("use an external private Rust target")
    manifest = dest.parent / "Cargo.toml"
    name = "poracode-computer-use-reference"
    locked = native / "Cargo.lock"
    packages = tomllib.loads(locked.read_text())["package"]
    versions = {p["name"]: p["version"] for p in packages}
    manifest.write_text(f'''[workspace]
[package]
name = "{name}"
version = "0.0.0"
edition = "2024"
[[bin]]
name = "{name}"
path = {json.dumps(str(TESTS / "reference.rs"))}
[dependencies]
poracode-computer-use = {{ path = {json.dumps(str(native / "computer-use-helper"))} }}
serde_json = "={versions["serde_json"]}"
image = {{ version = "={versions["image"]}", default-features = false, features = ["png","jpeg"] }}
[profile.release]
opt-level = "s"
lto = "thin"
codegen-units = 16
[profile.release.package.poracode-computer-use]
opt-level = 3
[profile.release.package.{name}]
opt-level = 3
''')
    shutil.copyfile(locked, dest.parent / "Cargo.lock")
    build = ["cargo", "build", "--release", "--offline", "--manifest-path", str(manifest)]
    env = dict(os.environ, CARGO_TARGET_DIR=str(release.parent), CARGO_BUILD_BUILD_DIR=str(release.parent))
    sp.run(build, cwd=native, env=env, check=True)
    resolved = tomllib.loads((dest.parent / "Cargo.lock").read_text())["package"]
    known = {(p["name"], p["version"], p.get("checksum")) for p in packages}
    for p in resolved:
        if p["name"] != name and (p["name"], p["version"], p.get("checksum")) not in known:
            raise ValueError(f"unexpected dependency version for {p['name']}")
    shutil.copyfile(release / (name + SUFFIX), dest)
    dest.chmod(0o755)


def workspace(directory):
    directory.mkdir(exist_ok=True)
    for folder in ("computer-use-helper", "common", "process"):
        source = HELPERS / folder
        # UPSTREAM(blood/workspace-symlinks): reject links before copying any inputs.
        if any(f.is_symlink() for f in source.rglob("*")):
            raise ValueError("unexpected symlink in source")
        shutil.copytree(source, directory / folder, ignore=shutil.ignore_patterns("__pycache__"))
    (directory / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.28", members: ["common", "process", "computer-use-helper"] }\n'
    )
    shutil.copyfile(HELPERS / "package.lock", directory / "package.lock")
    return directory / "computer-use-helper"


def build(release, output, compiler_env=None, sdk=None):
    output.mkdir(exist_ok=True, parents=True)
    reference(release, output / ("reference" + SUFFIX))
    with tempfile.TemporaryDirectory(prefix="cu-fixture-") as root:
        work = Path(root) / "workspace"
        helper = workspace(work)
        if sdk is not None:
            shutil.copytree(sdk, helper / "vendor/lib", dirs_exist_ok=True)
        elif sys.platform in ("win32", "linux"):
            sp.run([sys.executable, helper / "native.py"], cwd=work, env=compiler_env, check=True)
        manifest = helper / "package.blood"
        manifest.write_text(
            manifest.read_text().replace(
                "common: Link { c_sources: [", 'common: Link { c_sources: ["tests/pixels.c", '
            )
        )
        shutil.copyfile(TESTS / "fixture.blood.in", helper / "main.blood")
        sp.run(
            ["blood", "build", "computer_use.main", "--release", "-o", str(output / ("fixture" + SUFFIX))],
            cwd=work,
            env=dict(compiler_env or os.environ, BLOOD_DB=str(Path(root) / "db")),
            check=True,
        )


def sample(binary, task, width, count=0, limit=1280):
    return json.loads(sp.check_output([binary, task, str(width), str(count), str(limit)], timeout=45))


def decoded(binary, shot):
    data = base64.b64decode(shot["data"], validate=True)
    raw = sp.run([binary, "decode"], input=data, capture_output=True, check=True, timeout=15).stdout
    size, pixels = raw.split(b"\n", 1)
    assert list(map(int, size.split())) == [shot["width"], shot["height"]]
    assert len(pixels) == shot["width"] * shot["height"] * 3
    return pixels


def compare_images(reference, fixture, fmt, width, limit):
    left, right = [sample(p, fmt, width, limit=limit) for p in (reference, fixture)]
    assert left[1] == right[1]
    a, b = [decoded(reference, frame) for frame in (left[0], right[0])]
    for frame in (left[0], right[0]):
        frame.pop("data")
    assert left == right, (left, right)
    mse = sum((x - y) ** 2 for x, y in zip(a, b, strict=True)) / len(a)
    psnr = 10 * math.log10(255**2 / mse) if mse else None
    if fmt == "png" and (limit == 0 or width <= limit):
        assert a == b, "the native-size PNG must match every source pixel"
    elif psnr is not None:
        assert psnr >= (36 if fmt == "png" else 30), (fmt, width, limit, psnr)
    return {"format": fmt, "width": width, "limit": limit, "identical": a == b, "psnr": psnr}


def compare(output):
    rust, blood = (output / (name + SUFFIX) for name in ("reference", "fixture"))
    assert not rust.samefile(blood)
    comparisons = []
    for task in ("tree", "render", "prefer", "find"):
        for count in (1, 2, 6, 25, 5000):
            left, right = sample(rust, task, count), sample(blood, task, count)
            if left != right:
                raise AssertionError(f"{task} {count}: {str(left)[:300]} != {str(right)[:300]}")
            comparisons.append({"task": task, "nodes": count})
    for fmt in ("png", "jpeg"):
        for width, limit in ((64, 0), (512, 0), (512, 256), (1920, 1280), (3840, 1280)):
            comparisons.append(compare_images(rust, blood, fmt, width, limit))
    return comparisons


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--build", type=Path, metavar="RUST_RELEASE_DIR")
    options = parser.parse_args()
    if not __debug__:
        parser.error("assertions are required")
    if options.build:
        build(options.build.resolve(), options.output.resolve())
    print(json.dumps(compare(options.output), indent=2))
