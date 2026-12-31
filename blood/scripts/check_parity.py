#!/usr/bin/env python3
"""Compare the live reference with proof-backed Blood coverage. Fail on gaps."""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

import catalogs
import libraries
import kit_gate
import reachability

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parent
PARITY = ROOT / "parity"
V3 = REPO / "protocol/remote/v3"
RENDERER = REPO / "src/renderer"
FEATURES = PARITY / "feature-ledger.json"
TESTS = PARITY / "test-parity-ledger.json"
EVIDENCE = PARITY / "evidence.json"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def find_commands():
    files = [RENDERER / "commands" / name for name in
             ("shortcutCatalog.ts", "registry.ts", "composerCommands.ts")]
    bindings = (REPO / "src/shared/keybindings.ts").read_text()
    constants = dict(re.findall(r'export const ([A-Z_]+_ID) = "([^"]+)"', bindings))
    commands = set()
    for path in files:
        source = path.read_text()
        if path.name == "shortcutCatalog.ts":
            source = source.split("export const LOCAL_SHORTCUTS", 1)[1]
        for token in re.findall(r'^\s*id:\s*("[^"]+"|[A-Z_]+_ID|\x60[^\x60]+\x60),', source, re.M):
            if token.startswith('"'):
                commands.add(json.loads(token))
            elif token.startswith(chr(96)):
                commands.add(token[1:-1])
            else:
                commands.add(constants[token])
    commands.update(re.findall(r'^\s*command:\s*"([^"]+)"',
                               bindings.split("export const DEFAULT_KEYBINDINGS", 1)[1], re.M))
    return commands


def domains():
    subprocess.run([sys.executable,str(ROOT / "scripts/icons.py"),"--check"],cwd=REPO,check=True)
    for script in ("defaults.mjs", "zone-data.mjs", "case-ranges.mjs", "status-policies.mjs"):
        subprocess.run(["node", str(ROOT / "scripts" / script)], cwd=REPO, check=True, stdout=subprocess.DEVNULL)
    for script in ("settings-keys.mjs","error-messages.mjs"):
        subprocess.run(["node", str(ROOT/"scripts"/script), "--check"], cwd=REPO, check=True)
    subprocess.run(["node", str(ROOT / "scripts/extract-theme-tokens.mjs"), "--check"],
                   cwd=REPO, check=True)
    subprocess.run([sys.executable, str(ROOT / "upstream/check.py")], cwd=REPO, check=True)
    return json.loads(subprocess.check_output(
        ["node", str(ROOT / "scripts/reference.mjs")], cwd=REPO, text=True))


def sources(reference, translations):
    ir = read(V3 / "generated/ir.json")
    registry = read(V3 / "generated/manifest.json")
    if ir["protocolVersion"] != registry["protocolVersion"]:
        raise ValueError("IR and manifest versions disagree")
    entries = {}

    def add(kind, key, **extra):
        identifier = f"{kind}:{key}"
        if identifier in entries:
            raise ValueError(f"duplicate inventory entry {identifier}")
        entries[identifier] = extra

    for route in ir["routes"]:
        add("http", route["id"], method=route["method"], path=route["path"])
    for proc in ir["procedures"]:
        add("procedure", proc["name"], scope=proc["scope"])
    for key, prefix in [("clientMessages", "ws-client"), ("serverMessages", "ws-server"),
                        ("replayableEventTypes", "event"), ("runtimeEventTypes", "runtime")]:
        values = registry["webSocket"][key]
        if key in ir["webSocket"] and set(values) != set(ir["webSocket"][key]):
            raise ValueError(f"socket drift in {key}")
        for value in values:
            add(prefix, value)
    for folder in ("views", "components"):
        for path in sorted((RENDERER / folder).iterdir()):
            if path.is_dir() or (path.suffix == ".tsx" and ".test." not in path.name):
                add("view" if folder == "views" else "component", path.stem,
                    source=path.relative_to(REPO).as_posix())
    for name in find_commands():
        add("shortcut", name)
    catalog = (RENDERER / "components/newsLine/featureCatalog.ts").read_text()
    for feature in re.findall(r'^\s*id: "([^"]+)",', catalog, re.M):
        add("discovery", feature)
    for feature in re.findall(r'^\s*"((?:settings|sidebar|mcp):[^"]+)":', catalog, re.M):
        add("catalog", feature)
    for locale, info in translations["locales"].items():
        add("locale", locale, **info)
    for module in reference["modules"]:
        path = module["source"]
        kind = "shell" if path.startswith("src/main/") else "pwa" if "/pwa/" in path else "client"
        add(kind, path, **module)
    for fixture in sorted((V3 / "fixtures").glob("*.json")):
        add("fixture", fixture.stem, digest=digest(fixture))
    for path in sorted((V3 / "fixtures/tls-pin").glob("*.p12")):
        add("certificate", path.stem, digest=digest(path))
    return ir, entries


