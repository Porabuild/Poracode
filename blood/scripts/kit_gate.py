#!/usr/bin/env python3
"""Verify complete, unmasked kit runs separately from individual iterations."""

from __future__ import annotations

import json
from collections import Counter
from hashlib import sha256
from pathlib import Path
import struct
import sys

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT.parent / "tmp/pr-shots/blood-kit"
SCENES = ("kit-tokens", "kit-buttons", "kit-inputs", "kit-surfaces", "kit-overlays", "kit-chrome")
CONTEXTS = {
    "electron": ("1280x800", 2, ("metal",)),
    "desktop-pwa": ("1280x800", 2, ("webgpu", "canvas")),
    "mobile-pwa": ("390x844", 3, ("webgpu", "canvas")),
}
GEOMETRY = ("missing_count", "extra_count", "shifted_count", "missing_ctrl_count",
            "extra_ctrl_count", "text_mismatch_count", "bbox_shift_count")
COLORS = ("BG_DRIFT", "TOKEN_DRIFT", "EXTRA_TOKEN", "CONTROL_BG_DRIFT",
          "CONTROL_FG_DRIFT", "CONTROL_BORDER_DRIFT")
STATES = {"HOVER_LIVENESS", "HOVER_NO_SIBLING_SHIFT", "PRESS_LIVENESS",
          "PRESS_DISTINCT_FROM_HOVER", "KEYBOARD_FOCUS_VISIBLE",
          "MOUSE_FOCUS_RING_LEAK", "DISABLED_SILENCE"}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def dimensions(file):
    with file.open("rb") as source:
        header = source.read(24)
    require(header[:8] == b"\x89PNG\r\n\x1a\n" and header[12:16] == b"IHDR", "invalid PNG")
    return struct.unpack(">II", header[16:24])


def original_response(scene, label, failures):
    """Literal only. A source interaction finding can never stand in for a candidate result."""
    same_press = {"PRESS_DISTINCT_FROM_HOVER"}
    if scene == "kit-buttons" and label == "Commit options" and failures == same_press:
        return "grouped-trigger-identical-press", ("hover","pressed")
    if scene == "kit-overlays":
        if label == "Close" and failures == {"HOVER_LIVENESS"}:
            return "compact-close-identical-hover", ("rest","hover")
        if label in {"Alpha","Beta","Gamma"} and failures == {"PRESS_DISTINCT_FROM_HOVER","DISABLED_SILENCE"}:
            return "compact-disabled-sheet-hover", ("hover","pressed")
    if scene=="kit-chrome" and label in {"context-normal","context-unknown","context-expanded"} and failures=={
        "HOVER_LIVENESS","PRESS_LIVENESS","PRESS_DISTINCT_FROM_HOVER"
    }:
        return "indicator-identical-hover-and-press", ("rest","hover","pressed")
    if scene == "kit-inputs":
        if label == "Enable alerts" and failures == same_press:
            return "switch-identical-press", ("hover","pressed")
        if label == "Collapsed" and failures == {"HOVER_LIVENESS"}:
            return "select-identical-hover", ("rest","hover")
        if label in {"Name", "Search repositories", "Description", "Include changes", "Collapsed"} and failures == {
            "HOVER_LIVENESS", "PRESS_LIVENESS", "PRESS_DISTINCT_FROM_HOVER"
        }:
            return "form-identical-hover-and-press", ("rest","hover","pressed")
    raise ValueError(f"unrecognized reference finding on {label}: {sorted(failures)}")


