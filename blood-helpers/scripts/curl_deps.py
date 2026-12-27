"""Stage matching headers and a static Schannel library on Windows."""
import os
from pathlib import Path

from lab import ROOT, WINDOWS, require
from libraries import stage_files

VERSION = "8.24.0"


def prepare():
    if not WINDOWS:
        return
    prefix = Path(os.environ.get("CURL_PREFIX", ROOT.parent.parent / "curl-prefix")).resolve()
    library = prefix / "lib/libcurl.lib"
    headers = prefix / "include/curl"
    require(library.is_file() and (headers / "curl.h").is_file() and (headers / "curlver.h").is_file(),
            "set CURL_PREFIX to the static Schannel libcurl install directory")
    version = " ".join((headers / "curlver.h").read_text(encoding="utf-8").split())
    require(f'#define LIBCURL_VERSION "{VERSION}"' in version, "unqualified libcurl header version")
    archive = library.read_bytes()
    require(archive.startswith(b"!<arch>\n") and b"Schannel" in archive and VERSION.encode() in archive,
            "expected the matching static Schannel library")
    require(b"__imp_ldap_init" not in archive, "set CURL_DISABLE_LDAP=ON and CURL_DISABLE_LDAPS=ON")
    files = {"include/curl/" + src.name: src for src in headers.glob("*.h")}
    files["lib/libcurl.lib"] = library
    stage_files("tls", files)
