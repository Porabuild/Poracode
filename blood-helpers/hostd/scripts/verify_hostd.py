#!/usr/bin/env python3
"""Static audits, Blood 0.0.30 checks, guarded tests, and ledger checks for hostd."""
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
DEFAULT_EXTRA_TEST_PKGS = ("hostdb-writer", "crypto", "supervisor/child")
UPSTREAM_TAG_RE = re.compile(r"UPSTREAM\(blood/([a-z0-9-]+)\)")


SHARED_RENDERER_DIRS = {"common", "settings"}
NON_PROVIDER_FIELD_RE = re.compile(
    r'(?:unique_)?query_param\("fx"\)|query_param\("cursor"\)|set_text\("cursor"|set\("cursor"|(?:unsigned|int)_at\("cursor"|command\.get\("cursor"\)|str_at\("cursor"\)|opt_str\(command, "cursor"\)'
)
EXTERNAL_SOURCE_RE = re.compile(r"\bsource:\s*\.(Git|Blood)\b")


def load_provider_ids() -> set[str]:
    providers_dir = ROOT / "src/renderer/components/providers"
    if not providers_dir.is_dir():
        return set()
    return {
        p.name
        for p in providers_dir.iterdir()
        if p.is_dir()
        and re.match(r"^[a-z][a-z0-9]*$", p.name)
        and p.name not in SHARED_RENDERER_DIRS
    }


def check_symlinks() -> list[str]:
    roots = [
        HOSTD,
        *(HOSTD.parent / name for name in hostd_ws.SHARED),
        HOSTD.parent / "hostdb-writer",
        HOSTD.parent / "crates",
    ]
    found: list[str] = []
    for base in roots:
        if not base.exists():
            continue
        for p in base.rglob("*"):
            if p.is_symlink():
                found.append(p.relative_to(ROOT).as_posix())
    return found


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
        if path.name == "package.blood":
            manifest_text = text
            if rel == "remote_http_bridge/package.blood":
                manifest_text = re.sub(
                    r'Dep\s*\{\s*name:\s*"brotli",\s*source:\s*\.Blood(?:\s*,\s*caps:\s*\[\s*\])?\s*\}',
                    "",
                    manifest_text,
                )
            if EXTERNAL_SOURCE_RE.search(manifest_text):
                errors.append(f"disallowed external source dependency in hostd/{rel}")
        if provider_lit_re and "/providers/" not in f"/{rel}":
            cleaned = NON_PROVIDER_FIELD_RE.sub("", text)
            hits = sorted(set(provider_lit_re.findall(cleaned)))
            if hits:
                errors.append(
                    f"provider literal(s) {hits} in shared hostd file hostd/{rel}"
                )
    return errors, warnings, count