def verify_unchanged_response(folder, scene, label, failures, record, rest):
    require(record["source"] == "ref", "reference evidence cannot excuse the candidate")
    name, states = original_response(scene, label, failures)
    require(record["referenceIssue"] == name, f"wrong source diagnostic on {label}")
    if scene=="kit-chrome":
        require("indicators" in folder.parts and name=="indicator-identical-hover-and-press",
                "misplaced source indicator diagnostic")
        proof=read(folder/"focus-owner.json")
        require(proof["active"]["label"]==("Hide" if label=="context-expanded" else "Show")+" context usage details",
                "wrong focused indicator")
    if scene == "kit-overlays":
        require("mobile-pwa" in folder.parts, "unexpected desktop diagnostic")
        if name == "compact-disabled-sheet-hover":
            require("menu" in folder.parts, "unexpected source menu")
            proof=read(folder / "sheet-hover.json")
            require(proof["label"]==label and proof["opacity"]==0.45 and
                    proof["disabled"] and proof["hover"] and proof["isSheet"] and not proof["focusable"],
                    "sheet button was enabled")
            check=next(c for c in read(folder/"states-summary.json")["checks"] if c["check"]=="DISABLED_SILENCE")
            require(check["inside_px"]>0 and check["outside_px"]==check["ring_px"]==0,
                    "source sheet hover escaped the disabled row")
            require((folder/"disabled-click.png").read_bytes()==(folder/"disabled-hover.png").read_bytes(),
                    "source disabled click activated the row")
        else:
            require("main" in folder.parts, "unexpected source close owner")
    files = [folder / f"{state}.png" for state in states]
    # The reference viewport is mounted once for the unmodified rest state.
    if "rest" in states:
        files[0] = rest
    require(all(dimensions(file) == dimensions(files[0]) for file in files), label)
    require(len({file.read_bytes() for file in files}) == 1, f"source changed on {label}")


def verify_selection(directory):
    choices = read(directory / "open.json")
    selected = read(directory / "click-after.json")
    require((directory / "open.png").is_file(), "missing open select capture")
    require(sum(c["label"] == "Expanded" and c["role"] in ("button","option") for c in choices) == 1,
            "select option absent or duplicated")
    require(sum(c["label"] == "Expanded" and c["role"] == "button" for c in selected) == 1 and
            not any(c["label"] == "Collapsed" for c in selected), "select did not commit or close")


def check_ink(ink):
    require(ink["distinct"] and ink["equalInk"], "lost stroke weight or doubled alpha")
    require(0 <= ink["colorDelta"] <= 1 and 0 <= ink["maxWidthError"] <= 0.5, "icon width or color")
    for side in ("reference", "blood"):
        actual = ink[side]
        widths = actual["widths"]
        require(len(widths) == 6 and all(0 < a < b for a,b in zip(widths,widths[1:])), "collapsed stroke weights")
        center = actual["center"]
        require(len(center) == 3 and len(actual["arms"]) == 4 and
                all(len(arm) == 3 and max(abs(a-b) for a,b in zip(arm,center)) <= 1
                    for arm in actual["arms"]), "overdraw at icon intersection")


def verified_edge(report, key, iou):
    # This never permits a red strict, state, control, token or RGB check.
    require(iou >= 0.996 and report["key"] == key and report["profile"] == "render-tolerant" and
            report["box"]["kind"] == "EXTRA" and report["box"]["w"] == 1 and
            report == read(ROOT / "tests/kit/reviewed-edge.json"), "unreviewed raster finding")


def layout_owners(spec, surface):
    entries=spec if isinstance(spec,list) else spec["compact" if surface=="mobile-pwa" else "desktop"]
    require(isinstance(entries,list),"missing layout controls")
    pairs=[(e,e) if isinstance(e,str) else (e["name"],e["label"]) for e in entries]
    ids=[name.lower().replace(" ","-") for name,_ in pairs]
    require(len(ids)==len(set(ids)) and all(i and i[0].isalnum() and
            all(ch.isalnum() or ch in ".-" for ch in i) for i in ids),"colliding state owners")
    return pairs


