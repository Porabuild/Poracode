"""Let a finished program start on the oldest macOS that Poracode supports."""
import re
import subprocess as sp

# `minimumSystemVersion` in scripts/build-desktop-artifact.mjs.
OLDEST = "13.0"
# Imports that this version lacks would stop the program before it starts.
NEWER = re.compile(r"\b_(os_sync_\w+|strchrnul|memset_explicit|mkfifoat|mknodat|clonefileat_v2)\b")


def shown(*command):
    return sp.run(command, check=True, capture_output=True, text=True).stdout


def finish(path):
    """UPSTREAM(blood/macos-deployment-floor): 0.0.28 still writes minos above 13.0."""
    newer = sorted(set(NEWER.findall(shown("nm", "-u", "-arch", "all", path))))
    if newer:
        raise SystemExit(f"{path} needs functions that macOS {OLDEST} lacks: {', '.join(newer)}")
    sdk = re.search(r"sdk (\S+)", shown("vtool", "-show-build", path))[1]
    sp.run(["vtool", "-set-build-version", "macos", OLDEST, sdk, "-replace", "-output", path, path], check=True, stderr=sp.DEVNULL)
    sp.run(["codesign", "--force", "--sign", "-", path], check=True, stderr=sp.DEVNULL)
    if set(re.findall(r"minos (\S+)", shown("vtool", "-show-build", path))) != {OLDEST}:
        raise SystemExit(f"{path} still asks for a newer macOS")
