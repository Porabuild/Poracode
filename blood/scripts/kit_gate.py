#!/usr/bin/env python3
"""Verify complete, unmasked kit runs separately from individual iterations."""

from __future__ import annotations

import json
from collections import Counter
from hashlib import sha256
from pathlib import Path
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


def check_circles(evidence):
    axes=[]
    for field in ("reference","candidate"):
        rows=evidence[field]
        require([row["name"] for row in rows]==["Filter threads","Search","More"],"missing glass control")
        channels=[]
        for row in rows:
            for region in ("rim","surface"):
                require(len(row[region])==4,"incomplete circle axes")
                for rgb in row[region]:
                    require(len(rgb)==3 and all(type(value)==int and 0<=value<=255 for value in rgb),
                            "invalid circle sample")
                    channels.extend(rgb)
        axes.append(channels)
    diff=max(abs(left-right) for left,right in zip(*axes))
    require(evidence["largest"]==diff and diff<=3,"circle ink changed")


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


def reviewed_swatch_variants(expected):
    """Return primary plus any reviewed {reference, tokens, support} alternates."""
    base={k:v for k,v in expected.items() if k!="alternates"}
    alternates=expected.get("alternates",())
    require(isinstance(alternates,(list,tuple)),"invalid swatch alternates")
    keys=("reference","tokens","support")
    variants=[base]
    for alt in alternates:
        require(isinstance(alt,dict) and set(alt)==set(keys) and
                all(isinstance(alt[k],str) and len(alt[k])==64 and
                    all(c in "0123456789abcdef" for c in alt[k]) for k in keys),
                "invalid swatch alternate")
        variants.append({**base,**alt})
    return variants


def verified_swatch_rank(rank,context,slot,scale,uidiff):
    """Match one independently reproduced palette bug on a supplementary dwell image."""
    source=read(ROOT/"tests/kit/reviewed-swatches.json")
    prefix="kit-chrome/main/"
    name=context.removeprefix(prefix)+"/hints/"+slot
    expected=source["samples"].get(name)
    require(context.startswith(prefix) and scale==2 and uidiff==source["uidiff"] and expected and
            source["patch"]==sha256((ROOT/"upstream/uidiff/009-swatch-search.patch").read_bytes()).hexdigest() and
            reviewed_material(rank) in [
                {"key":name,"originalExit":2,"patch":source["patch"],**variant}
                for variant in reviewed_swatch_variants(expected)
            ],
            "unreviewed swatch result")
    require(rank["correctedExit"]==rank["correctedFindings"]==0 and rank["colors"] and
            all(a>=8 and b>=8 and 4*b>=a and fa==fb==0 for _,a,b,fa,fb in rank["colors"]),
            "missing or solid color")


def verify_swatch_inputs(out,rank,tokens):
    def checksum(p):
        return sha256(p.read_bytes()).hexdigest()
    live=rank.get("replay",rank)
    require(out.parent.name=="hints" and out.relative_to(OUT/"kit-chrome/main").as_posix()==rank["key"] and
            checksum(out/"tokens-summary.json")==live["tokens"] and checksum(out/"swatch-support.json")==live["support"] and
            tokens["status"]=="DIFF" and tokens["control_count"]==rank["controlCount"] and
            not tokens["color_map"] and not tokens["control_findings"] and
            [(f["kind"],f["ref_hex"]) for f in tokens["findings"]]==[("TOKEN_DRIFT",row[0]) for row in rank["colors"]],
            "different palette finding")
    analysis=read(out/"swatch-support.json")
    require(len(analysis)==2,"both unranked histograms required")
    for pos,(side,field) in enumerate((("ref","reference"),("blood","candidate"))):
        owner=out.parent.parent/"states"/side/out.name
        require(verified_material_input(rank,owner,field)==analysis[pos]["sha256"] and
                checksum(owner/"hint.json")==rank[field+"ControlTree"], "changed hint capture")
    for color,a,b,_,_ in rank["colors"]:
        pair=[image["swatches"][color] for image in analysis]
        require([s["members"] for s in pair]==[a,b] and
                all(s["flat"]==0 and s["sampled"]==4096000 for s in pair) and
                len(pair[0]["mean"])==len(pair[1]["mean"])==3 and
                max(abs(x-y) for x,y in zip(pair[0]["mean"],pair[1]["mean"]))<=3,
                "different unranked color")