def verify_pair(folder, expected, scale, targets):
    gate = read(folder / "gate.json")
    pairs=layout_owners(targets,gate["surface"])
    targets=[name for name,_ in pairs]
    require(gate["colorExit"] == gate["strictExit"] == 0, "red paired gate")
    edge = gate.get("reviewedEdge")
    if edge:
        verified_edge(edge,folder.relative_to(OUT).as_posix(),gate["iou"])
        require(gate["visualExit"]==2 and scale==3 and
                edge["reference"]==sha256((folder/"reference.png").read_bytes()).hexdigest() and
                edge["candidate"]==sha256((folder/"blood.png").read_bytes()).hexdigest(),
                "changed edge evidence")
    else:
        require(gate["visualExit"]==0,"red paired gate")
    require(gate["dpr"] == scale and (gate["width"]*scale, gate["height"]*scale) == expected, "wrong CSS size")
    for image in ("reference", "blood", "before"):
        require(dimensions(folder / f"{image}.png") == expected, "wrong screenshot scale")
    for name in ("reference", "blood"):
        tree = read(folder / f"{name}.json")
        require(isinstance(tree, list) and all(0 < c["w"] and 0 < c["h"] for c in tree), "invalid controls")
        for label,count in Counter(label for _,label in pairs).items():
            matches=[tuple(c[k] for k in ("x","y","w","h")) for c in tree if c["label"]==label]
            require(len(matches)==len(set(matches))==count,f"unmatched {label}")
    sheet = dimensions(folder / "comparison.png")
    require(sheet[0] >= 3 * expected[0] and sheet[1] >= expected[1], "missing full-resolution before/after sheet")
    for key in COLORS:
        require(gate["colorCounts"][key] == 0, key)
    tokens = read(folder / "uidiff/tokens-summary.json")
    require(tokens["status"] == "PASS" and not tokens["color_map"] and not tokens["control_findings"]
            and not tokens["findings"], "paired token drift")
    if targets:
        require(tokens["control_count"] >= len(targets), "control color sample missing")
    for profile in ("", "strict-ui", "render-tolerant"):
        directory = folder / "uidiff" / profile
        summary = read(directory / "summary.json")
        meta = read(directory / "uidiff.json")
        args, align, dpr, region = json.loads(meta["scope"])
        require(align == "viewport" and region is None and dpr == scale and
                summary["control_scale"] == scale and not summary["size_mismatch"] and
                not summary["cropped_to_content"] and summary["ignored_px"] == 0,
                "masked, rescaled or incomplete frame")
        require(summary["missing_count"] == summary["missing_ctrl_count"] ==
                summary["extra_ctrl_count"] == 0, "missing or extra")
        if edge and profile == "render-tolerant":
            found=[box for box in summary["boxes"] if box["kind"]=="EXTRA"]
            require(summary["extra_count"]==len(found)==1 and not summary["tree_findings"] and
                    not summary["shifted_count"] and all(found[0][k]==v for k,v in edge["box"].items()),"changed raster edge")
        else:
            require(summary["extra_count"]==0,"extra foreground")
        require((directory / "boxes.png").is_file(), "missing bounding box sheet")
        # uidiff emits no crop file when the complete comparison has zero regions.
        if not any(directory.glob("crops*.png")):
            require(summary["boxes"] == [] and all(summary[k] == 0 for k in (
                "missing_count","extra_count","shifted_count","changed_count")), "missing inspection crops")
        if profile == "strict-ui":
            require(args == ["--profile","strict-ui","--oklab-thresh","2.5"], "incorrect strict flags")
            require(all(summary[k] == 0 for k in GEOMETRY), "strict geometry")
            require(summary["fg_iou"] == gate["iou"] and summary["fg_iou"] >= 0.96, "foreground IoU")
        elif profile == "render-tolerant":
            require(summary["profile"] == profile, "missing tolerant pass")
        else:
            require("--strict" in args, "missing independent RGB pass")
    if gate["scene"] == "kit-chrome" and gate["variant"] == "icons":
        check_ink(read(folder / "icon-ink.json"))
    if gate["scene"] == "kit-tokens":
        swatches = read(folder / "swatch-report.json")
        require(len(swatches) == len({row["name"] for row in swatches}) == 36, "incomplete swatches")
        for row in swatches:
            require(len(row["reference"]) == len(row["candidate"]) == 3, "missing channels")
            require(max(abs(a-b) for a,b in zip(row["reference"],row["candidate"])) <= 1, row["name"])
    require(gate["stateExit"] == 0 and not gate["unknownReferenceFailure"], "interaction failure")
    if gate["scene"] == "kit-inputs":
        sources = ("electron",) if gate["surface"] == "electron" else ("react","wasm")
        require(gate["inputChecks"] == {s:"PASS" for s in sources}, "form editing or resize failure")
    expected_states = {(source,label) for source in ("ref","blood") for label in targets}
    observed = [(record["source"],record["label"]) for record in gate["states"]]
    require(len(observed) == len(expected_states) and set(observed) == expected_states, "incomplete state coverage")
    for source,label in observed:
        state = read(folder / "states" / source / label.lower().replace(" ","-") / "states-summary.json")
        checks = {c["check"]: c["status"] for c in state["checks"]}
        require(checks.keys() == STATES and len(state["checks"]) == len(STATES), label)
        directory = folder / "states" / source / label.lower().replace(" ","-")
        record = next(r for r in gate["states"] if r["source"] == source and r["label"] == label)
        failed = {k for k,v in checks.items() if v != "PASS"}
        require(record["passed"] == state["passed"] == len(STATES)-len(failed) and
                record["failed"] == [c["check"] for c in state["checks"] if c["status"] != "PASS"] and
                state["failed"] == len(failed), "state totals disagree")
        if gate["scene"] == "kit-overlays":
            dismissed = read(directory / "dismissed.json")
            restored = read(directory / "click-after.json")
            require([(c["role"],c["label"]) for c in dismissed] == [("button","Reopen")], "overlay did not dismiss")
            require(sum(c["label"]==label for c in restored)==1 and
                    all(c["label"]!="Reopen" for c in restored), "overlay did not reopen")
            require(dimensions(directory / "dismissed.png")==expected, "missing dismissal evidence")
        if gate["scene"] == "kit-inputs" and label == "Collapsed":
            verify_selection(directory)
        if source == "ref" and state["status"] == "FAIL":
            rest = folder / "states/ref" / targets[0].lower().replace(" ","-") / "rest.png"
            verify_unchanged_response(directory,gate["scene"],label,failed,record,rest)
        else:
            require(state["status"] == "PASS" and state["failed"] == 0 and state["passed"] == len(STATES), label)
            require(all(v == "PASS" for v in checks.values()), label)
        if gate["scene"] == "kit-buttons":
            inset = read(folder / "states" / source / label.lower().replace(" ","-") / "inset/states-summary.json")
            require(inset["status"] == "PASS" and inset["passed"] == 1, f"inset focus leak on {label}")
    return gate


