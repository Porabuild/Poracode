#!/usr/bin/env python3
"""Generate the shared Lucide supplement and project icon id lookup."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET

import build
import hero_runtime

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "packages/ui_app/glyphs.blood"
CATALOG = ROOT / "packages/protocol/project_icons_generated.blood"
COMPILER = "bindings/blood/scripts/sync_lucide.py"
SOURCE_SHA = "2586582d296f801d908e78b3595b09782bb0cfefee1ed40fb74acd2edf710324"
# Native workflow glyph and smooth quadratic reference used by the shared icon strip.
RETAIN = ("ShieldPlus", "Waves")


def pinned(checkout, path):
    if not checkout:
        try:
            return hero_runtime.read(build.CACHE, path)
        except FileNotFoundError:
            # Worktrees can share one source checkout and keep private package caches.
            common = subprocess.check_output(
                ["git", "-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"],
                text=True).strip()
            checkout = Path(common).parent.parent / "PoraUI"
            if not (checkout / ".git").exists():
                raise
    return subprocess.check_output(["git", "--no-replace-objects", "-C", checkout, "show",
                                    f"{hero_runtime.revision()}:{path}"])


def load_compiler(checkout=None):
    original = pinned(checkout, COMPILER)
    if hashlib.sha256(original).hexdigest() != SOURCE_SHA:
        raise ValueError("Review the pinned PoraUI SVG compiler before regenerating")
    # UPSTREAM(bloodheroui/smooth-quadratic): compile Flame and Waves with the reviewed T/t extension in a temporary directory.
    patch = ROOT / "upstream/bloodheroui/018-smooth-quadratic.patch"
    with tempfile.TemporaryDirectory(prefix="blood-lucide-") as home:
        target = Path(home) / "scripts/sync_lucide.py"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(original)
        subprocess.run(["git", "apply", "--whitespace=error", str(patch)], cwd=home, check=True)
        functions = {"__file__": str(target), "__name__": "lucide"}
        exec(compile(target.read_bytes(), str(target), "exec"), functions)
    return functions


def inventory(checkout=None):
    hero = pinned(checkout, "bindings/blood/packages/theme/icons.blood").decode()
    streams = dict(re.findall(r'^\s*\.(\w+) => emit\(r#"(.*?)"#\)', hero, re.M))
    count = re.search(r"pub const ICON_COUNT: u64 = (\d+)", hero)
    if not count or len(streams) != int(count[1]):
        raise ValueError("Review PoraUI's icon table format")
    data = json.loads(subprocess.check_output(
        ["node", str(ROOT / "scripts/lucide-index.mjs")],
        input=json.dumps([*streams, *RETAIN]).encode(), cwd=ROOT.parent))
    return streams, data


def compile_path(compiler, svg):
    root = ET.fromstring(svg)
    if root.get("viewBox") != "0 0 24 24" or root.get("stroke-width") != "2":
        raise ValueError("Expected standard Lucide stroke geometry")
    parts = [op + "".join(compiler["encode"](value) for value in args)
             for child in root for op, args in compiler["geometry"](child)]
    if not parts or len(parts) > 256:
        raise ValueError("Invalid Lucide stroke budget")
    return "".join(parts)


# UPSTREAM(bloodheroui/lucide-controls): Supply missing renderer geometries by their installed identity.
def index_table(checkout=None):
    hero, data = inventory(checkout)
    compiler = load_compiler(checkout)
    entries = {item["name"]: item for item in data["entries"]}
    required = sorted(set(data["requested"]) | set(RETAIN))
    if not required or not data["projects"]:
        raise ValueError("Empty renderer catalog")
    custom, symbols, overrides = {}, {}, {}
    for symbol in required:
        if not re.fullmatch(r"[A-Z][A-Za-z0-9]*", symbol):
            raise ValueError(f"Unexpected Lucide export {symbol}")
        record = entries[symbol]
        owner = record["common"]
        packed = compile_path(compiler, record["svg"])
        if owner != symbol and packed != compile_path(compiler, entries[owner]["svg"]):
            raise ValueError(f"Alias {symbol} no longer matches {owner}")
        if owner in hero and hero[owner] == packed:
            symbols[symbol] = f".Builtin(.{owner})"
        else:
            if owner in hero:
                overrides[owner] = owner
            custom[owner] = packed
            symbols[symbol] = f".Extra(.{owner})"
        for alias in (owner, record["canonical"]):
            if symbols.setdefault(alias, symbols[symbol]) != symbols[symbol]:
                raise ValueError(f"Ambiguous Lucide alias {alias}")
    projects = {p["id"]: symbols[p["name"]] for p in data["projects"]}
    if len(projects) != len(data["projects"]):
        raise ValueError("Duplicate project icon id")
    return data, dict(sorted(custom.items())), symbols, projects, overrides


def lookup(lines, symbols):
    groups = {}
    for name, value in sorted(symbols.items()):
        groups.setdefault(value, []).append(json.dumps(name))
    for value, names in groups.items():
        lines.append("        " + " | ".join(names) + "=>.Some(" + value + ")")
    lines.extend(["        _=>.None", "    }", "}", ""])


def source(data, custom, symbols, projects, overrides):
    lines = [
        f"// Generated by blood/scripts/icons.py from lucide-react {data['version']}. See LUCIDE-LICENSE.txt.",
        "// Only missing and version-different geometry is stored here. All other paths come from hero.theme.",
        "namespace ui_app", "", "@derive(Copy, Eq)", "pub enum Glyph {",
        *("    " + name for name in custom), "}", "",
        f"pub const GLYPH_COUNT:u64={len(custom)}",
        f"pub const PROJECT_GLYPH_COUNT:u64={len(projects)}",
        f"pub const IMPORTED_ICON_COUNT:u64={len(data['requested'])}", "",
        "@derive(Copy, Eq)",
        "pub enum Lucide { Builtin {icon:poraui.theme.IconName}, Extra {icon:Glyph} }", "",
        "/// Resolve exported control names and their aliases. Use project_glyph for stored project marks.",
        "pub fn Lucide.parse(name:str) -> Option<Lucide> {", "    match name {",
    ]
    # The desktop and web controls use named exports. Picker-only symbols
    # are addressed by their namespaced storage keys, never bare data ids.
    used = {symbols[name] for name in (*data["ui"], *RETAIN)}
    lookup(lines, {name: glyph for name, glyph in symbols.items() if glyph in used})
    lines.extend(["/// Stored project ids are not necessarily the kebab-case form of the component name.",
                  "pub fn project_glyph(id:str) -> Option<Lucide> {",
                  '    if id.starts_with("lucide:") {return stored_project_glyph(id)}',
                  '    stored_project_glyph("lucide:$id")', "}", "",
                  "priv fn stored_project_glyph(key:str) -> Option<Lucide> {", "    match key {"])
    lookup(lines, {"lucide:" + key: glyph for key, glyph in projects.items()})
    lines.extend(["/// Additional source art for the compact pull request badges.",
                  "fn badge_svg(glyph:Glyph) -> str {","    match glyph {"])
    for record in data["entries"]:
        if record["name"] in ("GitPullRequestClosed","GitPullRequestDraft") and record["name"] in custom:
            lines.append(f'        .{record["name"]}=>r#"{record["svg"]}"#')
    lines.extend(['        _=>""',"    }","}",""])
    lines.extend(["/// Resolve an updated geometry only if the installed kit has an older drawing.",
                  "fn glyph_update(icon:poraui.theme.IconName) -> Option<Glyph> {", "    match icon {"])
    for name in sorted(overrides):
        lines.append("        ." + name + "=>.Some(." + name + ")")
    lines.extend(["        _=>.None", "    }", "}", "",
                  "pub fn Glyph.at(index:u64) -> Option<Glyph> {", "    match index {"])
    lines.extend(f"        {i}=>.Some(.{name})" for i, name in enumerate(custom))
    lines.extend(["        _=>.None", "    }", "}", "",
                  "/// Borrow the same compact absolute coordinate stream as hero.theme.",
                  "fn Glyph.with_path(symbol:Glyph,emit:(str)->()) {", "    match symbol {"])
    for name, path in custom.items():
        lines.append(f'        .{name}=>emit(r#"{path}"#)')
    lines.extend(["    }", "}", "",
                  "/// Stroke widths are in the authored 24-unit Lucide view box.",
                  "pub fn glyph(mut v:ui.View<Msg>,key:str,symbol:Glyph,side:f32,tint:poraui.core.RgbaColor,stroke_width:f32=2.0) {",
                  '    draw_lucide(mut v,key,.Extra(symbol),side,tint,"",stroke_width)', "}", ""])
    return "\n".join(lines)


def catalog(data):
    lines = ["namespace protocol", "",
             "// Generated by blood/scripts/icons.py from src/renderer/utils/projectIcons.ts.",
             f"pub const PROJECT_ICON_COUNT:u64={len(data['projects'])}", "",
             "/// Source order is also the keyboard traversal and first search hit order.",
             "pub fn project_icon_at(index:u64) -> Option<ProjectCatalogIcon> {",
             "    match index {"]
    for i, row in enumerate(data["projects"]):
        term = " ".join([row["id"], *row["keywords"]]).lower()
        fields = {"key": "lucide:" + row["id"], "category": row["category"],
                  "terms": term, "keywords": ", ".join(row["keywords"])}
        if any(any(c in value for c in ("$", "\\", '"', "\n", "\r")) for value in fields.values()):
            raise ValueError(f"Unescaped project icon metadata at row {i}")
        props = ", ".join(f"{key}:" + json.dumps(value, ensure_ascii=False) for key,value in fields.items())
        lines.append(f"        {i}=>.Some(ProjectCatalogIcon {{ {props} }})")
    lines += ["        _=>.None", "    }", "}", ""]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hero-root", type=Path, help="Local repo containing the exact pinned commit")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write", action="store_true")
    mode.add_argument("--check", action="store_true")
    args = parser.parse_args()
    table = index_table(args.hero_root)
    data, custom, symbols, projects, overrides = table
    expected = source(*table)
    picker = catalog(data)
    if args.write:
        OUT.write_text(expected)
        CATALOG.write_text(picker)
    if not CATALOG.is_file() or picker != CATALOG.read_text():
        raise SystemExit("Project icon catalog drift. Run python3 blood/scripts/icons.py --write")
    if expected != OUT.read_text():
        raise SystemExit("Lucide geometry drift. Run python3 blood/scripts/icons.py --write")
    print(f"Lucide {data['version']} · {len(data['requested'])} imports, {len(projects)} project ids, "
          f"{len(custom)} supplements incl {len(overrides)} upstream revisions")


if __name__ == "__main__":
    main()