THEME_LITERAL = re.compile(
    r"(?i)\b0x[\da-f_]{6,8}(?:u32)?\b|#[\da-f]{3,8}\b|\boklcha?\s*\("
    r"|\b(?:ui\.Color\.srgb|(?:poraui|hero)\.core\.rgba32|protocol\.rgb)\s*\(\s*\d"
)
# Each PoraUI primitive has one adapter module. Pages draw through those.
ADAPTERS = (
    ({"panels.blood", "modals.blood"}, r"popover|hover_card|modal|alert_dialog|drawer",
     "raw overlay in {}, use the shared panel adapters"),
    ({"icon_controls.blood", "icon_paths.blood"}, r"(?:pora|hero)_icon(?:_rotated)?|paint_icon(?:_rotated)?",
     "raw icon in {}, use draw_icon or draw_lucide for current geometry and stroke alpha"),
    ({"button_controls.blood"}, r"button|pressable",
     "raw button in {}, use the shared app_button adapter"),
    ({"controls.blood", "field_controls.blood"}, r"input|search_field|checkbox|switch|select",
     "raw form control in {}, use the shared control adapter"),
)
HERO_ADAPTERS = {"dialog_controls.blood", "appearance_theme.blood", "empty_states.blood", "inline_alerts.blood",
                 *(name for names, _, _ in ADAPTERS for name in names)}


UNAUDITED_CRYPTO = re.compile(r"\bstd\.crypto\b|\bpkg/(?:tls|bls|jwt|kzg|merkle|secp256k1)\b")


def audit_unaudited_crypto(code, label):
    for line, text in enumerate(code.splitlines(), 1):
        shown = text.partition("//")[0]
        if UNAUDITED_CRYPTO.search(shown):
            yield f"unaudited Blood crypto/TLS reference in {label}:{line}"


def audit_ui_tokens(name, code, label):
    for line, text in enumerate(code.splitlines(), 1):
        shown = text.partition("//")[0]
        if THEME_LITERAL.search(shown):
            yield f"hand-set theme color in {label}:{line}, use the generated CSS role"
        for names, calls, message in ADAPTERS:
            if name not in names and re.search(rf"\b(?:poraui|hero)\.(?:{calls})\s*\(", shown):
                yield message.format(f"{label}:{line}")
        if re.search(r"UPSTREAM\(bloodheroui/", text) and name not in HERO_ADAPTERS:
            yield f"move the HeroUI workaround at {label}:{line} to a shared adapter"