def audit(scene_list=SCENES):
    registry = read(ROOT / "tests/kit/registry.json")
    errors = []
    total = 0
    for scene in scene_list:
        if scene not in registry:
            errors.append(f"{scene} is pending")
            continue
        variants = registry[scene]
        if not variants:
            errors.append(f"{scene} has no variants")
        for variant, targets in variants.items():
            for surface,(size,scale,backends) in CONTEXTS.items():
                expected = tuple(int(axis)*scale for axis in size.split("x"))
                for backend in backends:
                    for theme in ("dark","light"):
                        path = OUT / scene / variant / surface / theme / size / backend
                        try:
                            result = verify_pair(path, expected, scale, targets)
                            for key,value in dict(scene=scene, variant=variant, theme=theme,
                                                  surface=surface, backend=backend).items():
                                require(result[key] == value, f"mismatched {key}")
                            total += 1
                        except (OSError,ValueError,TypeError,KeyError,struct.error) as error:
                            errors.append(f"{path.relative_to(OUT)} {error}")
    return total,errors


def receipt_inputs():
    """Only inputs to the isolated kit, independent of host/session data."""
    files = [
        ROOT / "package.lock", ROOT / "workspace.blood",
        ROOT.parent / "package.json", ROOT.parent / "bun.lock",
        ROOT / "scripts/kit_build.py", ROOT / "scripts/kit_gate.py",
        ROOT / "scripts/build.py", ROOT / "scripts/desktop_fonts.py",
        ROOT / "scripts/hero_runtime.py", ROOT / "scripts/web_controls.py",
        ROOT / "scripts/visual_parity.py",
        ROOT / "scripts/extract-theme-tokens.mjs", ROOT / "scripts/theme-controls.jsx",
        ROOT / "scripts/renderer-probes.mjs", ROOT / "scripts/renderer-settings.jsx",
        ROOT.parent / "src/shared/projectMonogram.ts", ROOT.parent / "src/shared/projectIcon.ts",
        ROOT.parent / "src/renderer/utils/projectIcons.ts",ROOT.parent / "src/renderer/utils/projectIconColors.ts",
        ROOT / "tests/ui-diff.mjs", ROOT / "tests/visual-controls.mjs", ROOT / "tests/metal-capture.mjs",
        ROOT / "upstream/bloodheroui/010-capture-fonts.patch",
        ROOT / "packages/shell_desktop/control_tree.blood", ROOT / "packages/shell_desktop/fonts.blood",
        ROOT / "packages/protocol/theme_defaults_generated.blood",
    ]
    for directory in (ROOT / "tests/kit", ROOT / "packages/app_web", ROOT / "packages/ui_app",
                      ROOT.parent / "src/renderer/components/common", ROOT.parent / "src/renderer/fonts"):
        files.extend(p for p in directory.rglob("*") if p.is_file() and p.suffix in
                     {".blood",".ts",".tsx",".jsx",".js",".mjs",".cjs",".woff2",".css",".json"})
    files.extend((ROOT.parent / "src/renderer").glob("*.css"))
    files.append(ROOT / "scripts/artwork.mjs")
    files.append(ROOT / "scripts/file-icons.mjs")
    files.append(ROOT.parent / "node_modules/material-icon-theme/dist/material-icons.json")
    files.extend((ROOT.parent / "node_modules/material-icon-theme/icons").glob("*.svg"))
    files.extend((ROOT / "libs/poraicons").rglob("*.blood"))
    providers=ROOT.parent / "src/renderer/components/providers"
    files.extend(providers.rglob("*Icon.tsx"))
    files.extend(providers.glob("*/index.tsx"))
    files.extend(providers.glob("*/manifest.ts"))
    return sorted(set(files))


