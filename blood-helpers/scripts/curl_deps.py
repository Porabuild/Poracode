"""Stage the headers and static x64 library of a Schannel build on Windows."""
import os
import shutil
from pathlib import Path

from lab import ROOT, WINDOWS, require


def prepare():
    if not WINDOWS:
        return
    prefix = Path(os.environ.get("CURL_PREFIX", ROOT.parent.parent / "curl-prefix")).resolve()
    library = prefix / "lib/libcurl.lib"
    headers = prefix / "include/curl"
    require(library.is_file() and (headers / "curl.h").is_file(),
            "set CURL_PREFIX to the static Schannel libcurl install directory")
    dest = ROOT / "tls/vendor"
    (dest / "include/curl").mkdir(parents=True, exist_ok=True)
    (dest / "lib").mkdir(exist_ok=True)
    for header in sorted(headers.glob("*.h")):
        shutil.copyfile(header, dest / "include/curl" / header.name)
    shutil.copyfile(library, dest / "lib/libcurl.lib")