def audit_packages(providers):
    findings = libraries.audit(ROOT)
    literals = "|".join(re.escape(name) for name in sorted(providers, key=len, reverse=True))
    for path in sorted(ROOT.rglob("*")):
        if path.is_symlink():
            findings.append(f"symlink in Blood checkout: {path.name}")
            continue
        relative = path.relative_to(ROOT)
        if relative.parts[0] not in {"packages", "libs"} or path.suffix not in {".blood", ".c", ".h", ".js"}:
            continue
        pkg = relative.parts[1]
        code = path.read_text(encoding="utf-8")
        label = path.relative_to(ROOT).as_posix()
        if "ui.desktop" in code or "ui.inbox.darwin" in code:
            findings.append(f"unsupported UI dependency: {label}")
        if pkg in {"protocol", "state", "ui_app"} and not path.name.endswith("_tests.blood"):
            if path.name == "package.blood" and not re.search(r"^\s*caps:\s*\[\]", code, re.M):
                findings.append(f"portable package must declare caps: [] in {label}")
            if re.search(r"\b(?:extern\s+service|std\.(?:os|sys|ffi|Unsafe)\b|shell_desktop|transport_native)", code):
                findings.append(f"OS dependency in portable code: {label}")
        if pkg == "ui_app" and not path.name.endswith("_tests.blood"):
            findings.extend(audit_ui_tokens(path.name, code, label))
        if path.suffix == ".blood":
            findings.extend(audit_unaudited_crypto(code, label))
        for n, line in enumerate(code.splitlines(), 1):
            # The cursor key is the protocol's paging and terminal position.
            clean = re.sub(r'(\b(?:field|opt_field|opt_u64|u64_or|get_view|str_or)\()"cursor"', r'\1""', line)
            clean = re.sub(r'\\"cursor\\"\s*:', '""' + ":", clean)
            # LaTeX Greek letters \Pi (U+03A0) and \pi (U+03C0) in Miramath's symbol table.
            if label == "libs/miramath/core/symbols_data.blood":
                clean = re.sub(r'"[Pp]i"(\s*=>\s*symbol\((?:928|960)\b)', r'""\1', clean)
            if re.search(rf"(?i)([\"'\x60])(?:{literals})\1", clean):
                findings.append(f"provider literal in {label}:{n}")
            if re.search(r"\bkind\s*(?:==|!=|===|!==)\s*['\"]", clean) and re.search(
                    rf"(?i)\b(?:{literals})\b", clean):
                findings.append(f"provider branch in {label}:{n}")
    return findings


def proof_file(path):
    target = ROOT / path
    if not target.is_file() or not target.resolve().is_relative_to(ROOT):
        raise ValueError(f"missing proof file {path}")
    return target.read_text(encoding="utf-8")


def proof_index(proofs, entries, suites):
    features, tests = {}, {}
    for name, proof in proofs.items():
        implementations, checks = proof["implementation"], proof["checks"]
        if not implementations or not checks:
            raise ValueError(f"missing evidence for {name}")
        for source in implementations:
            if not source.startswith(("packages/", "libs/", "scripts/")) or "_tests." in source or not proof_file(source).strip():
                raise ValueError(f"implementation missing in {name}")
        for target in checks:
            file, separator, anchor = target.partition("#")
            text = proof_file(file)
            if not separator or not anchor or anchor not in text:
                raise ValueError(f"test anchor missing in {target}")
            if file.endswith("_tests.blood"):
                # Guarded property tests declare input parameters after their title.
                declared = re.search(r'^test "' + re.escape(anchor) + r'(?:\\[^\n]|[^"\\\n])*"\s*(?:\([^(){}\n]+\)\s*)?\{(.*?)^\}',
                                     text, re.S | re.M)
                if not declared or "assert " not in declared[1]:
                    raise ValueError(f"no guarded assertions at {target}")
            elif not file.startswith("tests/") or ("assert" not in text and "fail Check" not in text):
                raise ValueError(f"test assertions missing at {target}")
        for feature in proof.get("features", []):
            if feature not in entries:
                raise ValueError(f"{name} names unknown feature {feature}")
            if feature.startswith(("fixture:", "certificate:")):
                if proof.get("inputHash") != entries[feature]["digest"]:
                    raise ValueError(f"re-review changed fixture {feature}")
                if feature.startswith("fixture:") and proof["complete"] is True:
                    if not any(path.split("#")[0].endswith("_tests.blood") for path in checks):
                        raise ValueError(f"{feature} requires a guarded Blood test")
            features.setdefault(feature, []).append(name)
        for source, mapping in proof.get("suites", {}).items():
            suite = suites[source]
            if suite["digest"] != mapping["digest"]:
                raise ValueError(f"re-review changed reference suite {source}")
            covered = tests.setdefault(source, {})
            for ordinal in mapping["cases"]:
                if not 1 <= ordinal <= len(suite["cases"]):
                    raise ValueError(f"{name}: unknown test case {source}#{ordinal}")
                covered.setdefault(str(ordinal), []).append(name)
    return features, tests


def domain(source):
    parts = source.split("/")
    if parts[0] == "protocol":
        return "protocol/remote/v3"
    depth = 4 if parts[2] in {"views","components","state","actions"} else 3
    return "/".join(parts[:min(depth, len(parts)-1)])


