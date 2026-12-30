"""Enforce extraction boundaries before checking application coverage."""
from __future__ import annotations

from pathlib import Path
import re

NAMES = frozenset("""
poradiff miramath poracron poraintl strumdown poradrag koralist poraedit
novatext taktnum vidalens maskaglob kodaqr poraicons
""".split())
PRODUCT_PACKAGES = ("protocol", "state", "ui_app", "shell_desktop", "app_web", "transport_native")


def _without_comments(code: str) -> str:
    # Preserve URL strings and quoted names while ignoring commented-out declarations.
    return re.sub(r'"(?:\\.|[^"\\])*"|//[^\n]*',
                  lambda m: "" if m[0].startswith("//") else m[0], code)


def _missing_docs(text: str):
    lines = text.splitlines()
    for i, line in enumerate(lines):
        match = re.match(r"^pub\s+(?:struct|fn|enum|const|type|trait)\s+(\S+)", line)
        if match:
            start = i - 1
            while start >= 0 and lines[start].startswith("@"):
                start -= 1
            if start < 0 or not lines[start].startswith("/// ") or not lines[start][4:].strip():
                yield match[1]


def _dependencies(spec: str) -> set[str]:
    return set(re.findall(r'\bDep\s*\{[^}]*?\bname\s*:\s*"([^"]+)"', spec))


def audit(root: Path) -> list[str]:
    findings = []
    libraries = root / "libs"
    if not libraries.is_dir():
        return findings
    members = (root / "workspace.blood").read_text(encoding="utf-8")
    members = _without_comments(members)
    product = "|".join(PRODUCT_PACKAGES)
    for folder in sorted(libraries.iterdir()):
        if not folder.is_dir() or folder.is_symlink():
            continue
        name = folder.name
        if name not in NAMES:
            findings.append(f"unknown standalone library {name}")
        # UPSTREAM(blood/workspace-pattern): Validate that every core and UI package has an explicit member pattern.
        # v0.0.25 only expands a final wildcard. A wildcard at two
        # levels alone silently yields a workspace with no nested tests.
        if f'"libs/{name}/*"' not in members:
            findings.append(f"undiscovered library {name} in workspace.blood")
        for extra in sorted(folder.glob("*/package.blood")):
            if extra.parent.name not in {"core", "ui"}:
                findings.append(f"unexpected standalone package in {extra.parent.relative_to(root)}")
        if not (folder / "README.md").is_file() or not (folder / "README.md").read_text().strip():
            findings.append(f"missing standalone documentation for {name}")
        layers = ["core"] if name == "maskaglob" else ["core", "ui"]
        if name == "maskaglob" and (folder / "ui").exists():
            findings.append("maskaglob must remain core only")
        for layer in layers:
            directory = folder / layer
            expected = name if layer == "core" else f"{name}.ui"
            manifest = directory / "package.blood"
            if not manifest.is_file():
                findings.append(f"missing {expected} manifest")
                continue
            spec = _without_comments(manifest.read_text(encoding="utf-8"))
            code = spec.split("deps:", 1)[0]
            if not re.search(r'\bname:\s*"' + re.escape(expected) + r'"', code):
                findings.append(f"package identity mismatch for {expected}")
            if not re.search(r"^\s*caps:\s*\[\s*\]", code, re.M):
                findings.append(f"{expected} must be capability-free")
            dependencies = _dependencies(spec)
            if any(dep.split(".")[0] in PRODUCT_PACKAGES for dep in dependencies) or re.search(r'\.\./(?:\.\./)*packages/', spec):
                findings.append(f"application dependency in {expected}")
            if layer == "core":
                if any(dep.split(".")[0] in {"ui", "poraui", "hero"} or dep.endswith(".ui") for dep in dependencies):
                    findings.append(f"presentation dependency in {expected}")
                if re.search(r"\b(?:c_sources|frameworks|libs|c_flags)\s*:", spec):
                    findings.append(f"foreign import in {expected}")
            elif not {name, "ui", "poraui"}.issubset(dependencies):
                findings.append(f"missing core, UI or PoraUI dependency in {expected}")
            tests = implementations = 0
            for source in sorted(directory.rglob("*.blood")):
                if source == manifest or source.is_symlink():
                    continue
                text = source.read_text(encoding="utf-8")
                relative = source.relative_to(root)
                if not re.search(r"^namespace\s+" + re.escape(expected) + r"\s*$", text, re.M):
                    findings.append(f"incorrect namespace in {relative}")
                if re.search(r"\bporacode\b", text, re.I):
                    findings.append(f"product-specific source in {relative}")
                # Package imports in Blood are qualified names. Exclude
                # doc comments, ordinary strings and shadowing field names.
                clean = re.sub(r'"(?:\\.|[^"\\\n])*"|//[^\n]*', "", text)
                forbidden = product + (r"|ui|poraui|hero" if layer == "core" else "")
                if re.search(r"\b(?:extern\s+service|std\.(?:sys|os|ffi|Unsafe)\b)", clean):
                    findings.append(f"OS or foreign service in {relative}")
                if re.search(r"(?<![\w.])(?:" + forbidden + r")\.[A-Z]\w*", clean):
                    findings.append(f"non-portable reference in {relative}")
                if source.name.endswith("_tests.blood"):
                    tests += bool(re.search(r'^test\s+"', text, re.M) and "assert " in text)
                else:
                    for symbol in _missing_docs(text):
                        findings.append(f"undocumented public API {symbol} in {relative}")
                    implementations += bool(re.search(r"^pub (?:struct|fn|enum) ", text, re.M))
            if not tests or not implementations:
                findings.append(f"missing implementation or guarded tests in {expected}")
    return findings
