"""Link Windows releases with the static MSVC runtime used by packaged helpers."""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess as sp

from lab import GUI, require, windows_subsystem


def configure(env, scratch):
    # UPSTREAM(blood/static-msvc-crt): Blood passes explicit DLL runtime flags to Clang and
    # removes CCC_OVERRIDE_OPTIONS. Change only the runtime selection, in a driver that
    # starts the real compiler, and never the global environment.
    substitutions = {
        "-fms-runtime-lib=dll": "-fms-runtime-lib=static",
        "-lmsvcrt": "-llibcmt",
        "-lvcruntime": "-llibvcruntime",
        "-lucrt": "-llibucrt",
    }
    options = "#" + " ".join(f"s/^{flag}$/{replacement}/" for flag, replacement in substitutions.items())
    clang = shutil.which(env.get("BLOOD_CC") or "clang.exe")
    require(clang, "install Clang or set BLOOD_CC")
    driver = scratch / "blood-clang.exe"
    driver.parent.mkdir(parents=True, exist_ok=True)
    sp.run([clang, "-O2", "-Wall", "-Wextra", "-Werror", "-D_CRT_SECURE_NO_WARNINGS", f"-DCLANG=L{json.dumps(clang)}",
            f"-DOPTIONS=L{json.dumps(options)}", Path(__file__).with_name("windows_clang.c"), "-o", driver], check=True, env=env)
    env["BLOOD_CC"] = str(driver)
    # UPSTREAM(blood/static-msvc-crt): the driver's flags are not part of the C object cache key.
    for key in ("BLOOD_DB", "BLOOD_CACHE_DIR"):
        env[key] = str(Path(env[key]) / "poracode-static-msvc-v2")


def finish(env, helper, target):
    subsystem = windows_subsystem(target)
    if helper in GUI:
        # UPSTREAM(blood/gui-subsystem): keep the CRT entry point and the inherited standard handles, but
        # prevent console creation when launched by a GUI owner.
        if subsystem == 3:
            editbin = shutil.which("editbin.exe")
            require(editbin, "build inside an MSVC x64 developer prompt with EDITBIN")
            sp.run([editbin, "/NOLOGO", "/SUBSYSTEM:WINDOWS", target], check=True, env=env)
        require(windows_subsystem(target) == 2, "staged helper is not a GUI subsystem image")
    else:
        require(subsystem == 3, "expected a console executable")

    dumpbin = shutil.which("dumpbin.exe")
    require(dumpbin, "build inside an MSVC x64 developer prompt with DUMPBIN")
    imports = sp.check_output([dumpbin, "/NOLOGO", "/DEPENDENTS", target], env=env)
    names = {line.strip().lower() for line in imports.splitlines() if line.strip().lower().endswith(b".dll")}
    require(b"kernel32.dll" in names, "empty PE import inspection")
    runtimes = sorted(dll for dll in names if re.match(rb"(vcruntime|msvcp|msvcr|ucrtbase|api-ms-win-crt-)", dll))
    require(not runtimes, f"{helper} still imports a dynamic MSVC runtime: {runtimes}")
    print(f"{helper}: verified x64 PE subsystem and static runtime", flush=True)
