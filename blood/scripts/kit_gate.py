#!/usr/bin/env python3
"""Verify complete, unmasked kit runs separately from individual iterations."""

from __future__ import annotations

import json
import math
from collections import Counter
from hashlib import sha256
from pathlib import Path
import re
import struct
import subprocess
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
# Version 1 receipts only proved liveness within a client. Rebuild them from paired frames.
RECEIPT_VERSION = 2
TOOL_ID = re.compile(r"^\d+\.\d+\.\d+/r\d+$")


def tool_identity(summary):
    analysis = summary["analysis"]
    version = analysis["uidiff_version"]
    algo_rev = analysis["algo_rev"]
    require(
        isinstance(version, str) and bool(version)
        and type(algo_rev) is int and algo_rev >= 2
        and isinstance(analysis["config_hash"], str) and len(analysis["config_hash"]) == 64
        and isinstance(analysis["fingerprint_sha256"], str) and len(analysis["fingerprint_sha256"]) == 64,
        "missing uidiff analysis fingerprint",
    )
    identity = f"{version}/r{algo_rev}"
    require(TOOL_ID.fullmatch(identity), "invalid uidiff tool identity")
    return identity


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


def original_response(scene, label, failures, variant="", surface="", theme=""):
    """Literal only. A source interaction finding can never stand in for a candidate result."""
    same_press = {"PRESS_DISTINCT_FROM_HOVER"}
    if (scene == "kit-buttons" and variant == "composer" and surface == "mobile-pwa"
            and label == "Add attachment or capability" and failures == {"HOVER_LIVENESS"}):
        return "compact-add-identical-hover", ("rest","hover")
    if scene == "kit-buttons" and label == "Commit options" and failures == same_press:
        return "grouped-trigger-identical-press", ("hover","pressed")
    if scene == "kit-overlays":
        if label == "Close" and failures == {"HOVER_LIVENESS"}:
            return "compact-close-identical-hover", ("rest","hover")
        if label in {"Alpha","Beta","Gamma"} and failures == {"PRESS_DISTINCT_FROM_HOVER","DISABLED_SILENCE"}:
            return "compact-disabled-sheet-hover", ("hover","pressed")
    if scene=="kit-chrome" and variant=="main":
        layout="compact" if surface=="mobile-pwa" else "desktop"
        require(surface in CONTEXTS,"unknown chrome surface")
        require(failures and failures <= {"HOVER_LIVENESS","PRESS_LIVENESS","PRESS_DISTINCT_FROM_HOVER",
                                         "KEYBOARD_FOCUS_VISIBLE"}, "unexpected chrome response")
        for rule in read(ROOT/"tests/kit/chrome-reference.json"):
            if "theme" in rule and rule["theme"]!=theme:
                continue
            if layout==rule["layout"] and label in rule["owners"] and failures==set(rule["failures"]) and rule.get("surface",surface)==surface:
                captures=rule["identical"]
                require(len(captures)>=2 and set(captures) <= {"rest","hover","pressed","click-after","focus"},
                        "invalid reference frame names")
                pairs={"HOVER_LIVENESS":{"rest","hover"},"PRESS_LIVENESS":{"rest","pressed"},
                       "PRESS_DISTINCT_FROM_HOVER":{"hover","pressed"},"KEYBOARD_FOCUS_VISIBLE":{"focus","rest"}}
                require(all(pairs[k]<=set(captures) for k in failures),"missing identical frame")
                return rule["issue"],captures
    if scene=="kit-chrome" and variant=="indicators" and label in {"context-normal","context-unknown","context-expanded"} and failures=={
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


def chrome_owner(folder, pairs, label, tree):
    # Recover the exact instance independently of the browser runner.
    # A toolbar and the open sidebar can expose the same accessible name.
    name=dict(pairs)[label]
    instances=[key for key,caption in pairs if caption==name]
    matches=[c for c in tree if c["label"]==name]
    require(len(matches)==len(instances),"ambiguous original instance")
    node=matches[instances.index(label)]
    point=(node["x"]+node["w"]/2,node["y"]+node["h"]/2)
    role="separator" if label=="separator" else "button"
    hit=read(folder/"pointer-owner.json")
    focus=read(folder/"focus-owner.json")
    require(hit["trusted"] and hit["hover"] and hit["enabled"],"missing original pointer target")
    require(not focus["active"]["wrapper"],"outer tooltip owns focus")
    for item in (hit,focus["first"],focus["active"]):
        require(item["role"]==role and abs(item["x"]-point[0])<1 and abs(item["y"]-point[1])<1,
                f"wrong original control received the interaction on {label}")
    return focus["active"]


def verify_unchanged_response(folder, scene, label, failures, record, rest, variant="", surface=""):
    require(record["source"] == "ref", "reference evidence cannot excuse the candidate")
    theme=folder.parents[4].name if scene=="kit-chrome" and variant=="main" else ""
    name, states = original_response(scene, label, failures, variant, surface,theme)
    raster=record["referenceIssue"]==name+"-electron-raster"
    require(record["referenceIssue"]==name or (scene=="kit-chrome" and surface=="electron" and
            variant=="main" and raster), f"wrong source diagnostic on {label}")
    if scene=="kit-chrome" and variant=="main":
        require(surface in folder.parts and "main" in folder.parts and folder.parent.name=="ref",
                "misplaced source chrome diagnostic")
        if "KEYBOARD_FOCUS_VISIBLE" in failures:
            require(read(folder/"focus-owner.json")["active"]["name"]==label,"wrong original focus name")
    if name=="compact-add-identical-hover":
        require("composer" in folder.parts and "mobile-pwa" in folder.parts and folder.parent.name=="ref",
                "misplaced source attachment diagnostic")
        hit=read(folder/"pointer-owner.json")
        matches=[row for row in read(folder.parents[2]/"reference.json") if row["label"]==label]
        require(len(matches)==1,"ambiguous attachment control")
        node=matches[0]
        require(hit["trusted"] and hit["hover"] and hit["enabled"] and hit["role"]=="button"
                and abs(hit["x"]-node["x"]-node["w"]/2)<1 and abs(hit["y"]-node["y"]-node["h"]/2)<1,
                "reference attachment control did not receive the hover")
    if scene=="kit-chrome" and variant=="indicators":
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
    equal=len({file.read_bytes() for file in files})==1
    if raster:
        require(not equal,"unexpected redraw diagnostic on identical frames")
        report=read(folder/"states-summary.json")
        for code in failures:
            original=next(item for item in report["checks"] if item["check"]==code)
            require(original["status"]=="FAIL" and original["inside_px"]==original["ring_px"]==0 and
                    original["outside_px"]<=16,"original control changed")
        measured=subprocess.run(["node",ROOT/"tests/kit/original-ink.mjs",*files],cwd=ROOT.parent)
        require(measured.returncode==0,"original frame changed")
    else:
        require(equal, f"source changed on {label}")
    gestures = {"HOVER_LIVENESS": "hover", "KEYBOARD_FOCUS_VISIBLE": "focus",
                "PRESS_LIVENESS": "pressed", "PRESS_DISTINCT_FROM_HOVER": "pressed"}
    return {(label, gestures[check]): record["referenceIssue"]
            for check in failures if check in gestures}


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
    pairs=[(e,e) if isinstance(e,str) else (e["name"],e["label"]) for e in entries
           if isinstance(e,str) or not e.get("nativeOnly") or surface=="electron"]
    ids=[name.lower().replace(" ","-") for name,_ in pairs]
    require(len(ids)==len(set(ids)) and all(i and i[0].isalnum() and
            all(ch.isalnum() or ch in ".-" for ch in i) for i in ids),"colliding state owners")
    return pairs


def verify_mounts(folder, gate, targets):
    sources = {"ref"} if gate["surface"] == "electron" else {"ref","blood"}
    require(set(gate["mounts"]) == sources, "incomplete remount evidence")
    for source in sources:
        root = folder/"states"/source
        data = read(root/"mounts.json")
        identity = data["reference"]
        require(sha256((root/"initial.png").read_bytes()).hexdigest() == identity, "unrelated resting document")
        controls = read(root/"initial.json")
        require(len(controls)>=len(targets),"missing resting controls")
        require([row["owner"] for row in data["observations"]]==targets, "missing owner rest")
        changed = {}
        for record in data["observations"]:
            target=record["owner"].lower().replace(" ","-")
            local=root/target
            require(read(local/"rest.json")==controls, "control moved across reload")
            fingerprint=sha256((local/"rest.png").read_bytes()).hexdigest()
            require(record["hash"]==fingerprint, "different local resting image")
            if fingerprint!=identity:
                changed.setdefault(fingerprint,record["owner"])
        require(set(data["variants"])==set(changed), "unreviewed remount")
        for i,(fingerprint,owner) in enumerate(changed.items(),1):
            evidence=data["variants"][fingerprint]
            require(evidence["owner"]==owner and evidence["sample"]==f"remount-{i}" and
                    evidence["exit"]==0 and evidence["iou"]>=0.996,"remount parity failure")
            sample=root/evidence["sample"]
            strict=read(sample/"strict-ui/summary.json")
            colors=read(sample/"tokens-summary.json")
            require(strict["fg_iou"]==evidence["iou"] and all(strict[k]==0 for k in GEOMETRY) and
                    not strict["tree_findings"] and strict["ignored_px"]==0 and not strict["size_mismatch"] and
                    colors["status"]=="PASS" and not colors["color_map"] and not colors["control_findings"],
                    "remount differs")
        require(gate["mounts"][source]=={"count":len(targets),"unique":len(changed),"passed":True},
                "remount summary changed")


def reviewed_material(review):
    """Only the two signed WebGPU dwell frames may exhibit compositor noise."""
    replay=review.get("replay")
    if replay is None:
        return review
    key=review["key"].removeprefix("kit-chrome/main/")
    names={"desktop-pwa/dark/1280x800/webgpu/hints/new-thread":"new-thread.png",
           "desktop-pwa/light/1280x800/webgpu/hints/rail-home":"home.png"}
    require(key in names and 0<=replay["pixels"]<=4096 and
            len(replay["candidate"])==64 and replay["candidate"]!=review["candidate"] and
            sha256((ROOT/"tests/kit/reviewed"/names[key]).read_bytes()).hexdigest()==review["candidate"],
            "unreviewed compositor variation")
    return {k:v for k,v in review.items() if k!="replay"}


def verified_material_input(review,owner,field):
    actual=sha256((owner/"hint.png").read_bytes()).hexdigest()
    replay=review.get("replay")
    if field!="candidate" or replay is None:
        require(review[field]==actual,"changed hint capture")
    else:
        # Re-evaluate the whole frame. Never trust an asserted pixel count
        # or use the reviewed rendering as a replacement comparison image.
        script="""import {replayFrame} from "./blood/tests/kit/reviewed-frame.mjs";
const result=await replayFrame(...process.argv.slice(1)); console.log(JSON.stringify(result));"""
        name=review["key"].removeprefix("kit-chrome/main/")
        observed=json.loads(subprocess.check_output(
            ["node","--input-type=module","-e",script,name,review["candidate"],str(owner/"hint.png")],
            cwd=ROOT.parent))
        require(observed=={"pixels":replay["pixels"],"candidate":actual} and actual==replay["candidate"],
                "changed WebGPU image")
    return actual


def verified_hint_tint(finding, context, slot, scale, uidiff, tints, iou):
    source = read(ROOT / "tests/kit/reviewed-hint-tint.json")
    key = context + "/hints/" + slot
    expected = source["samples"].get(key)
    require(
        context == "kit-chrome/main/electron/light/1280x800/metal"
        and scale == 2
        and 0.995 <= iou <= 1
        and uidiff == source["uidiff"]
        and expected
        and finding == expected
        and finding["key"] == key
        and finding["uidiff"] == uidiff
        and finding["tints"] == tints
        and finding["maxChannelDelta"] == max(abs(a - b) for a, b in zip(*tints)) == 2,
        "unreviewed tooltip frost tint",
    )


def verified_hint_column(finding,context,slot,scale,uidiff,iou):
    require(reviewed_material(finding)==read(ROOT/"tests/kit/reviewed-hint-column.json") and
            finding["key"]==context+"/hints/"+slot and scale==2 and iou>=0.996 and
            uidiff==finding["uidiff"] and finding["strictExit"]==2 and
            finding["box"]["kind"]=="MISSING" and finding["box"]["w"]==1 and
            finding["box"]["diff_px"]==11 and finding["box"]["max_delta"]==9,
            "changed tooltip edge")


def verify_visual_reports(out, scale, targets, iou, edge=None, column=None):
    tokens = read(out / "tokens-summary.json")
    require(tokens["status"] == "PASS" and not tokens["color_map"] and not tokens["control_findings"]
            and not tokens["findings"], "paired token drift")
    if targets:
        require(tokens["control_count"] >= len(targets), "control color sample missing")
    for profile in ("", "strict-ui", "render-tolerant"):
        directory = out / profile
        summary = read(directory / "summary.json")
        meta = read(directory / "uidiff.json")
        analysis = summary["analysis"]
        require(tool_identity(summary) == meta["uidiff"] and meta["analysis"] == analysis,
                "mismatched uidiff analysis provenance")
        require(analysis["align"] == "viewport" and analysis["tree_space"] == "crop" and
                analysis["control_scale"] == scale and summary["control_scale"] == scale and
                not summary["size_mismatch"] and not summary["cropped_to_content"] and
                summary["ignored_px"] == 0,
                "masked, rescaled or incomplete frame")
        single_column=column and profile=="strict-ui"
        require(summary["missing_ctrl_count"]==summary["extra_ctrl_count"]==0, "missing or extra control")
        if single_column:
            require(out.relative_to(OUT).as_posix()==column["key"] and not summary["tree_findings"] and
                    summary["missing_count"]==1 and
                    [{k:box[k] for k in column["box"]} for box in summary["boxes"] if box["kind"]=="MISSING"]==[column["box"]],
                    "changed tooltip column")
        else:
            require(summary["missing_count"]==0, "missing foreground")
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
            require(summary["profile"] == "strict-ui" and analysis["profile"] == "strict-ui", "incorrect strict flags")
            require(all(summary[k] == 0 for k in GEOMETRY if not (single_column and k=="missing_count")), "strict geometry")
            require(summary["fg_iou"] == iou and summary["fg_iou"] >= 0.96, "foreground IoU")
        elif profile == "render-tolerant":
            require(summary["profile"] == profile and analysis["profile"] == profile, "missing tolerant pass")
        else:
            require(summary["profile"] == "default" and analysis["profile"] == "default", "missing independent RGB pass")


def verify_hints(hints, targets, scale, folder=None, expected=None, context="", uidiff=""):
    labels=[key for key in targets if key.startswith("rail-") or
            key in {"New thread", "Show sidebar", "Send feedback", "Collapse footer"}]
    require([h["label"] for h in hints]==labels, "incomplete rail hints")
    for hint in hints:
        require(hint["passed"] and hint["material"] and 0.96<=hint["iou"]<=1 and len(hint["ink"])==2 and
                all(value>5*scale*scale for value in hint["ink"]), "missing delayed tooltip")
        tints=hint["tints"]
        require(len(tints)==2 and all(len(rgb)==3 and all(isinstance(v,int) and 0<=v<=255 for v in rgb) for rgb in tints),
                "tooltip tint changed")
        slot=hint["label"].lower().replace(" ","-")
        column=hint.get("column")
        tint=hint.get("tint")
        require("rank" not in hint, "retired swatch rank review")
        if tint is not None:
            require(hint["strictExit"]==0 and hint["colorExit"]==0 and not column,
                    "unreviewed tooltip tint finding")
            verified_hint_tint(tint,context,slot,scale,uidiff,tints,hint["iou"])
        else:
            require(max(abs(a-b) for a,b in zip(*tints))<=1,"tooltip tint changed")
        if column is not None:
            require(hint["strictExit"]==2, "unreviewed tooltip finding")
            verified_hint_column(column,context,slot,scale,uidiff,hint["iou"])
        else:
            require(hint["strictExit"]==0,"unreviewed tooltip geometry")
        require(hint["colorExit"]==0,"unreviewed tooltip color")
        if folder is None:
            continue
        for side in ("ref","blood"):
            owner=folder/"states"/side/slot
            require(dimensions(owner/"hint.png")==expected, "wrong hint scale")
            if tint:
                field="reference" if side=="ref" else "candidate"
                require(sha256((owner/"hint.png").read_bytes()).hexdigest()==tint[field] and
                        sha256((owner/"hint.json").read_bytes()).hexdigest()==tint[field+"ControlTree"],
                        "changed tooltip tint input")
            if column:
                field="reference" if side=="ref" else "candidate"
                bounds=read(owner/"hint-box.json")
                require([bounds[k] for k in ("x","y","width","height")]==column["rect"] and
                        verified_material_input(column,owner,field) and
                        sha256((owner/"hint.json").read_bytes()).hexdigest()==column[field+"ControlTree"],
                        "changed tooltip input")
            require(read(owner/"hint.json")==read(folder/("reference.json" if side=="ref" else "blood.json")),
                    "hint changed button ownership")
        box=read(folder/"states"/"ref"/slot/"hint-box.json")
        require(box["pointer"]=="none" and box["text"] and box["width"]>0 and box["height"]>0,
                "reference hint intercepts input or has no caption")
        web=folder/"states"/"blood"/slot/"hint-box.json"
        if folder.name!="metal":
            panel=read(web)
            require(panel and panel["hidden"] and panel["pointer"]=="none" and not panel["text"] and
                    box["filter"]==panel["filter"]!="none" and
                    abs(float(box["radius"].removesuffix("px"))-float(panel["radius"].removesuffix("px")))<1 and
                    all(abs(box[k]-panel[k])<=1 for k in ("x","y","width","height")), "misplaced local backdrop")
        out=folder/"hints"/slot
        for profile in ("","strict-ui","render-tolerant"):
            result=read(out/profile/"uidiff.json")
            require(result["uidiff"]==uidiff and
                    tool_identity(read(out/profile/"summary.json"))==uidiff and
                    result["tokenExit"]==hint["colorExit"],"hint tool changed")
        verify_visual_reports(out,scale,targets,hint["iou"],column=column)


def paired_keys(scene, targets):
    return {(name, state) for name in targets for state in ("hover", "focus", "pressed")} | {
        (name, "selected") for name in targets if scene == "kit-inputs"
        and name in ("Collapsed", "Enable alerts", "Include changes")
    }


def verify_paired_states(gate, targets, folder=None, verified=None):
    # Reconstruct exemptions from verified source gestures, never the paired row.
    verified = verified or {}
    rows = gate["pairedStates"]
    expected = paired_keys(gate["scene"], targets)
    require(len(rows) == len(expected), "paired state count")
    for row in rows:
        key = row["name"], row["state"]
        issue = verified.get(key)
        require(key in expected and row.get("referenceNoop") == issue, "invalid reference binding")
        require(row["status"] in (0, 2) and (issue or row["status"] == 0), "red paired state")
        expected.remove(key)
        if issue:
            require(any(s["label"] == row["name"] and s["source"] == "blood" and
                        s["status"] == 0 and not s["failed"] and s["passed"] == len(STATES)
                        for s in gate["states"]), "missing Blood liveness for reference binding")
        if row["state"] in ("hover", "selected"):
            delta = (row["fill"] or {}).get("oklab_de")
            require(type(delta) in (int, float) and math.isfinite(delta) and delta >= 0 and (issue or delta < 2.5),
                    "paired fill drift")
        if folder is not None:
            slot = row["name"].lower().replace(" ", "-")
            out = folder / "states" / "paired" / slot / row["state"]
            inputs = [folder / "states" / side / slot / (row["state"] + suffix)
                      for side in ("ref", "blood") for suffix in (".png", ".json")]
            require(row["hashes"] == [sha256(p.read_bytes()).hexdigest() for p in inputs],
                    "stale paired frame or tree")
            raw = read(out / "paired.json")
            summary = read(out / "summary.json")
            require({k:v for k,v in row.items() if k != "referenceNoop"} == dict(raw, name=row["name"]) and
                    tool_identity(summary) == row["uidiff"] == tool_identity(read(folder/"uidiff/summary.json")),
                    "paired evidence mismatch")
            require(summary["profile"] == "strict-ui" and summary["control_scale"] == gate["dpr"],
                    "paired profile mismatch")
            tokens = read(out / "tokens-summary.json")
            if not issue:
                require(summary["fg_iou"] >= 0.96 and all(summary[k] == 0 for k in GEOMETRY),
                        "paired visual drift")
                require(tokens["status"] == "PASS" and not tokens["findings"] and
                        not tokens["control_findings"] and not tokens["color_map"], "paired color drift")


def verify_pair(folder, expected, scale, targets):
    gate = read(folder / "gate.json")
    pairs=layout_owners(targets,gate["surface"])
    targets=[name for name,_ in pairs]
    require(gate["strictExit"] == 0, "red paired gate")
    edge = gate.get("reviewedEdge")
    require("reviewedRank" not in gate, "retired primary swatch review")
    if edge:
        require(gate["colorExit"] == 0, "red paired gate")
        verified_edge(edge,folder.relative_to(OUT).as_posix(),gate["iou"])
        require(gate["visualExit"]==2 and scale==3 and
                edge["reference"]==sha256((folder/"reference.png").read_bytes()).hexdigest() and
                edge["candidate"]==sha256((folder/"blood.png").read_bytes()).hexdigest(),
                "changed edge evidence")
    else:
        require(gate["colorExit"] == 0 and gate["visualExit"]==0,"red paired gate")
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
    verify_visual_reports(folder/"uidiff",scale,targets,gate["iou"],edge)
    if gate["scene"] == "kit-chrome" and gate["variant"] == "icons":
        check_ink(read(folder / "icon-ink.json"))
    if gate["scene"]=="kit-chrome" and gate["variant"]=="main":
        verify_mounts(folder,gate,targets)
        if gate["surface"]!="mobile-pwa":
            verify_hints(gate["hints"],targets,scale,folder,expected,folder.relative_to(OUT).as_posix(),
                         tool_identity(read(folder/"uidiff/summary.json")))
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
    if gate["scene"]=="kit-chrome" and gate["variant"]=="main" and gate["surface"]!="mobile-pwa":
        split_sources=("electron",) if gate["surface"]=="electron" else ("react","wasm")
        require(gate.get("splitChecks")=={s:"PASS" for s in split_sources}, "split range input failure")
    verified = {}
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
        require((record["status"] != 0)==bool(failed), "state process and checks disagree")
        if gate["scene"]=="kit-chrome" and gate["variant"]=="main" and source=="ref":
            chrome_owner(directory,pairs,label,read(folder/"reference.json"))
        if source == "ref" and state["status"] == "FAIL":
            if gate["scene"]=="kit-chrome" and gate["variant"]=="main":
                rest=directory/"rest.png"
            else:
                rest = folder / "states/ref" / targets[0].lower().replace(" ","-") / "rest.png"
            verified.update(verify_unchanged_response(
                directory,gate["scene"],label,failed,record,rest,gate["variant"],gate["surface"]))
        else:
            require(state["status"] == "PASS" and state["failed"] == 0 and state["passed"] == len(STATES), label)
            require(all(v == "PASS" for v in checks.values()), label)
    verify_paired_states(gate, targets, folder, verified)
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
        ROOT / "scripts/blood-cc", ROOT / "packages/shell_desktop/metal_text.c",
        ROOT / "scripts/hero_runtime.py", ROOT / "scripts/web_controls.py",
        ROOT / "scripts/visual_parity.py",
        ROOT / "scripts/extract-theme-tokens.mjs", ROOT / "scripts/theme-controls.jsx",
        ROOT / "scripts/renderer-probes.mjs", ROOT / "scripts/renderer-settings.jsx",
        ROOT.parent / "src/shared/projectMonogram.ts", ROOT.parent / "src/shared/projectIcon.ts",
        ROOT.parent / "src/renderer/utils/projectIcons.ts",ROOT.parent / "src/renderer/utils/projectIconColors.ts",
        ROOT / "tests/state-fill.mjs", ROOT / "tests/control-geometry.mjs",
        ROOT / "tests/scene-report.mjs", ROOT / "tests/ui-diff.mjs", ROOT / "tests/visual-controls.mjs",
        ROOT / "tests/control-typography.mjs", ROOT / "tests/contact-sheet.mjs",
        ROOT / "packages/shell_desktop/control_tree.blood", ROOT / "packages/shell_desktop/fonts.blood",
        ROOT / "packages/protocol/theme_defaults_generated.blood",
    ]
    for directory in (ROOT / "tests/kit", ROOT / "packages/app_web", ROOT / "packages/ui_app",
                      ROOT.parent / "src/renderer/components/common", ROOT.parent / "src/renderer/fonts"):
        files.extend(p for p in directory.rglob("*") if p.is_file() and p.suffix in
                     {".blood",".ts",".tsx",".jsx",".js",".mjs",".cjs",".woff2",".css",".json"})
    files.extend((ROOT.parent / "src/renderer").glob("*.css"))
    files.extend((ROOT/"tests/kit/reviewed").glob("*.png"))
    files.append(ROOT / "scripts/artwork.mjs")
    files.append(ROOT / "scripts/file-icons.mjs")
    files.append(ROOT.parent / "node_modules/material-icon-theme/dist/material-icons.json")
    files.extend((ROOT.parent / "node_modules/material-icon-theme/icons").glob("*.svg"))
    for library in ("poraicons","poradrag"):
        files.extend((ROOT / "libs" / library).rglob("*.blood"))
    files.extend((ROOT / "packages/state").glob("panel_*.blood"))
    renderer=ROOT.parent / "src/renderer"
    files.append(renderer/"views/FileEditorOverlay/parts/FileEditorPane/parts/EditorBody.tsx")
    for source in ("state/panelStore.ts","dnd.tsx","dndEntityCleanup.ts","components/thread/ThreadActionIconButton.tsx",
                   "components/thread/ThreadContextIndicator.tsx","components/providers/ProviderUsageCircle.tsx",
                   "components/workspace/WorkspaceIcon.tsx","components/mobileComposer/MobileCircleButton.tsx"):
        files.append(renderer/source)
    files.extend(p for p in (renderer/"components/layout").rglob("*")
                 if p.is_file() and p.suffix in {".ts",".tsx",".css"})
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
            "uidiff": tool_identity(read(folder / "uidiff/strict-ui/summary.json")),
            "comparedControls": identity["controlsAudited"],
            "fgIoU": gate["iou"],
            "maxSwatchDelta": gate["maxSwatchDelta"],
            **({"iconInk":read(folder / "icon-ink.json")} if path[:2] == ("kit-chrome","icons") else {}),
            **({"hints":gate["hints"]} if gate.get("hints") else {}),
            "pairedStateChecks": len(gate["pairedStates"]),
            "stateChecks": sum(x["passed"] for x in gate["states"] if x["source"] == "blood"),
            "referenceFindings": [item for item in gate["states"] if item["source"] == "ref" and item["status"] != 0],
            "absoluteContrastFindings": gate["colorCounts"]["CONTRAST_LOW"],
            "pairedExit": gate["visualExit"],
            **({"reviewedEdge":gate["reviewedEdge"]} if gate.get("reviewedEdge") else {}),
            "colorExit": gate["colorExit"],
            "strictExit": gate["strictExit"],
            "stateExit": gate["stateExit"],
        })
    return {"version":RECEIPT_VERSION,"inputs":source_key(),"comparisons":rows}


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
    require(data["version"] == RECEIPT_VERSION and data["inputs"] == fingerprint, "stale kit source")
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
        require(isinstance(row["uidiff"], str) and TOOL_ID.fullmatch(row["uidiff"]) and row["dpr"] == scale, key)
        require(row["comparedControls"] >= len(labels), "unmatched control")
        require(0.96 <= row["fgIoU"] <= 1, "foreground IoU")
        require(row["strictExit"] == row["stateExit"] == 0, key)
        require("reviewedRank" not in row, key)
        if "reviewedEdge" in row:
            require(row["colorExit"] == 0, key)
            verified_edge(row["reviewedEdge"],key,row["fgIoU"])
            require(row["pairedExit"]==2 and scale==3,key)
        else:
            require(row["colorExit"] == 0 and row["pairedExit"]==0,key)
        require(row["stateChecks"] == len(STATES)*len(labels), "missing state")
        scene,variant,surface,theme,*_=key.split("/")
        require(row["pairedStateChecks"] == len(paired_keys(scene, labels)), "missing paired states")
        if scene=="kit-chrome" and variant=="main" and surface!="mobile-pwa":
            verify_hints(row.get("hints",[]),labels,scale,context=key,uidiff=row["uidiff"])
        seen=set()
        for finding in row["referenceFindings"]:
            owner=finding["label"]
            failed=set(finding["failed"])
            require(finding["source"]=="ref" and finding["status"]!=0 and owner in labels and owner not in seen,
                    "invalid original control diagnostic")
            seen.add(owner)
            issue,_=original_response(scene,owner,failed,variant,surface,theme)
            raster=scene=="kit-chrome" and variant=="main" and surface=="electron" and \
                finding["referenceIssue"]==issue+"-electron-raster"
            require((finding["referenceIssue"]==issue or raster) and len(failed)==len(finding["failed"]) and
                    finding["passed"]==len(STATES)-len(failed),"wrong original state diagnosis")
            if scene=="kit-overlays":
                require(surface=="mobile-pwa" and variant==("main" if owner=="Close" else "menu"),
                        "unexpected overlay reference")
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
