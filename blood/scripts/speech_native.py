"""Build the local desktop dictation engine. Weights load only on user demand."""

import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen


# ggml-org/whisper.cpp v1.9.6. Build a static CLI without servers,
# dynamic backends, system plug-ins or hardware-specific ISA selection.
REVISION = "96ec4d9823e9d0211944172da35f9f29134af990"
DIGEST = "4d46e659151f31535b3947e322a58b0c604d3cbe93dfb284294e989a19d25ad7"
URL = f"https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/{REVISION}"
LIMIT = 64 * 1024 * 1024


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def source_archive(folder):
    archive = folder / "source.tar.gz"
    if archive.is_file() and not archive.is_symlink() and digest(archive) == DIGEST:
        return archive
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        raw = Path(temp) / archive.name
        with urlopen(URL, timeout=60) as source, raw.open("xb") as out:
            if source.geturl() != URL:
                raise ValueError("Unexpected speech source redirect")
            while chunk := source.read(1024 * 1024):
                if out.tell() + len(chunk) > LIMIT:
                    raise ValueError("Oversized speech source")
                out.write(chunk)
        if digest(raw) != DIGEST:
            raise ValueError("Speech source failed integrity verification")
        raw.replace(archive)
    return archive


def compile_engine(archive, work, binary):
    with tarfile.open(archive, "r:gz") as source:
        entries = [item for item in source.getmembers() if item.isfile()]
        source.extractall(path=work, members=entries, filter="data")
    root = work / f"whisper.cpp-{REVISION}"
    build = work / "objects"
    flags = [
        "-DCMAKE_BUILD_TYPE=Release",
        "-DBUILD_SHARED_LIBS=OFF",
        "-DWHISPER_BUILD_IS_DEV=OFF",
        "-DWHISPER_BUILD_EXAMPLES=ON",
        "-DWHISPER_BUILD_TESTS=OFF",
        "-DWHISPER_BUILD_SERVER=OFF",
        "-DGGML_NATIVE=OFF",
        "-DGGML_BACKEND_DL=OFF",
        "-DGGML_CCACHE=OFF",
        "-DGGML_OPENMP=OFF",
    ]
    if platform.system() == "Darwin":
        flags.extend(["-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON", "-DGGML_ACCELERATE=ON"])
    if platform.system() == "Windows":
        flags.extend(["-A", "x64"])
    subprocess.run(["cmake", "-S", root, "-B", build, *flags], check=True)
    subprocess.run(["cmake", "--build", build, "--config", "Release", "--parallel", "2",
                    "--target", "whisper-cli"], check=True)
    results = list((build / "bin").rglob(binary))
    if len(results) != 1 or results[0].is_symlink():
        raise ValueError("Missing or ambiguous local speech binary")
    return results[0], root / "LICENSE"


def stage(dest):
    system = platform.system()
    arch = "x64" if system == "Windows" else platform.machine()
    cache = Path(os.environ["BLOOD_DB"]).resolve().parent / "speech" / f"{REVISION}-{system}-{arch}"
    if cache.is_relative_to(Path(__file__).resolve().parents[2]):
        raise ValueError("Speech compiler cache must be external")
    cache.mkdir(parents=True, exist_ok=True)
    suffix = ".exe" if os.name == "nt" else ""
    target = cache / ("poracode-speech" + suffix)
    notice = cache / "WHISPER-LICENSE.txt"
    stamp = cache / "binary.sha256"
    if not (target.is_file() and notice.is_file() and stamp.is_file() and
            not target.is_symlink() and digest(target) == stamp.read_text()):
        archive = source_archive(cache)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            workspace = Path(tmp)
            built, license_file = compile_engine(archive, workspace, "whisper-cli" + suffix)
            license_file.replace(notice)
            (workspace / "digest").write_text(digest(built))
            built.replace(target)
            (workspace / "digest").replace(stamp)
    helpers = dest / "libexec"
    helpers.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=helpers) as tmp:
        staged = Path(tmp) / target.name
        shutil.copy2(target, staged)
        if digest(staged) != stamp.read_text():
            raise ValueError("Local speech binary changed while staging")
        staged.replace(helpers / target.name)
    shutil.copyfile(notice, dest / notice.name)
