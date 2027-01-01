#!/usr/bin/env python3
"""Stage named native instances of the renderer's two variable Geist faces.

All three window systems accept a TTF file. File registration selects its
first descriptor and cannot reliably select a weight in a variable font.
This is a build step only. It never installs fonts in a user or system store.
"""
from pathlib import Path
import hashlib
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
FONTS = ROOT / "src/renderer/fonts"
LICENSE = ROOT / "android/app/src/main/res/raw/geist_font_license.txt"
WEIGHTS = {"Geist": (300, 400, 500, 600, 700), "GeistMono": (400,)}
REQUIRES = ("fonttools==4.69.1", "brotli==1.2.1")


def numbered_faces():
    return [f"TableFigures-{w}.ttf" for w in WEIGHTS["Geist"]]


# UPSTREAM(blood/tabular-features): Stage the font's own tnum substitutions for native hosts that ignore feature bits.
def emit_figures(font, destination, weight):
    from fontTools.ttLib import TTFont

    # Keep styles, metrics, outlines and all non-numeric code points. A separate
    # family and PostScript identity prevent collisions with the original face.
    before = font.getBestCmap().copy()
    gsub = font["GSUB"].table
    feature = next(f.Feature for f in gsub.FeatureList.FeatureRecord if f.FeatureTag == "tnum")
    digits = range(ord("0"), ord("9") + 1)
    target = {cp: before[cp] for cp in digits}
    for index in feature.LookupListIndex:
        for sub in gsub.LookupList.Lookup[index].SubTable:
            target = {cp: sub.mapping.get(glyph, glyph) for cp, glyph in target.items()}
    for cmap in font["cmap"].tables:
        if cmap.isUnicode():
            cmap.cmap.update((cp, glyph) for cp, glyph in target.items() if cp in cmap.cmap)
    names = font["name"]
    for entry in names.names:
        if entry.nameID in (1, 3, 4, 6, 16, 18, 21, 25):
            identity = f"TableFigures-{weight}" if entry.nameID in (3, 6, 25) else f"Table Figures {weight}"
            entry.string = identity.encode(entry.getEncoding())
    font.save(destination)
    with TTFont(destination) as variant:
        assert variant.getBestCmap() == {**before, **target}
        assert len(set(target.values())) == 10
        assert len({variant["hmtx"][glyph][0] for glyph in target.values()}) == 1
        assert variant["name"].getDebugName(6) == f"TableFigures-{weight}"
        assert variant["OS/2"].usWeightClass == weight


# UPSTREAM(blood/native-tracking): Bake the renderer heading's 0.12em tracking into the bundled semibold advances.
def emit_heading(source, destination):
    from fontTools.ttLib import TTFont

    with TTFont(source, recalcTimestamp=False) as font:
        step = round(font["head"].unitsPerEm * 0.12)
        metrics = font["hmtx"].metrics
        for glyph, (width, bearing) in metrics.items():
            if width:
                metrics[glyph] = (width + step, bearing)
        for record in font["name"].names:
            if record.nameID in (1, 3, 4, 6, 16, 18, 21, 25):
                record.string = "TrackedHeading".encode(record.getEncoding())
        font.save(destination)
    with TTFont(destination) as result:
        assert result["name"].getDebugName(6) == "TrackedHeading"
        assert result["hmtx"].metrics == metrics


# UPSTREAM(blood/oblique-text): Stage an oblique Geist Medium for replaceable editor tabs.
def emit_preview(source, destination):
    from math import radians, tan
    from fontTools.pens.recordingPen import DecomposingRecordingPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    from fontTools.ttLib import TTFont

    # Chromium synthesizes italics from the upright family. Keep every
    # advance intact and give the transformed face its own local identity.
    with TTFont(source, recalcTimestamp=False) as font:
        original = font.getGlyphSet()
        advances = {k: v[0] for k, v in font["hmtx"].metrics.items()}
        transformed = {}
        for name in font.getGlyphOrder():
            recording = DecomposingRecordingPen(original)
            original[name].draw(recording)
            pen = TTGlyphPen(None)
            recording.replay(TransformPen(pen, (1, 0, tan(radians(14)), 1, 0, 0)))
            transformed[name] = pen.glyph()
        for name, glyph in transformed.items():
            font["glyf"][name] = glyph
            glyph.recalcBounds(font["glyf"])
            font["hmtx"][name] = (advances[name], glyph.xMin)
        for record in font["name"].names:
            if record.nameID in (1, 3, 4, 6, 16, 18, 21, 25):
                record.string = "PreviewOblique".encode(record.getEncoding())
        font["post"].italicAngle = -14
        font.save(destination)
    with TTFont(destination) as result:
        assert result["name"].getDebugName(6) == "PreviewOblique"
        assert result["OS/2"].usWeightClass == 500
        assert {k: v[0] for k, v in result["hmtx"].metrics.items()} == advances


def emit(out):
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont

    for family, weights in WEIGHTS.items():
        path = FONTS / (family + "-Variable.woff2")
        for weight in weights:
            with TTFont(path, recalcTimestamp=False) as source:
                assert "wght" in {axis.axisTag for axis in source["fvar"].axes}
                coverage = source.getBestCmap().keys()
                font = instantiateVariableFont(source, {"wght": weight}, inplace=True, updateFontNames=True)
                font.flavor = None
                font.recalcTimestamp = False
                target = out / f"{family}-{weight}.ttf"
                font.save(target)
                with TTFont(target) as result:
                    assert "fvar" not in result and result["OS/2"].usWeightClass == weight
                    assert coverage == result.getBestCmap().keys()
                    assert result["name"].getDebugName(1).replace(" ", "").startswith(family)
                if family == "Geist":
                    emit_figures(font, out / f"TableFigures-{weight}.ttf", weight)
    emit_heading(out / "Geist-600.ttf", out / "TrackedHeading.ttf")
    emit_preview(out / "Geist-500.ttf", out / "PreviewOblique.ttf")
    shutil.copyfile(LICENSE, out / "OFL.txt")


def stage(destination):
    directory = destination / "fonts"
    directory.mkdir(exist_ok=True, parents=True)
    digest = hashlib.sha256(Path(__file__).read_bytes())
    for path in [LICENSE, *(FONTS / f"{family}-Variable.woff2" for family in WEIGHTS)]:
        digest.update(path.read_bytes())
    files = [f"{family}-{weight}.ttf" for family, weights in WEIGHTS.items() for weight in weights] + numbered_faces() + ["TrackedHeading.ttf", "PreviewOblique.ttf", "OFL.txt"]

    def key(folder):
        current = digest.copy()
        for name in files:
            current.update((folder / name).read_bytes())
        return current.hexdigest()

    stamp = directory / "source.sha256"
    if stamp.exists() and all((directory / f).is_file() for f in files) and stamp.read_text() == key(directory):
        return
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        target = Path(tmp)
        # Reuse an existing Python environment when it already provides the
        # exact versions. uv's isolated environment requires no global changes.
        from importlib.metadata import version, PackageNotFoundError
        try:
            local = all(version(d.split("==")[0]) == d.split("==")[1] for d in REQUIRES)
        except PackageNotFoundError:
            local = False
        if local:
            emit(target)
        else:
            subprocess.run(["uv", "run", "--no-project", "--with", ",".join(REQUIRES),
                            "python", str(Path(__file__).resolve()), "--emit", str(target)], check=True)
        for file in files:
            (target / file).replace(directory / file)
        stamp.write_text(key(directory))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--emit":
        emit(Path(sys.argv[2]))
    else:
        stage(Path(sys.argv[1]))