def audit_ui_coverage(features, suites):
    """A complete proof for one primitive cannot certify its whole renderer folder."""
    pending = [row["source"] for row in suites if row["status"] != "verified"]
    for row in features:
        if row["status"] != "verified" or not row["id"].startswith(("component:", "view:")):
            continue
        path = row["source"]
        if path.endswith(".tsx"):
            stem = path[:-4]
            missing = [suite for suite in pending if suite in (stem + ".test.ts", stem + ".test.tsx")]
        else:
            missing = [suite for suite in pending if suite.startswith(path + "/")]
        if missing:
            yield f"{row['id']} claims parity with {len(missing)} pending suites including {missing[0]}"


def audit_reachability(proofs):
    """A module that no client can reach cannot complete a behavior on its own."""
    for name, stale, every in reachability.coverage(proofs):
        if every:
            yield f"{name} is complete but no client reaches {stale[0]}"


def build():
    reference = domains()
    translations = catalogs.export()
    ir, entries = sources(reference, translations)
    suites = {row["source"]: row for row in reference["suites"]}
    proofs = read(EVIDENCE)
    feature_proof, test_proof = proof_index(proofs, entries, suites)
    feature_rows = []
    for identifier, metadata in sorted(entries.items()):
        names = sorted(feature_proof.get(identifier, []))
        complete = any(proofs[key].get("complete") is True for key in names)
        feature_rows.append({"id": identifier, **metadata,
                             "status": "verified" if complete else "partial" if names else "planned",
                             "proofs": names})
    test_rows = []
    for path, suite in sorted(suites.items()):
        coverage = test_proof.get(path, {})
        done = sum(any(proofs[p].get("complete") is True for p in group) for group in coverage.values())
        if not suite["cases"]:
            raise ValueError(f"missing behavioral declarations for {path}")
        test_rows.append({"source": path, "domain": domain(path), "digest": suite["digest"],
                          "cases": suite["cases"], "mapped": coverage, "verifiedCases": done,
                          "status": "verified" if done == len(suite["cases"]) else "partial" if coverage else "planned"})
    counts = dict(sorted(Counter(row["id"].partition(":")[0] for row in feature_rows).items()))
    feature_doc = {"formatVersion": 1, "protocolVersion": ir["protocolVersion"],
                   "sourceHash": ir["sourceHash"], "inventory": counts, "features": feature_rows}
    test_doc = {"formatVersion": 1, "inventory": {
        "renderer": sum(p.startswith("src/renderer/") for p in suites),
        "main": sum(p.startswith("src/main/") for p in suites),
        "protocol": sum(p.startswith("protocol/") for p in suites),
        "declarations": sum(len(row["cases"]) for row in test_rows),
    }, "suites": test_rows}
    findings = audit_packages(reference["providers"])
    findings.extend(audit_reachability(proofs))
    findings.extend(audit_ui_coverage(feature_rows, test_rows))
    return feature_doc, test_doc, findings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="refresh both inventories before checking coverage")
    args = parser.parse_args()
    features, tests, findings = build()
    for path, doc in ((FEATURES, features), (TESTS, tests)):
        if args.write:
            path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if not path.exists() or read(path) != doc:
            findings.append(f"stale inventory: {path.name}")
    rows = features["features"]
    suites = tests["suites"]
    findings.extend(kit_gate.verify_receipt())
    for title, subset in (("features", rows), ("suites", suites),
                          ("JSON fixtures", [r for r in rows if r["id"].startswith("fixture:")]),
                          ("TLS certificates", [r for r in rows if r["id"].startswith("certificate:")])):
        verified = sum(r["status"] == "verified" for r in subset)
        partial = sum(r["status"] == "partial" for r in subset)
        print(f"{title} {verified}/{len(subset)} verified, {partial} partial")
        if not subset or verified != len(subset):
            findings.append(f"incomplete {title}")
    print(f"test declarations {sum(r['verifiedCases'] for r in suites)}/{tests['inventory']['declarations']}")
    print(f"locales {features['inventory']['locale']} × {read(catalogs.SUMMARY)['keys']} keys")
    for item in findings:
        print(item, file=sys.stderr)
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