def verified_frame_swatch_rank(rank, context, scale, uidiff):
    """Match one independently reproduced uidiff 009 palette bug on the dark Metal primary frame."""
    source = read(ROOT / "tests/kit/reviewed-swatches.json")
    prefix = "kit-chrome/main/"
    name = context.removeprefix(prefix)
    expected = source["samples"].get(name)
    require(
        context == "kit-chrome/main/electron/dark/1280x800/metal"
        and scale == 2
        and uidiff == source["uidiff"]
        and expected
        and "replay" not in rank
        and source["patch"] == sha256((ROOT / "upstream/uidiff/009-swatch-search.patch").read_bytes()).hexdigest()
        and rank in [
            {"key": name, "originalExit": 2, "patch": source["patch"], **variant}
            for variant in reviewed_swatch_variants(expected)
        ],
        "unreviewed primary swatch result",
    )
    require(
        rank["correctedExit"] == rank["correctedFindings"] == 0
        and rank["colors"]
        and all(a >= 8 and b >= 8 and 4 * b >= a and fa == fb == 0 for _, a, b, fa, fb in rank["colors"]),
        "missing or solid primary color",
    )


def verify_frame_swatch_inputs(folder, rank, tokens):
    def checksum(p):
        return sha256(p.read_bytes()).hexdigest()
    out = folder / "uidiff"
    require(
        folder.relative_to(OUT / "kit-chrome/main").as_posix() == rank["key"]
        and checksum(out / "tokens-summary.json") == rank["tokens"]
        and checksum(out / "swatch-support.json") == rank["support"]
        and tokens["status"] == "DIFF"
        and tokens["control_count"] == rank["controlCount"]
        and not tokens["color_map"]
        and not tokens["control_findings"]
        and [(f["kind"], f["ref_hex"]) for f in tokens["findings"]]
        == [("TOKEN_DRIFT", row[0]) for row in rank["colors"]],
        "different primary palette finding",
    )
    analysis = read(out / "swatch-support.json")
    require(len(analysis) == 2, "both unranked histograms required")
    for pos, (stem, field) in enumerate((("reference", "reference"), ("blood", "candidate"))):
        require(
            checksum(folder / f"{stem}.png") == rank[field] == analysis[pos]["sha256"]
            and checksum(folder / f"{stem}.json") == rank[field + "ControlTree"],
            "changed primary capture",
        )
    for color, a, b, _, _ in rank["colors"]:
        pair = [image["swatches"][color] for image in analysis]
        require(
            [s["members"] for s in pair] == [a, b]
            and all(s["flat"] == 0 and s["sampled"] == 4096000 for s in pair)
            and len(pair[0]["mean"]) == len(pair[1]["mean"]) == 3
            and max(abs(x - y) for x, y in zip(pair[0]["mean"], pair[1]["mean"])) <= 3,
            "different unranked primary color",
        )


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


