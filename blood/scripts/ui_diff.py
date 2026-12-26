#!/usr/bin/env -S uv run --no-project --with pillow python
"""Locate visual regressions without rescaling either input.

scripts/ui_diff.py ref.png after.png --out /tmp/ui-diff [--ref-tree ref.json --after-tree after.json]
Coordinates, dilation, context and signed dy (positive down) use source pixels.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat

COLORS = {"MISSING": "#ff4056", "EXTRA": "#ff9d26", "CHANGED": "#00deff"}
BG = "#11141d"
THRESHOLD, RADIUS, CONTEXT = 8, 8, 16
RUN = re.compile(b"\xff+")


def mask(rgb):
    r, g, b = rgb.split()
    return ImageChops.lighter(ImageChops.lighter(r, g), b).point(lambda n: 255 if n > THRESHOLD else 0)


def foreground(image):
    corners = [image.getpixel((x, y)) for y in (0, image.height - 1) for x in (0, image.width - 1)]
    bg = Counter(corners).most_common(1)[0][0]
    return mask(ImageChops.difference(image, Image.new("RGB", image.size, bg))), bg


def dilate(image):
    # Repeated one-dimensional max with zero extension, no opposite-edge wrap.
    for dx, dy in ((1, 0), (0, 1)):
        radius = 0
        while radius < RADIUS:
            step = min(2 * radius + 1, RADIUS - radius)
            layer = image
            for sign in (-1, 1):
                shifted = Image.new("L", image.size)
                shifted.paste(image, (sign * step * dx, sign * step * dy))
                layer = ImageChops.lighter(layer, shifted)
            image = layer
            radius += step
    return image


def components(diff):
    """Union adjacent horizontal runs on the dilated mask, measure undilated pixels."""
    pixels, filled = diff.tobytes(), dilate(diff).tobytes()
    width, height = diff.size
    previous, parent, runs = [], [], []

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for y in range(height):
        offset = y * width
        row, start = [], 0
        for match in RUN.finditer(filled[offset:offset + width]):
            left, right = match.span()
            node = len(parent)
            parent.append(node)
            row.append((left, right, node))
            while start < len(previous) and previous[start][1] < left:
                start += 1
            j = start
            while j < len(previous) and previous[j][0] <= right:
                parent[root(previous[j][2])] = node
                j += 1
            line = pixels[offset + left:offset + right]
            x = line.find(b"\xff")
            if x >= 0:
                runs.append((node, left + x, y, left + line.rfind(b"\xff") + 1, line.count(b"\xff")))
        previous = row
    boxes = {}
    for node, x, y, end, count in runs:
        key = root(node)
        a, b, c, _, n = boxes.get(key, (x, y, end, y, 0))
        boxes[key] = (min(a, x), b, max(c, end), y + 1, n + count)
    for x, y, right, bottom, n in boxes.values():
        if n >= 12:
            yield (x, y, right, bottom), n


def center_y(image, count):
    data = image.tobytes()
    w = image.width
    return sum(y * data[y*w:(y+1)*w].count(b"\xff") for y in range(image.height)) / count


def classify(box, changed, ref, after, delta):
    left, right = ref.crop(box), after.crop(box)
    a, b = left.histogram()[255], right.histogram()[255]
    kind = "MISSING" if a > 40 and b < 0.15*a else "EXTRA" if b > 40 and a < 0.15*b else "CHANGED"
    union = ImageChops.lighter(left, right)
    total = union.histogram()[255]
    mae = sum(ImageStat.Stat(delta.crop(box), union).mean) / 3 if total else None
    dy = center_y(right, b) - center_y(left, a) if a and b else None
    return dict(kind=kind, box=box, changed_px=changed, ref_px=a, after_px=b,
                iou=round((a+b-total)/total, 4) if total else None,
                fg_mae=round(mae, 3) if total else None, dy=round(dy, 2) if dy is not None else None)


def controls(path):
    tree = json.loads(path.read_text())
    if isinstance(tree, dict):
        tree = tree.get("controls", tree.get("elements"))
    if not isinstance(tree, list):
        raise ValueError(f"{path} must contain a list of controls")
    return [dict(row, **{k: " ".join((row.get(k) or "").split()) for k in ("role", "label", "text")})
            for row in tree]


def control_diff(before, after):
    """Consume exact duplicates first, then pair like-labelled controls by proximity."""
    def distance(a, b):
        return sum((a.get(k, 0) - b.get(k, 0))**2 for k in ("x", "y", "w", "h"))

    # Resolve duplicate matches globally within each name. A removed button
    # near the top must not steal an identical button from a surviving row.
    available = dict(enumerate(after))
    pending = dict(enumerate(before))
    for exact in (True, False):
        def signature(item):
            return item["role"], item["label"], item["text"] if exact else ""

        by_key = {}
        for j, b in available.items():
            by_key.setdefault(signature(b), []).append(j)
        pairs = ((distance(a, available[j]), i, j) for i, a in pending.items()
                 for j in by_key.get(signature(a), ()))
        for _, i, j in sorted(pairs):
            if i in pending and j in available:
                a, b = pending.pop(i), available.pop(j)
                if not exact:
                    yield dict(kind="TEXT_MISMATCH", ref=a, after=b)
    for a in pending.values():
        yield dict(kind="MISSING_CONTROL", ref=a)
    for b in available.values():
        yield dict(kind="EXTRA_CONTROL", after=b)


def render(out, ref, after, delta, boxes):
    font = ImageFont.load_default(size=20)
    width, height = ref.size
    sheet = Image.new("RGB", (max(2*width, 320), height+52), BG)
    draw = ImageDraw.Draw(sheet)
    for image, name, x in [(ref, "Ref", 0), (after, "After", sheet.width//2)]:
        sheet.paste(image, (x, 52))
        draw.text((x+12, 14), name, fill="white", font=font)
        for row in boxes:
            l, t, r, b = row["box"]
            color = COLORS[row["kind"]]
            draw.rectangle((x+l, 52+t, x+r-1, 52+b-1), outline=color, width=2)
            tag = f"#{row['id']}"
            w = int(draw.textlength(tag, font=font)) + 10
            a, y = x+max(0, min(l, width-w)), 52+max(0, t-26)
            draw.rectangle((a, y, a+w, y+25), fill=color)
            draw.text((a+5, y+1), tag, fill=BG, font=font)
    sheet.save(out / "boxes.png")
    crops = []
    for row in boxes[:10]:
        l, t, r, b = row["box"]
        crops.append((max(0,l-CONTEXT), max(0,t-CONTEXT), min(width,r+CONTEXT), min(height,b+CONTEXT)))
    col = max([238] + [2*(r-l) for l, _, r, _ in crops])
    height = 50 + sum(2*(b-t)+48 for _, t, _, b in crops)
    strips = Image.new("RGB", (3*col, height), BG)
    draw = ImageDraw.Draw(strips)
    for i, name in enumerate(["Ref", "After", "4x Amplified Diff"]):
        draw.text((i*col+12, 13), name, fill="white", font=font)
    y = 50
    for row, crop in zip(boxes, crops):
        color = COLORS[row["kind"]]
        text = f"#{row['id']}  {row['kind']}   {row['box']}   {row['changed_px']} px"
        draw.text((12, y+4), text, fill=color, font=font)
        y += 34
        for i, image in enumerate((ref, after, delta)):
            tile = image.crop(crop)
            if i == 2:
                tile = tile.point(lambda n: min(255, 4*n))
            tile = tile.resize((2*tile.width, 2*tile.height), Image.Resampling.NEAREST)
            strips.paste(tile, (i*col+(col-tile.width)//2, y))
        y += tile.height+14
    strips.save(out / "crops.png")


def nearby(row, trees, scale):
    x, y, r, b = [v / scale for v in row["box"]]
    result = []
    for c in trees:
        if c.get("w", 0) <= 0 or c.get("h", 0) <= 0:
            continue
        if c["x"] < r and c["x"]+c["w"] > x and c["y"] < b and c["y"]+c["h"] > y:
            name = c["label"] or c["text"] or c["role"]
            if name not in result:
                result.append(name)
    return result


def trend(path, current):
    if not path or not path.is_file():
        return None
    prior = json.loads(path.read_text())
    # Changing reference pixels or geometry invalidate an apparent improvement.
    if prior.get("reference") != current["reference"] or prior.get("size") != list(current["size"]):
        return {"comparable": False}
    return dict(comparable=True, **{key: n - prior["counts"][key] for key, n in current["counts"].items()})


def compare(ref, after, out, ref_tree=None, after_tree=None, scale=1, previous=None):
    if ref.size != after.size:
        raise ValueError(f"capture sizes differ: {ref.size} vs {after.size}")
    if bool(ref_tree) != bool(after_tree):
        raise ValueError("supply both --ref-tree and --after-tree")
    left, a = foreground(ref)
    right, b = foreground(after)
    delta = ImageChops.difference(ref, after)
    diff = mask(delta)
    boxes = [classify(box, n, left, right, delta) for box, n in components(diff)]
    boxes.sort(key=lambda row: (list(COLORS).index(row["kind"]), -row["changed_px"]))
    if scale <= 0:
        raise ValueError("control coordinate scale must be positive")
    first = controls(ref_tree) if ref_tree else []
    second = controls(after_tree) if after_tree else []
    for i, row in enumerate(boxes, 1):
        row["id"] = i
        row["controls"] = nearby(row, first + second, scale)
    changes = list(control_diff(first, second))
    counts = Counter(row["kind"] for row in boxes + changes)
    counts = {key: counts[key] for key in (*COLORS, "MISSING_CONTROL", "EXTRA_CONTROL", "TEXT_MISMATCH")}
    counts["pixels"] = diff.histogram()[255]
    result = dict(size=ref.size, ref_bg=a, after_bg=b, threshold=THRESHOLD, dilation=RADIUS,
                  changed_px=counts["pixels"], boxes=boxes, controls=changes, counts=counts,
                  reference=hashlib.sha256(ref.tobytes()).hexdigest(), control_scale=scale)
    result["delta"] = trend(previous, result)
    out.mkdir(parents=True, exist_ok=True)
    render(out, ref, after, delta, boxes)
    (out / "summary.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for side in ("ref", "after"):
        parser.add_argument(side, type=Path)
        parser.add_argument("--"+side+"-tree", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--scale", type=float, default=1, help="image pixels per control-tree unit")
    parser.add_argument("--previous", type=Path, help="previous summary.json with the same reference")
    args = parser.parse_args()
    with Image.open(args.ref) as ref, Image.open(args.after) as after:
        result = compare(ref.convert("RGB"), after.convert("RGB"), args.out, args.ref_tree, args.after_tree,
                         args.scale, args.previous)
    counts = result["counts"]
    delta = result["delta"]
    print(" ".join(f"{key}={value}" + (f"({delta[key]:+d})" if delta and delta["comparable"] else "")
                   for key, value in counts.items()))
    if delta and not delta["comparable"]:
        print("Reference changed. Independent measurement.")
    print("  #  kind      left  top right bottom    diff    ref  after    IoU  FG MAE      dy")
    for row in result["boxes"]:
        coords = "".join(f"{n:5d}" for n in row["box"])
        stats = "".join(f"{row[k]:8}" if row[k] is not None else "       -" for k in ("iou","fg_mae","dy"))
        print(f"#{row['id']:<3} {row['kind']:<8} {coords} {row['changed_px']:7} {row['ref_px']:6} {row['after_px']:6} {stats}", ' | '.join(row['controls']))
    for change in result["controls"]:
        print(change["kind"], json.dumps({k:v for k,v in change.items() if k != "kind"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