def check_upstream_tags() -> list[str]:
    errors: list[str] = []
    upstream_dir = HOSTD.parent / "upstream/blood"
    index_path = HOSTD.parent / "upstream/INDEX.md"
    index_text = index_path.read_text(encoding="utf-8") if index_path.is_file() else ""
    seen: dict[str, str] = {}
    for ext in ("*.blood", "*.c", "*.h", "*.py", "*.sh", "*.yml", "*.yaml", "*.toml"):
        for path in sorted(HOSTD.rglob(ext)):
            rel = path.relative_to(HOSTD).as_posix()
            for m in UPSTREAM_TAG_RE.finditer(path.read_text(encoding="utf-8", errors="replace")):
                seen.setdefault(m.group(1), rel)
    for slug, rel in sorted(seen.items()):
        docs = list(upstream_dir.glob(f"*-{slug}.md")) if upstream_dir.is_dir() else []
        if not docs:
            errors.append(f"UPSTREAM(blood/{slug}) in hostd/{rel} missing doc in upstream/blood/")
        if slug not in index_text:
            errors.append(f"UPSTREAM(blood/{slug}) in hostd/{rel} missing from upstream/INDEX.md")
    return errors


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
        "desktopIpcRpcIdentifiers",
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
            if e.get("status") in {"mutation_verified", "differential_verified"}:
                if not e.get("mutationVerified"):
                    raise ValueError(f"entry {e['id']} claims {e['status']} without mutationVerified=true")
                mapped = e.get("mappedTest")
                if not isinstance(mapped, str) or not mapped.strip():
                    raise ValueError(f"entry {e['id']} claims {e['status']} without non-empty mappedTest")
                parts = [p.strip() for p in mapped.split("+")]
                if not parts or any(not p for p in parts):
                    raise ValueError(f"entry {e['id']} has empty '+' segment in mappedTest: {mapped!r}")
                has_diff = False
                for part in parts:
                    if not part.startswith("blood-helpers/") or "::" not in part:
                        raise ValueError(
                            f"entry {e['id']} mappedTest segment must be 'blood-helpers/<path>::<symbol>': {part!r}"
                        )
                    rel, sym = part.split("::", 1)
                    rel_clean = rel.strip()
                    sym_clean = sym.strip()
                    if not sym_clean:
                        raise ValueError(f"entry {e['id']} mappedTest missing symbol: {part!r}")
                    target_file = (ROOT / rel_clean).resolve()
                    helpers_root = (ROOT / "blood-helpers").resolve()
                    if not target_file.is_relative_to(helpers_root) or not target_file.is_file():
                        raise ValueError(f"entry {e['id']} mappedTest file missing or outside blood-helpers/: {rel_clean}")
                    text = target_file.read_text(encoding="utf-8")
                    if target_file.suffix == ".blood":
                        matched = f'test "{sym_clean}"' in text
                    elif target_file.suffix == ".py":
                        matched = bool(re.search(rf"^(?:def {re.escape(sym_clean)}\s*\(|{re.escape(sym_clean)}\s*=)", text, re.M))
                    else:
                        matched = sym_clean in text
                    if not matched:
                        raise ValueError(
                            f"entry {e['id']} mappedTest definition not found in {rel_clean}: {sym_clean!r}"
                        )
                    if rel_clean.startswith(("blood-helpers/hostd/scripts/diff_phase", "blood-helpers/hostd/scripts/diff_integration_")):
                        has_diff = True
                if e.get("status") == "differential_verified" and not has_diff:
                    raise ValueError(
                        f"entry {e['id']} claims differential_verified without a diff_phase*.py or diff_integration_*.py anchor: {mapped!r}"
                    )
        counts[key] = {
            "total": len(entries),
            "verified": sum(1 for e in entries if e["status"] in {"mutation_verified", "differential_verified"}),
        }
    return counts


def run_live_checks(hostd: Path, env: dict[str, str]) -> None:
    for fixture in ("desktop_ipc/desktop_test.py", "desktop_ipc/loopback_test.py", "media/managed_listener_test.py"):
        sp.run([sys.executable, "-B", str(HOSTD / fixture), str(hostd)], env=env, check=True, timeout=120)
        print(f"OK: {fixture}")


