#!/usr/bin/env python3
"""Static audits, Blood 0.0.25 checks, guarded tests, and ledger checks for hostd."""
from __future__ import annotations

import argparse
import json
import re
import subprocess as sp
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
HOSTD = HERE.parent
ROOT = HOSTD.parents[1]
BASELINE_PATH = ROOT / "scripts/provider-isolation-baseline.json"

sys.path.insert(0, str(HERE))
import workspace as hostd_ws  # noqa: E402

BANNED_CRYPTO_TLS = re.compile(
    r"\bstd\.crypto\b|\bpkg/(?:tls|bls|jwt|kzg|merkle|secp256k1)\b"
)
HARD_LINE_CAP = 650
TARGET_LINE_CAP = 450


def load_provider_ids() -> set[str]:
    agents_dir = ROOT / "src/supervisor/agents"
    if not agents_dir.is_dir():
        return set()
    return {
        p.name
        for p in agents_dir.iterdir()
        if p.is_dir() and p.name not in {"base", "shared"} and (p / "plugin").is_dir()
    }


def check_symlinks() -> list[str]:
    return [
        p.relative_to(ROOT).as_posix()
        for p in HOSTD.rglob("*")
        if p.is_symlink()
    ]


def check_blood_files() -> tuple[list[str], list[str], int]:
    errors: list[str] = []
    warnings: list[str] = []
    count = 0
    provider_ids = load_provider_ids()
    provider_lit_re = (
        re.compile(r'"(' + "|".join(re.escape(p) for p in sorted(provider_ids)) + r')"')
        if provider_ids
        else None
    )

    for path in sorted(HOSTD.rglob("*.blood")):
        rel = path.relative_to(HOSTD).as_posix()
        if rel.startswith("generated/"):
            continue
        count += 1
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines()
        if len(lines) > HARD_LINE_CAP:
            errors.append(f"file exceeds {HARD_LINE_CAP} LOC ({len(lines)}): hostd/{rel}")
        elif len(lines) > TARGET_LINE_CAP:
            warnings.append(f"file above {TARGET_LINE_CAP} target LOC ({len(lines)}): hostd/{rel}")
        if BANNED_CRYPTO_TLS.search(text):
            errors.append(f"banned crypto/TLS import in hostd/{rel}")
        if provider_lit_re and "/providers/" not in f"/{rel}":
            hits = sorted(set(provider_lit_re.findall(text)))
            if hits:
                errors.append(
                    f"provider literal(s) {hits} in shared hostd file hostd/{rel}"
                )
    return errors, warnings, count


def check_ledger() -> dict:
    ledger_path = HOSTD / "parity/ledger.json"
    data = json.loads(ledger_path.read_text(encoding="utf-8"))
    required = (
        "invariants",
        "helloCapabilities",
        "cliFlags",
        "httpV3Routes",
        "httpV3Procedures",
        "wsEvents",
        "desktopIpcNativeOps",
        "tests",
    )
    counts = {}
    for key in required:
        entries = data.get(key, [])
        ids = [e["id"] for e in entries]
        if len(ids) != len(set(ids)):
            raise ValueError(f"duplicate id in ledger section {key}")
        valid_statuses = {"pending", "implemented", "mutation_verified", "differential_verified"}
        for e in entries:
            if e.get("status") not in valid_statuses:
                raise ValueError(f"invalid status for {e['id']}: {e.get('status')}")
            if e.get("status") in {"mutation_verified", "differential_verified"} and not e.get(
                "mutationVerified"
            ):
                raise ValueError(f"entry {e['id']} claims {e['status']} without mutationVerified=true")
        counts[key] = {
            "total": len(entries),
            "verified": sum(1 for e in entries if e["status"] in {"mutation_verified", "differential_verified"}),
        }
    return counts


def run_blood_checks() -> None:
    members = hostd_ws.hostd_members()
    if not members:
        print("OK: 0 Blood hostd packages yet (Phase 0 baseline)")
        return
    binary = hostd_ws.compiler()
    with tempfile.TemporaryDirectory(prefix="poracode-hostd-blood-") as tmp:
        work = Path(tmp)
        env = hostd_ws.scratch_env(work)
        ws = hostd_ws.stage(work)
        print(hostd_ws.assert_blood_version(binary, ws, env))
        for args in (
            ("load", ".", "--all-errors"),
            ("check", "--all-errors"),
            ("lint",),
        ):
            proc = sp.run([binary, *args], cwd=ws, env=env, capture_output=True, text=True)
            out = proc.stdout + proc.stderr
            if proc.returncode != 0 or (args[0] == "lint" and "lint[" in out):
                raise RuntimeError(f"blood {' '.join(args)} failed:\n{out[:4000]}")
            print(f"OK: blood {' '.join(args)}")
        test_pkgs = [
            f"hostd/{m}"
            for m in members
            if any(
                line.startswith("test ")
                for p in (HOSTD / m).glob("*.blood")
                for line in p.read_text(encoding="utf-8").splitlines()
            )
        ]
        if test_pkgs:
            proc = sp.run(
                [binary, "--json", "test", "--guard", *test_pkgs],
                cwd=ws,
                env=env,
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                raise RuntimeError(f"blood test --guard failed:\n{(proc.stdout + proc.stderr)[:4000]}")
            print(f"OK: blood test --guard ({len(test_pkgs)} packages)")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--static-only", action="store_true", help="Skip staging/Blood checks")
    args = parser.parse_args()

    symlinks = check_symlinks()
    if symlinks:
        print(f"ERROR: symlinks in blood-helpers/hostd: {symlinks}", file=sys.stderr)
        return 1

    errors, warnings, blood_count = check_blood_files()
    for w in warnings:
        print(f"WARN: {w}", file=sys.stderr)
    if errors:
        for e in errors:
            print(f"ERROR: {e}", file=sys.stderr)
        return 1

    ledger_counts = check_ledger()
    print(f"OK: static checks ({blood_count} .blood files, 0 symlinks)")
    print(f"OK: parity ledger valid ({json.dumps(ledger_counts)})")

    proc = sp.run([sys.executable, "-B", str(HERE / "codegen.py"), "--check"], check=False)
    if proc.returncode != 0:
        return proc.returncode

    if not args.static_only:
        run_blood_checks()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
