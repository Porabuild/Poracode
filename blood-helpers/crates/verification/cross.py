"""Cross-compile the actual driver entry points, keeping compile and link results separate."""

from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess as sp
import sys
from pathlib import Path

from native_objects import object_header
from reference import CRATES
from workspace import digest

UNIVERSAL_HOST = ("darwin", "arm64")
FOREIGN = {
    "x86_64-unknown-linux-gnu": 62,
    "aarch64-unknown-linux-gnu": 183,
    "x86_64-pc-windows-msvc": 0x8664,
}


def llc():
    candidates = [
        os.getenv("BLOOD_LLC"),
        shutil.which("llc-23"),
        shutil.which("llc"),
        "/opt/homebrew/opt/llvm@23/bin/llc",
        "/opt/homebrew/opt/llvm/bin/llc",
    ]
    for path in candidates:
        if path and Path(path).is_file():
            return path
    raise RuntimeError("cross-target object generation requires llc (set BLOOD_LLC)")


def universal(blood, group, native, dest):
    if (sys.platform, platform.machine()) != UNIVERSAL_HOST:
        raise RuntimeError("run the universal link and dual-slice checks on Apple silicon")
    other = blood.build(group + "_driver.main", dest / "intel", "--target", "x86_64-apple-darwin")
    combined = dest / "universal"
    sp.run(["lipo", "-create", native, other, "-output", combined], check=True)
    combined.chmod(0o700)
    architectures = sp.check_output(["lipo", "-archs", combined], text=True).split()
    if sorted(architectures) != ["arm64", "x86_64"]:
        raise ValueError(f"{group}: invalid universal image: {architectures}")
    static = CRATES / "contracts" / group / "cases.jsonl"
    payload = static.read_bytes() if static.exists() else b""
    args = []
    if group == "transport":
        payload = b'\x00\x00\x00\x32\x01{"kind":"hello","role":"host","protocolVersion":1}'
        args = ["one-shot"]
    elif group == "base":
        payload = b'{"op":"epoch","epoch":6}\n'
    results = []
    for arch, original in (("arm64", native), ("x86_64", other)):
        thin = dest / ("slice-" + arch)
        sp.run(["lipo", combined, "-thin", arch, "-output", thin], check=True)
        if digest(thin) != digest(original):
            raise ValueError(f"{group}: {arch} bytes differ after universal linking")
        thin.unlink()
        result = sp.run(
            ["/usr/bin/arch", "-" + arch, combined, *args],
            input=payload,
            env=blood.env,
            capture_output=True,
            timeout=45,
            check=True,
        )
        results.append(result.stdout)
    if results[0] != results[1] or not results[0]:
        raise AssertionError(f"{group}: missing or different universal slice replies")
    return digest(combined)


def codegen_shards(llc_bin, folder, target, machine):
    manifest = (folder / "MANIFEST.txt").read_text(encoding="utf-8")
    if f"target: {target}" not in manifest.splitlines():
        raise ValueError(f"wrong target in {folder}")
    shards = sorted(folder.glob("*.ll"))
    listed = set(re.findall(r"^([^ ]+\.ll) [0-9]+ [0-9a-f]{64}$", manifest, re.MULTILINE))
    if {s.name for s in shards} != listed or not any(s.name.endswith("-entry.ll") for s in shards):
        raise ValueError("missing IR shards or driver entry")
    for part in shards:
        with part.open("rb") as stream:
            if f'target triple = "{target}"'.encode() not in stream.read(1024):
                raise ValueError(f"{part.name}: missing {target} triple")
    linker = Path(llc_bin).with_name("llvm-link")
    if not linker.is_file():
        linker = shutil.which("llvm-link-23") or shutil.which("llvm-link")
    if not linker:
        raise RuntimeError("install llvm-link alongside llc to compile every IR shard")
    linked, obj = folder / "driver.bc", folder / "driver.o"
    sp.run([linker, *shards, "-o", linked], check=True)
    sp.run([llc_bin, "-filetype=obj", "-O=1", "-o", obj, linked], check=True)
    if not object_header(obj, machine):
        raise ValueError(f"{target}: codegen did not generate the requested object")
    return {"objects": 1, "shards": len(shards), "sha256": digest(obj)}


def cross(blood, drivers, work):
    codegen = llc()
    evidence = {}
    for group, binary in drivers.items():
        dest = work / "cross" / group
        dest.mkdir(parents=True)
        hashes = {"universal": universal(blood, group, binary, dest)}
        for target, machine in FOREIGN.items():
            ir = dest / target
            blood.run(
                "build", group + "_driver.main", "--release", "--target", target, "--emit", "ir", "-o", ir
            )
            hashes[target] = codegen_shards(codegen, ir, target, machine)
            shutil.rmtree(ir)
        evidence[group] = hashes
        print(
            f"{group}: macOS universal linked and executed, Linux x64/arm64 and Windows x64 objects", flush=True
        )
    return evidence