def run_blood_checks(
    *, skip_tests: bool = False, build_out: Path | None = None, extra_test_pkgs: list[str] | None = None
) -> None:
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
        lock_path = ws / "package.lock"
        if lock_path.is_file():
            lock_bytes = lock_path.read_bytes()
            lock_text = lock_bytes.decode("utf-8")
            if EXTERNAL_SOURCE_RE.search(lock_text):
                raise RuntimeError("disallowed external source (.Git/.Blood) in package.lock")
            if "LockedDep" in lock_text:
                if (
                    lock_text.count("LockedDep {") != 1
                    or 'path: "pkg/brotli"' not in lock_text
                    or 'url: "https://github.com/anomalyco/blood.git"' not in lock_text
                    or f'ref: "refs/tags/v{hostd_ws.VERSION}"' not in lock_text
                ):
                    raise RuntimeError("unexpected LockedDep entry in package.lock")
                hash_m = re.search(r'hash: "blake3:([0-9a-f]{64})"', lock_text)
                if not hash_m:
                    raise RuntimeError("missing blake3 hash in package.lock")
                cache = Path(env["BLOOD_PKG_CACHE"])
                module = cache / hash_m[1]
                if not module.exists():
                    cold = sp.run([binary, "pkg", "fetch"], cwd=ws, env=env, capture_output=True, text=True)
                    if cold.returncode != 0:
                        raise RuntimeError(f"blood pkg fetch failed:\n{(cold.stdout + cold.stderr)[:4000]}")
                fetch = sp.run([binary, "--frozen", "pkg", "fetch"], cwd=ws, env=env, capture_output=True, text=True)
                if fetch.returncode != 0:
                    raise RuntimeError(f"blood --frozen pkg fetch failed:\n{(fetch.stdout + fetch.stderr)[:4000]}")
                if lock_path.read_bytes() != lock_bytes or not (module / "brotli.blood").is_file():
                    raise RuntimeError("blood pkg fetch changed pinned inputs")
                for mod_file in module.rglob("*.blood"):
                    if not mod_file.name.endswith("_tests.blood") and BANNED_CRYPTO_TLS.search(mod_file.read_text(encoding="utf-8")):
                        raise RuntimeError(f"unexpected crypto dependency in {mod_file}")
                print("OK: blood --frozen pkg fetch")
        for args in (
            ("load", ".", "--all-errors"),
            ("check", "--all-errors"),
            ("lint",),
        ):
            proc = sp.run([binary, *args], cwd=ws, env=env, capture_output=True, text=True)
            out = proc.stdout + proc.stderr
            if proc.returncode != 0 or (args[0] == "lint" and "lint[" in out):
                raise RuntimeError(f"blood {' '.join(args)} failed:\n{out[:16000]}")
            print(f"OK: blood {' '.join(args)}")
        test_pkgs = [
            f"hostd/{m}"
            for m in members
            if any(
                line.startswith("test ")
                for p in (HOSTD / m).rglob("*.blood")
                for line in p.read_text(encoding="utf-8").splitlines()
            )
        ]
        for pkg in (*DEFAULT_EXTRA_TEST_PKGS, *(extra_test_pkgs or [])):
            if pkg not in test_pkgs:
                test_pkgs.append(pkg)
        if not skip_tests and test_pkgs:
            proc = sp.run(
                [binary, "--json", "test", "--guard", *test_pkgs],
                cwd=ws,
                env=env,
                capture_output=True,
                text=True,
            )
            try:
                report = json.loads(proc.stdout)
            except Exception as exc:
                raise RuntimeError(f"invalid --json test report:\n{(proc.stdout + proc.stderr)[:8000]}") from exc
            choices = report.get("choices", [])
            passed = sum(
                1 for c in choices
                if (c.get("observation") or {}).get("stop") == "Complete"
            )
            if (
                proc.returncode != 0
                or not report.get("executed")
                or report.get("refused")
                or report.get("cached")
                or report.get("ok") is not True
                or passed <= 0
                or passed != len(choices)
            ):
                failures = [
                    (
                        c["name"],
                        (c.get("observation") or {}).get("stop") or "Refused",
                        c.get("refusal") or (c.get("observation") or {}).get("detail", ""),
                    )
                    for c in choices
                    if (c.get("observation") or {}).get("stop") != "Complete"
                ]
                lines = [
                    f"rc={proc.returncode}, executed={report.get('executed')}, refused={report.get('refused')}, "
                    f"cached={report.get('cached')}, ok={report.get('ok')}, passed={passed}/{len(choices)}"
                ]
                for name, stop, detail in failures:
                    lines.append(f"  FAIL [{stop}] {name}: {str(detail).strip()}")
                raise RuntimeError("blood test --guard failed:\n" + "\n".join(lines))
            print(f"OK: blood test --guard ({len(test_pkgs)} packages, {passed} tests passed)")


        if build_out is not None or not skip_tests:
            flags = ["--release"] if build_out is not None else []
            build_out = build_out.resolve() if build_out is not None else work / ("hostd.exe" if sys.platform == "win32" else "hostd")
            build_out.parent.mkdir(parents=True, exist_ok=True)
            proc = sp.run(
                [binary, "build", "hostd_bin.main", *flags, "-o", str(build_out)],
                cwd=ws,
                env=env,
                capture_output=True,
                text=True,
            )
            out = proc.stdout + proc.stderr
            if proc.returncode != 0:
                raise RuntimeError(f"blood build hostd_bin.main failed:\n{out[:16000]}")
            print(f"OK: blood build -> {build_out} ({build_out.stat().st_size} bytes)")
            if not skip_tests:
                run_live_checks(build_out, env)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--static-only", action="store_true", help="Skip staging/Blood checks")
    parser.add_argument("--check-only", action="store_true", help="Run load/check/lint without tests")
    parser.add_argument("--build", type=Path, default=None, help="Build release hostd_bin.main binary to path")
    parser.add_argument("--skip-tests", action="store_true", help="Skip guarded unit tests")
    parser.add_argument("--extra-test-pkg", action="append", default=[], help="Additional workspace package to test")
    args = parser.parse_args()

    symlinks = check_symlinks()
    if symlinks:
        print(f"ERROR: symlinks in blood-helpers/hostd: {symlinks}", file=sys.stderr)
        return 1

    errors, warnings, blood_count = check_blood_files()
    errors.extend(check_upstream_tags())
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
        run_blood_checks(
            skip_tests=args.check_only or args.skip_tests,
            build_out=args.build,
            extra_test_pkgs=args.extra_test_pkg,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
