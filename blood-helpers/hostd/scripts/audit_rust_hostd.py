#!/usr/bin/env python3
"""Audit native/hostd surfaces and emit a machine-checkable parity ledger."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HOSTD = ROOT / "native/hostd"
SRC = HOSTD / "src"
TESTS = HOSTD / "tests"
IR = ROOT / "protocol/remote/v3/generated/ir.json"
OUT_LEDGER = Path(__file__).resolve().parents[1] / "parity/ledger.json"

TEST_ATTR_RE = re.compile(
    r"#\[(?:tokio::)?test(?:\([^)]*\))?\]\s*(?:#\[[^\n]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)"
)
FLAG_RE = re.compile(r'"(--[a-z][a-z0-9-]+)"')
PATH_LIT_RE = re.compile(r'"(/[a-zA-Z0-9_.\-/{}:*]+)"')
WS_FRAME_TYPE_RE = re.compile(r'"type"\s*:\s*"([a-z][a-z0-9_-]*)"')


def count_lines(path: Path) -> int:
    text = path.read_text(encoding="utf-8", errors="replace")
    return text.count("\n") + (1 if text and not text.endswith("\n") else 0)


def subsystem_for(rel_posix: str) -> str:
    top = rel_posix.split("/", 1)[0]
    if top.endswith(".rs"):
        return top[:-3]
    return top


def discover_rust_tests() -> tuple[list[dict], dict[str, int]]:
    items: list[dict] = []
    by_subsystem: dict[str, int] = {}
    for base, kind in ((SRC, "unit"), (TESTS, "integration")):
        for path in sorted(base.rglob("*.rs")):
            rel = path.relative_to(HOSTD).as_posix()
            sub = (
                subsystem_for(path.relative_to(SRC).as_posix())
                if kind == "unit"
                else f"integration/{path.stem}"
            )
            text = path.read_text(encoding="utf-8", errors="replace")
            seen_in_file: dict[str, int] = {}
            for match in TEST_ATTR_RE.finditer(text):
                name = match.group(1)
                line_no = text.count("\n", 0, match.start()) + 1
                seen_in_file[name] = seen_in_file.get(name, 0) + 1
                suffix = f"#{seen_in_file[name]}" if seen_in_file[name] > 1 else ""
                items.append(
                    {
                        "id": f"test:{kind}:{rel}:{name}{suffix}",
                        "kind": kind,
                        "subsystem": sub,
                        "source": f"native/hostd/{rel}:{line_no}",
                        "name": name,
                        "status": "pending",
                        "mappedTest": None,
                        "mutationVerified": False,
                    }
                )
                by_subsystem[sub] = by_subsystem.get(sub, 0) + 1
    return items, dict(sorted(by_subsystem.items(), key=lambda kv: (-kv[1], kv[0])))


def discover_cli_flags() -> list[dict]:
    main_rs = SRC / "main.rs"
    text = main_rs.read_text(encoding="utf-8", errors="replace").split("\n#[cfg(test)]", 1)[0]
    flags = sorted(set(FLAG_RE.findall(text)))
    return [
        {
            "id": f"cli:{flag}",
            "flag": flag,
            "source": "native/hostd/src/main.rs",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        }
        for flag in flags
    ]


def discover_http_v3_and_ws() -> tuple[list[dict], list[dict], list[dict], dict]:
    ir = json.loads(IR.read_text(encoding="utf-8"))
    routes = []
    for entry in ir.get("routes", []):
        routes.append(
            {
                "id": f"http_v3_route:{entry['id']}",
                "routeId": entry["id"],
                "method": entry.get("method"),
                "path": entry.get("path"),
                "status": "pending",
                "mappedTest": None,
                "mutationVerified": False,
            }
        )
    procedures = []
    for entry in ir.get("procedures", []):
        procedures.append(
            {
                "id": f"http_v3_proc:{entry['name']}",
                "name": entry["name"],
                "status": "pending",
                "mappedTest": None,
                "mutationVerified": False,
            }
        )
    ws_events: set[str] = set()
    ws_meta = ir.get("webSocket", {})
    for key in ("serverMessages", "clientMessages", "events"):
        val = ws_meta.get(key)
        if isinstance(val, list):
            for item in val:
                if isinstance(item, str):
                    ws_events.add(item)
                elif isinstance(item, dict) and isinstance(item.get("type"), str):
                    ws_events.add(item["type"])
    for ws_file in [SRC / "ws.rs", *sorted((SRC / "ws").rglob("*.rs"))]:
        if ws_file.is_file() and "test" not in ws_file.name:
            text = ws_file.read_text(encoding="utf-8", errors="replace").split("\n#[cfg(test)]", 1)[0]
            ws_events.update(WS_FRAME_TYPE_RE.findall(text))
    ws_items = [
        {
            "id": f"ws_event:{name}",
            "name": name,
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        }
        for name in sorted(ws_events)
    ]
    return routes, procedures, ws_items, {
        "protocolVersion": ir.get("protocolVersion"),
        "manifestHash": ir.get("manifestHash"),
        "sourceHash": ir.get("sourceHash"),
    }


def _extract_match_arms(text: str, match_header: str) -> set[str]:
    """Extract top-level string-literal match arm keys inside a named match block."""
    idx = text.find(match_header)
    if idx < 0:
        return set()
    brace_start = text.find("{", idx)
    if brace_start < 0:
        return set()
    depth = 0
    paren_depth = 0
    bracket_depth = 0
    names: set[str] = set()
    in_str = False
    escape = False
    in_line_comment = False
    block_comment = 0
    pat_buf: list[str] = []
    in_rhs = False
    src = text[brace_start:]
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
            i += 1
            continue
        if block_comment:
            if ch == "/" and nxt == "*":
                block_comment += 1
                i += 2
            elif ch == "*" and nxt == "/":
                block_comment -= 1
                i += 2
            else:
                i += 1
            continue
        if in_str:
            if depth == 1 and paren_depth == 0 and bracket_depth == 0 and not in_rhs:
                pat_buf.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == "/" and nxt == "/":
            in_line_comment = True
            i += 2
            continue
        if ch == "/" and nxt == "*":
            block_comment += 1
            i += 2
            continue
        if ch == '"':
            in_str = True
            if depth == 1 and paren_depth == 0 and bracket_depth == 0 and not in_rhs:
                pat_buf.append(ch)
            i += 1
            continue
        if ch == "{":
            depth += 1
            i += 1
            continue
        if ch == "}":
            depth -= 1
            if depth == 0:
                break
            if depth == 1 and paren_depth == 0 and bracket_depth == 0 and in_rhs:
                in_rhs = False
                pat_buf.clear()
            i += 1
            continue
        if depth == 1:
            if ch == "(":
                paren_depth += 1
            elif ch == ")" and paren_depth > 0:
                paren_depth -= 1
            elif ch == "[":
                bracket_depth += 1
            elif ch == "]" and bracket_depth > 0:
                bracket_depth -= 1
            elif paren_depth == 0 and bracket_depth == 0:
                if not in_rhs and ch == "=" and nxt == ">":
                    lhs = "".join(pat_buf)
                    for lit in re.findall(r'"([a-zA-Z][a-zA-Z0-9_.:-]*)"', lhs):
                        names.add(lit)
                    pat_buf.clear()
                    in_rhs = True
                    i += 2
                    continue
                if in_rhs and ch == ",":
                    in_rhs = False
                    pat_buf.clear()
                    i += 1
                    continue
                if not in_rhs:
                    pat_buf.append(ch)
        i += 1
    return names


def discover_desktop_ipc() -> tuple[list[dict], list[dict]]:
    proto_rs = (SRC / "desktop_ipc/protocol.rs").read_text(encoding="utf-8", errors="replace")
    native_ops_match = re.search(
        r"BACKEND_NATIVE_REQUEST_OPERATIONS.*?=\s*\[(.*?)\];", proto_rs, re.S
    )
    native_ops = (
        re.findall(r'"([^"]+)"', native_ops_match.group(1)) if native_ops_match else []
    )
    rpc_names: set[str] = set()
    for fn, header in (
        ("db_rpc.rs", "match name {"),
        ("service_rpc.rs", "match name {"),
        ("mod.rs", "match event_type {"),
    ):
        txt = (SRC / "desktop_ipc" / fn).read_text(encoding="utf-8", errors="replace")
        txt = txt.split("\n#[cfg(test)]", 1)[0]
        rpc_names.update(_extract_match_arms(txt, header))
    ops_items = [
        {
            "id": f"desktop_ipc_native_op:{op}",
            "name": op,
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        }
        for op in sorted(set(native_ops))
    ]
    rpc_items = [
        {
            "id": f"desktop_ipc_rpc:{name}",
            "name": name,
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        }
        for name in sorted(rpc_names)
    ]
    return ops_items, rpc_items


def discover_capabilities_and_env() -> tuple[list[dict], list[dict]]:
    lib_rs = (SRC / "lib.rs").read_text(encoding="utf-8", errors="replace")
    cap_match = re.search(r"pub const CAPABILITIES: &\[&str\] = &\[(.*?)\];", lib_rs, re.S)
    caps = re.findall(r'"([^"]+)"', cap_match.group(1)) if cap_match else []
    cap_items = [
        {
            "id": f"hello_capability:{cap}",
            "name": cap,
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        }
        for cap in caps
    ]
    invariants = [
        {
            "id": "invariant:hello_exact_wire",
            "description": "poracode-hostd --hello matches Rust JSON keys, protocolVersion=1, remoteProtocolVersion=17, helperVersion=0.2.0, and exact 39 capabilities order",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:single_owner_lease",
            "description": "Exclusive SQLite owner lease (.host-owner.sqlite locking_mode=EXCLUSIVE + BEGIN EXCLUSIVE) refuses a second concurrent owner with SQLITE_BUSY",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:data_fence_release_order",
            "description": "Data fence (.host-data.sqlite) is released before owner lease (.host-owner.sqlite) during shutdown",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:ts_sibling_lease_refusal",
            "description": "Acquiring <ns>.host-v1 fails closed when sibling <ns>.host-owner.sqlite is held by a live TS host",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:env_descriptor_v17_desktop_id_persistent",
            "description": "GET /.well-known/poracode/environment returns protocolVersion=17 and preserves desktopId across host restarts",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:auth_refresh_reuse_revokes_family",
            "description": "Rotating refresh token works within 24h replay grace; reusing an invalidated token revokes the entire session family",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:computer_use_on_stdout_reader",
            "description": "computer_use stdout reader uses O(n) incremental newline scan with 64 KiB reads and per-line 64 MiB enforcement (never O(n^2) rescan or pre-drain overflow)",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:windows_bare_program_path_resolution",
            "description": "On Windows, bare program names resolve against admitted request PATH/PATHEXT/cwd before host PATH",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:provider_isolation_no_shared_literals",
            "description": "Shared hostd packages contain zero provider-specific branches, literals, or parsers",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:no_node_sidecar_at_idle",
            "description": "No Node sidecar process is spawned at hostd idle startup; sidecar remains strictly on-demand",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:zero_unaudited_blood_crypto_tls",
            "description": "No Blood source imports std.crypto, pkg/tls, pkg/bls, pkg/jwt, pkg/kzg, pkg/merkle, or pkg/secp256k1",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:windows_desktop_profile_owner",
            "description": "Windows-desktop poracode-profile-owner binary acquires profile lease and serves bounded generation-checked stdio requests",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
        {
            "id": "invariant:windows_desktop_shell_listener",
            "description": "Windows-desktop poracode-shell-listener binary matches Rust contract",
            "status": "pending",
            "mappedTest": None,
            "mutationVerified": False,
        },
    ]
    return cap_items, invariants


def discover_subsystems_stats() -> dict[str, dict]:
    stats: dict[str, dict] = {}
    for path in sorted(SRC.rglob("*.rs")):
        rel = path.relative_to(SRC).as_posix()
        sub = subsystem_for(rel)
        entry = stats.setdefault(sub, {"files": 0, "loc": 0})
        entry["files"] += 1
        entry["loc"] += count_lines(path)
    return dict(sorted(stats.items(), key=lambda kv: (-kv[1]["loc"], kv[0])))


def preserve_existing(ledger: dict, *, allow_drop_verified: bool = False) -> dict | None:
    if not OUT_LEDGER.is_file():
        return None
    prev = json.loads(OUT_LEDGER.read_text(encoding="utf-8"))
    sections = (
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
    dropped_verified: list[str] = []
    for sec in sections:
        prior = {e["id"]: e for e in prev.get(sec, []) if isinstance(e, dict) and "id" in e}
        current_ids = {e["id"] for e in ledger.get(sec, []) if isinstance(e, dict) and "id" in e}
        for old_id, old in prior.items():
            if old_id not in current_ids and old.get("status", "pending") != "pending":
                dropped_verified.append(f"{sec}:{old_id} ({old.get('status')})")
        for entry in ledger.get(sec, []):
            old = prior.get(entry["id"])
            if not old:
                continue
            for field in ("status", "mappedTest", "mutationVerified", "evidence"):
                if field in old:
                    entry[field] = old[field]
    if dropped_verified and not allow_drop_verified:
        sample = ", ".join(dropped_verified[:10])
        raise RuntimeError(
            f"Refusing to drop {len(dropped_verified)} non-pending ledger entries without --allow-drop-verified: {sample}"
        )
    return prev


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Dry-run: verify parity/ledger.json has zero drift without writing",
    )
    parser.add_argument(
        "--allow-drop-verified",
        action="store_true",
        help="Allow dropping previously non-pending ledger entries",
    )
    parser.add_argument(
        "--source-ref",
        type=str,
        default=None,
        help="Override sourceRef recorded in the ledger (defaults to preserving prior sourceRef)",
    )
    args = parser.parse_args()

    tests, tests_by_sub = discover_rust_tests()
    cli_flags = discover_cli_flags()
    routes, procs, ws_events, ir_meta = discover_http_v3_and_ws()
    native_ops, ipc_rpcs = discover_desktop_ipc()
    caps, invariants = discover_capabilities_and_env()
    subsystems = discover_subsystems_stats()

    total_files = sum(v["files"] for v in subsystems.values())
    total_loc = sum(v["loc"] for v in subsystems.values())
    unit_count = sum(1 for t in tests if t["kind"] == "unit")
    integ_count = sum(1 for t in tests if t["kind"] == "integration")

    prev_ref = "20b7f0a4802"
    if OUT_LEDGER.is_file():
        prev_ref = json.loads(OUT_LEDGER.read_text(encoding="utf-8")).get("sourceRef", prev_ref)

    ledger = {
        "schemaVersion": 1,
        "toolchain": "0.0.30",
        "sourceRef": args.source_ref or prev_ref,
        "remoteIr": ir_meta,
        "summary": {
            "rustSourceFiles": total_files,
            "rustSourceLoc": total_loc,
            "rustUnitTests": unit_count,
            "rustIntegrationTests": integ_count,
            "cliFlags": len(cli_flags),
            "helloCapabilities": len(caps),
            "httpV3Routes": len(routes),
            "httpV3Procedures": len(procs),
            "wsEvents": len(ws_events),
            "desktopIpcNativeOps": len(native_ops),
            "desktopIpcRpcIdentifiers": len(ipc_rpcs),
            "invariants": len(invariants),
            "totalObligations": (
                len(tests)
                + len(cli_flags)
                + len(caps)
                + len(routes)
                + len(procs)
                + len(ws_events)
                + len(native_ops)
                + len(ipc_rpcs)
                + len(invariants)
            ),
        },
        "subsystems": subsystems,
        "testsBySubsystem": tests_by_sub,
        "invariants": invariants,
        "helloCapabilities": caps,
        "cliFlags": cli_flags,
        "httpV3Routes": routes,
        "httpV3Procedures": procs,
        "wsEvents": ws_events,
        "desktopIpcNativeOps": native_ops,
        "desktopIpcRpcIdentifiers": ipc_rpcs,
        "tests": tests,
    }
    prev = preserve_existing(ledger, allow_drop_verified=args.allow_drop_verified)
    rendered = json.dumps(ledger, indent=2) + "\n"
    if args.check:
        if prev is None:
            print("ERROR: parity/ledger.json is missing", file=sys.stderr)
            return 1
        current = OUT_LEDGER.read_text(encoding="utf-8")
        if current != rendered:
            print(
                f"DRIFT: parity/ledger.json differs from live native/hostd scan "
                f"(desktopIpcRpcIdentifiers {len(prev.get('desktopIpcRpcIdentifiers', []))} -> {len(ipc_rpcs)})",
                file=sys.stderr,
            )
            return 1
        print("OK: parity/ledger.json matches live native/hostd scan")
        return 0
    OUT_LEDGER.parent.mkdir(parents=True, exist_ok=True)
    OUT_LEDGER.write_text(rendered, encoding="utf-8")
    print(json.dumps(ledger["summary"], indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