def source_key():
    import hashlib
    state = hashlib.sha256()
    for path in receipt_inputs():
        state.update(path.relative_to(ROOT.parent).as_posix().encode())
        state.update(b"\0")
        state.update(hashlib.sha256(path.read_bytes()).digest())
    return state.hexdigest()


def expected_runs(registry, scenes=SCENES):
    for scene in scenes:
        for variant, labels in registry[scene].items():
            for surface, (size, dpr, backends) in CONTEXTS.items():
                for backend in backends:
                    for theme in ("dark","light"):
                        yield (scene,variant,surface,theme,size,backend),dpr,[key for key,_ in layout_owners(labels,surface)]


def kit_receipt():
    """Validate all raw reports locally before writing any portable evidence."""
    count, errors = audit()
    if errors:
        raise ValueError(f"{count} kit comparisons verified, {len(errors)} pending or red. First failure {errors[0]}")
    registry = read(ROOT / "tests/kit/registry.json")
    rows = []
    for path, dpr, targets in expected_runs(registry):
        folder = OUT.joinpath(*path)
        gate = read(folder / "gate.json")
        identity = read(folder / "uidiff/strict-ui/uidiff.json")
        rows.append({
            "key": "/".join(path),
            "dpr": dpr,
            "uidiff": identity["sha256"],
            "comparedControls": identity["controlsAudited"],
            "fgIoU": gate["iou"],
            "maxSwatchDelta": gate["maxSwatchDelta"],
            **({"iconInk":read(folder / "icon-ink.json")} if path[:2] == ("kit-chrome","icons") else {}),
            "stateChecks": sum(x["passed"] for x in gate["states"] if x["source"] == "blood"),
            "referenceFindings": [item for item in gate["states"] if item["source"] == "ref" and item["status"] != 0],
            "absoluteContrastFindings": gate["colorCounts"]["CONTRAST_LOW"],
            "pairedExit": gate["visualExit"],
            **({"reviewedEdge":gate["reviewedEdge"]} if gate.get("reviewedEdge") else {}),
            "colorExit": gate["colorExit"],
            "strictExit": gate["strictExit"],
            "stateExit": gate["stateExit"],
        })
    return {"version":1,"inputs":source_key(),"comparisons":rows}


