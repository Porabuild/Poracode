"""Stage a link-free Blood 0.0.25 workspace for Wave 4 poracode-hostd."""
from __future__ import annotations

import json
import os
import shutil
import subprocess as sp
import sys
from pathlib import Path

HOSTD = Path(__file__).resolve().parents[1]
HELPERS = HOSTD.parent
ROOT = HELPERS.parent
CRATES = HELPERS / "crates"
SHARED = ("common", "crypto", "tls", "process")
JOB_INPUTS = ("win.h", "child.h", "argv_windows.c")
VERSION = "0.0.25"
DEFAULT_BLOOD = Path.home() / ".blood/toolchains" / f"v{VERSION}" / (
    "blood.exe" if os.name == "nt" else "blood"
)

import importlib.util  # noqa: E402

_crates_spec = importlib.util.spec_from_file_location(
    "crates_verification_workspace", CRATES / "verification/workspace.py"
)
assert _crates_spec and _crates_spec.loader
sys.path.insert(0, str(CRATES / "verification"))
sys.path.insert(0, str(HELPERS / "scripts"))
crates_ws = importlib.util.module_from_spec(_crates_spec)
_crates_spec.loader.exec_module(crates_ws)


def compiler() -> str:
    explicit = os.environ.get("BLOOD")
    if explicit:
        return str(Path(explicit).resolve())
    if DEFAULT_BLOOD.is_file():
        return str(DEFAULT_BLOOD)
    found = shutil.which("blood")
    if not found:
        raise RuntimeError(f"Install Blood {VERSION} or set BLOOD")
    return found


def assert_blood_version(binary: str, cwd: Path, env: dict[str, str]) -> str:
    out = sp.check_output([binary, "--version"], cwd=cwd, env=env, text=True).strip()
    if out.split()[:2] != ["blood", VERSION]:
        raise RuntimeError(f"Requires Blood {VERSION}, found {out!r}")
    return out


def scratch_env(work: Path) -> dict[str, str]:
    resolved = work.resolve()
    if resolved.is_relative_to(ROOT):
        raise ValueError("Blood caches and staged workspace must be outside the checkout")
    env = dict(os.environ)
    for key in ("BLOOD_DB", "BLOOD_CACHE_DIR", "BLOOD_PKG_CACHE"):
        p = resolved / key
        p.mkdir(parents=True, exist_ok=True)
        env[key] = str(p)
    env["BLOOD_JOBS"] = str(min(int(env.get("BLOOD_JOBS", "3")), 3))
    env["BLOOD_THREADS"] = str(min(int(env.get("BLOOD_THREADS", "3")), 3))
    env["BLOOD_NO_VERDICT_CACHE"] = "1"
    env["PORACODE_TELEMETRY_ENABLED"] = "0"
    env["DO_NOT_TRACK"] = "1"
    return env


def hostd_members() -> list[str]:
    members = []
    for manifest in sorted(HOSTD.rglob("package.blood")):
        rel = manifest.parent.relative_to(HOSTD).as_posix()
        members.append(rel)
    return members


def stage(work: Path, *, with_hostdb: bool = True, with_crates: bool = True) -> Path:
    resolved = work.resolve()
    if resolved.is_relative_to(ROOT):
        raise ValueError("Staged workspace must be outside the checkout")
    out = resolved / "workspace"
    out.mkdir(parents=True, exist_ok=True)
    members: list[str] = []

    for name in SHARED:
        shutil.copytree(
            HELPERS / name, out / name, ignore=shutil.ignore_patterns("__pycache__", ".blood")
        )
        members.append(name)

    if with_hostdb:
        shutil.copytree(
            HELPERS / "hostdb-writer",
            out / "hostdb-writer",
            ignore=shutil.ignore_patterns("__pycache__", ".blood"),
        )
        members.append("hostdb-writer")

    if with_crates:
        for rel in crates_ws.runtime_members():
            shutil.copytree(
                CRATES / rel,
                out / rel,
                ignore=shutil.ignore_patterns("__pycache__", ".blood"),
            )
            members.append(rel)
        if "supervisor/child" in members:
            for name in JOB_INPUTS:
                shutil.copyfile(HELPERS / "execd" / name, out / "supervisor/child" / name)
        if "terminal" in members:
            for path in (HELPERS / "execd").glob("regex_*.blood"):
                text = path.read_text(encoding="utf-8")
                if text.count("namespace execd\n") != 1:
                    raise ValueError(f"Unexpected matcher source {path}")
                (out / "terminal" / path.name).write_text(
                    text.replace("namespace execd", "namespace terminal", 1), encoding="utf-8"
                )
            shutil.copyfile(
                HELPERS / "execd/unicode-license.txt", out / "terminal/unicode-license.txt"
            )
        if os.name == "nt" and "forge-http" in members:
            headers = out / "tls/vendor/include"
            if (headers / "curl/curl.h").is_file():
                shutil.copytree(headers, out / "forge-http/vendor/include", dirs_exist_ok=True)

    for rel in hostd_members():
        dest = out / "hostd" / rel
        shutil.copytree(
            HOSTD / rel, dest, ignore=shutil.ignore_patterns("__pycache__", ".blood")
        )
        members.append(f"hostd/{rel}")

    if with_crates and (CRATES / "package.lock").is_file():
        shutil.copyfile(CRATES / "package.lock", out / "package.lock")
    else:
        (out / "package.lock").write_text("Lock { deps: [] }\n", encoding="utf-8")

    if (HELPERS / "blood-lint.json").is_file():
        shutil.copyfile(HELPERS / "blood-lint.json", out / "blood-lint.json")

    (out / "workspace.blood").write_text(
        f'Workspace {{ toolchain: "{VERSION}", members: {json.dumps(members)} }}\n',
        encoding="utf-8",
    )
    # UPSTREAM(blood/workspace-symlinks): refuse any symlink inside staged tree.
    for p in out.rglob("*"):
        if p.is_symlink():
            raise ValueError(f"Symlink in staged workspace: {p}")
    return out
