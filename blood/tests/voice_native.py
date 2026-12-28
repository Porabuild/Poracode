"""Check the real desktop speech helper with a test-only device and no microphone access."""

import argparse
import hashlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import wave

from isolated_workspace import SOURCE, isolated_workspace, run_guarded

sys.path.insert(0, str(SOURCE / "scripts"))
import speech_native  # noqa: E402


def verify_engine(binary):
    if not binary.is_file() or binary.is_symlink():
        raise ValueError("Build the desktop client first")
    if sys.platform == "darwin":
        # A standalone executable must carry a purpose string before any
        # device could ask for access, even outside a macOS application.
        main = binary.parents[1] / "Poracode"
        import plistlib
        summary = subprocess.check_output(["otool", "-l", main], text=True)
        section = summary.split("sectname __info_plist", 1)[1].split("reloff", 1)[0].split()
        if section[section.index("segname") + 1] != "__TEXT":
            raise ValueError("Incorrect metadata section")
        size = int(section[section.index("size") + 1], 0)
        offset = int(section[section.index("offset") + 1])
        with main.open("rb") as stream:
            stream.seek(offset)
            raw = stream.read(size)
        if not plistlib.loads(raw).get("NSMicrophoneUsageDescription"):
            raise ValueError("Missing microphone usage description")


def sample(archive):
    if speech_native.digest(archive) != speech_native.DIGEST:
        raise ValueError("Unverified speech sample")
    with tarfile.open(archive, "r:gz") as source:
        path = f"whisper.cpp-{speech_native.REVISION}/samples/jfk.wav"
        with source.extractfile(path) as stream:
            data = stream.read(1024 * 1024)
    with wave.open(io.BytesIO(data), "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (16000, 1, 2):
            raise ValueError("Unexpected speech format")
        return wav.readframes(wav.getnframes())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True, help="Local ggml-tiny.en.bin")
    parser.add_argument("--archive", type=Path, required=True, help="Pinned source .tar.gz")
    args = parser.parse_args()
    with args.model.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != (
                "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f"):
            raise ValueError("Unexpected speech model")
    executable = "poracode-speech" + (".exe" if os.name == "nt" else "")
    engine = SOURCE.parent / "dist" / "desktop-blood" / "libexec" / executable
    verify_engine(engine)
    pcm = sample(args.archive)
    with isolated_workspace("speech") as (work, env):
        profile = Path(env["PORACODE_BASE_DIR"])
        installed = profile / "install" / "libexec"
        installed.mkdir(parents=True)
        shutil.copy2(engine, installed / executable)
        folder = profile / "voice" / "models"
        folder.mkdir(parents=True)
        shutil.copyfile(args.model, folder / "ggml-tiny.en.bin")
        (work.parent / "speech.raw").write_bytes(pcm)
        test = "packages/shell_desktop/voice_live_tests.blood"
        shutil.copyfile(SOURCE / "tests/voice_native.blood", work / test)
        shutil.copyfile(SOURCE / "tests/voice_fixture.c", work / "packages/shell_desktop/microphone.c")
        before = {p.relative_to(profile) for p in profile.rglob("*")}
        run_guarded(work, env, [test])
        if before != {p.relative_to(profile) for p in profile.rglob("*")}:
            raise RuntimeError("The recognizer persisted extra files")


if __name__ == "__main__":
    main()