RECEIPT = ROOT / "parity/kit-results.json"


def verify_receipt():
    if not RECEIPT.is_file():
        return ["incomplete visual kit"]
    try:
        verify_receipt_data(read(RECEIPT), read(ROOT / "tests/kit/registry.json"), source_key())
    except (ValueError,TypeError,KeyError,OSError) as exc:
        return [f"invalid kit evidence: {exc}"]
    return []


def verify_receipt_data(data, registry, fingerprint):
    require(data["version"] == 1 and data["inputs"] == fingerprint, "stale kit source")
    require(set(registry) == set(SCENES), "missing kit scenes")
    require({"confirm","menu","hover"} <= registry["kit-overlays"].keys(), "missing overlay variant")
    require("icons" in registry["kit-chrome"], "missing icon coverage")
    require(all("main" in variants for variants in registry.values()), "missing main scene variant")
    require(all(any(labels for labels in registry[key].values())
                for key in ("kit-buttons","kit-inputs","kit-overlays","kit-chrome")), "missing interactive controls")
    expected = {"/".join(path):(scale, labels) for path,scale,labels in expected_runs(registry)}
    rows = data["comparisons"]
    require(len(rows) == len(expected), "comparison count")
    for row in rows:
        key = row["key"]
        scale, labels = expected.pop(key)
        require(len(labels) == len(set(labels)), "duplicate state owner")
        require(len(row["uidiff"]) == 64 and row["dpr"] == scale, key)
        require(row["comparedControls"] >= len(labels), "unmatched control")
        require(0.96 <= row["fgIoU"] <= 1, "foreground IoU")
        require(row["colorExit"] == row["strictExit"] == row["stateExit"] == 0, key)
        if "reviewedEdge" in row:
            verified_edge(row["reviewedEdge"],key,row["fgIoU"])
            require(row["pairedExit"]==2 and scale==3,key)
        else:
            require(row["pairedExit"]==0,key)
        require(row["stateChecks"] == len(STATES)*len(labels), "missing state")
        if key.startswith("kit-chrome/icons/"):
            check_ink(row["iconInk"])
        if key.startswith("kit-tokens/"):
            require(0 <= row["maxSwatchDelta"] <= 1, "wrong swatch color")
    require(not expected, "missing comparisons")


def publish():
    evidence = kit_receipt()
    verify_receipt_data(evidence, read(ROOT / "tests/kit/registry.json"), source_key())
    RECEIPT.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    print(f"Recorded {len(evidence['comparisons'])} verified kit comparisons")


if __name__ == "__main__":
    selected = sys.argv[1:] or SCENES
    if not set(selected).issubset(SCENES):
        sys.exit("Unknown kit scene")
    passed, failures = audit(selected)
    for problem in failures:
        print(problem, file=sys.stderr)
    print(f"Kit comparisons {passed} verified across {len(selected)} requested scenes")
    sys.exit(1 if failures or not passed else 0)