def verify_visual_reports(out, scale, targets, iou, edge=None, rank=None, column=None, primary_rank=None):
    tokens = read(out / "tokens-summary.json")
    if rank is not None:
        verify_swatch_inputs(out,rank,tokens)
    elif primary_rank is not None:
        verify_frame_swatch_inputs(out.parent,primary_rank,tokens)
    else:
        require(tokens["status"] == "PASS" and not tokens["color_map"] and not tokens["control_findings"]
                and not tokens["findings"], "paired token drift")
    if targets:
        require(tokens["control_count"] >= len(targets), "control color sample missing")
    for profile in ("", "strict-ui", "render-tolerant"):
        directory = out / profile
        summary = read(directory / "summary.json")
        meta = read(directory / "uidiff.json")
        args, align, dpr, region = json.loads(meta["scope"])
        require(align == "viewport" and region is None and dpr == scale and
                summary["control_scale"] == scale and not summary["size_mismatch"] and
                not summary["cropped_to_content"] and summary["ignored_px"] == 0,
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
            require(args == ["--profile","strict-ui","--oklab-thresh","2.5"], "incorrect strict flags")
            require(all(summary[k] == 0 for k in GEOMETRY if not (single_column and k=="missing_count")), "strict geometry")
            require(summary["fg_iou"] == iou and summary["fg_iou"] >= 0.96, "foreground IoU")
        elif profile == "render-tolerant":
            require(summary["profile"] == profile, "missing tolerant pass")
        else:
            require("--strict" in args, "missing independent RGB pass")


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
        rank=hint.get("rank")
        column=hint.get("column")
        tint=hint.get("tint")
        if tint is not None:
            require(hint["strictExit"]==0 and hint["colorExit"]==0 and not rank and not column,
                    "unreviewed tooltip tint finding")
            verified_hint_tint(tint,context,slot,scale,uidiff,tints,hint["iou"])
        else:
            require(max(abs(a-b) for a,b in zip(*tints))<=1,"tooltip tint changed")
        if column is not None:
            require(hint["strictExit"]==2 and not rank, "unreviewed tooltip finding")
            verified_hint_column(column,context,slot,scale,uidiff,hint["iou"])
        else:
            require(hint["strictExit"]==0,"unreviewed tooltip geometry")
        if rank is not None:
            require(hint["colorExit"]==2,"absent raw swatch finding")
            verified_swatch_rank(rank,context,slot,scale,uidiff)
        else:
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
            require(result["sha256"]==uidiff and result["tokenExit"]==hint["colorExit"],"hint tool changed")
        verify_visual_reports(out,scale,targets,hint["iou"],rank=rank,column=column)


def verify_pair(folder, expected, scale, targets):
    gate = read(folder / "gate.json")
    pairs=layout_owners(targets,gate["surface"])
    targets=[name for name,_ in pairs]
    require(gate["strictExit"] == 0, "red paired gate")
    edge = gate.get("reviewedEdge")
    primary_rank = gate.get("reviewedRank")
    require(not (edge and primary_rank), "conflicting visual reviews")
    if edge:
        require(gate["colorExit"] == 0, "red paired gate")
        verified_edge(edge,folder.relative_to(OUT).as_posix(),gate["iou"])
        require(gate["visualExit"]==2 and scale==3 and
                edge["reference"]==sha256((folder/"reference.png").read_bytes()).hexdigest() and
                edge["candidate"]==sha256((folder/"blood.png").read_bytes()).hexdigest(),
                "changed edge evidence")
    elif primary_rank:
        require(gate["colorExit"] == 2 and gate["visualExit"] == 2, "absent raw primary swatch finding")
        verified_frame_swatch_rank(primary_rank, folder.relative_to(OUT).as_posix(), scale,
                                   read(folder/"uidiff/uidiff.json")["sha256"])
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
        if primary_rank and key == "TOKEN_DRIFT":
            require(gate["colorCounts"][key] == len(primary_rank["colors"]), key)
        else:
            require(gate["colorCounts"][key] == 0, key)
    verify_visual_reports(folder/"uidiff",scale,targets,gate["iou"],edge,primary_rank=primary_rank)
    if gate["scene"] == "kit-chrome" and gate["variant"] == "icons":
        check_ink(read(folder / "icon-ink.json"))
    if gate["scene"]=="kit-chrome" and gate["variant"]=="main" and gate["surface"]=="mobile-pwa":
        check_circles(read(folder/"circle-ink.json"))
    if gate["scene"]=="kit-chrome" and gate["variant"]=="main":
        verify_mounts(folder,gate,targets)
        if gate["surface"]!="mobile-pwa":
            verify_hints(gate["hints"],targets,scale,folder,expected,folder.relative_to(OUT).as_posix(),
                         read(folder/"uidiff/uidiff.json")["sha256"])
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
            verify_unchanged_response(directory,gate["scene"],label,failed,record,rest,gate["variant"],gate["surface"])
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
        ROOT / "upstream/uidiff/009-swatch-search.patch",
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
            "uidiff": identity["sha256"],
            "comparedControls": identity["controlsAudited"],
            "fgIoU": gate["iou"],
            "maxSwatchDelta": gate["maxSwatchDelta"],
            **({"iconInk":read(folder / "icon-ink.json")} if path[:2] == ("kit-chrome","icons") else {}),
            **({"circles":read(folder/"circle-ink.json")} if path[:3]==("kit-chrome","main","mobile-pwa") else {}),
            **({"hints":gate["hints"]} if gate.get("hints") else {}),
            "stateChecks": sum(x["passed"] for x in gate["states"] if x["source"] == "blood"),
            "referenceFindings": [item for item in gate["states"] if item["source"] == "ref" and item["status"] != 0],
            "absoluteContrastFindings": gate["colorCounts"]["CONTRAST_LOW"],
            "pairedExit": gate["visualExit"],
            **({"reviewedEdge":gate["reviewedEdge"]} if gate.get("reviewedEdge") else {}),
            **({"reviewedRank":gate["reviewedRank"]} if gate.get("reviewedRank") else {}),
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
        require(row["strictExit"] == row["stateExit"] == 0, key)
        require(not ("reviewedEdge" in row and "reviewedRank" in row), key)
        if "reviewedEdge" in row:
            require(row["colorExit"] == 0, key)
            verified_edge(row["reviewedEdge"],key,row["fgIoU"])
            require(row["pairedExit"]==2 and scale==3,key)
        elif "reviewedRank" in row:
            require(row["colorExit"] == 2 and row["pairedExit"] == 2, key)
            verified_frame_swatch_rank(row["reviewedRank"], key, scale, row["uidiff"])
        else:
            require(row["colorExit"] == 0 and row["pairedExit"]==0,key)
        require(row["stateChecks"] == len(STATES)*len(labels), "missing state")
        scene,variant,surface,theme,*_=key.split("/")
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
        if key.startswith("kit-chrome/main/mobile-pwa/"):
            check_circles(row["circles"])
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
