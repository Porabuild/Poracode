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
# UPSTREAM(blood/metal-text): Keep the authored weights while the Metal atlas renders slightly thinner stems.
WEIGHTS = {"Geist": (300, 400, 500, 600, 700), "GeistMono": (400,)}
REQUIRES = ("fonttools==4.69.1", "brotli==1.2.1")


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
    shutil.copyfile(LICENSE, out / "OFL.txt")


def stage(destination):
    directory = destination / "fonts"
    directory.mkdir(exist_ok=True, parents=True)
    digest = hashlib.sha256(Path(__file__).read_bytes())
    for path in [LICENSE, *(FONTS / f"{family}-Variable.woff2" for family in WEIGHTS)]:
        digest.update(path.read_bytes())
    files = [f"{family}-{weight}.ttf" for family, weights in WEIGHTS.items() for weight in weights] + ["OFL.txt"]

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
