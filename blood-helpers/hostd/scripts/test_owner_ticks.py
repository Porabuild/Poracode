"""Run the Windows tick conversion against a fake Win32 clock on POSIX."""

import os
import subprocess as sp
import tempfile
from pathlib import Path


def main():
    source = Path(__file__).resolve().parents[1] / "bin/owner_file.c"
    with tempfile.TemporaryDirectory(prefix="poracode-ticks-") as name:
        work = Path(name)
        (work / "windows.h").write_text("""
#ifdef _DLL
#error static runtime required
#endif
#ifndef WIN32_LEAN_AND_MEAN
#error lean headers required
#endif
typedef void *HANDLE;
typedef int BOOL;
typedef struct { unsigned dwLowDateTime, dwHighDateTime; } FILETIME;
#define PROCESS_QUERY_LIMITED_INFORMATION 0x1000
#define FALSE 0
static int closed;
static HANDLE OpenProcess(int access, int inherit, unsigned pid) {
    return access == 0x1000 && !inherit && pid ? &closed : 0;
}
static BOOL GetProcessTimes(HANDLE h, FILETIME *created, FILETIME *e, FILETIME *k, FILETIME *u) {
    created->dwLowDateTime = 0xd53e8000u;
    created->dwHighDateTime = 0x019db1deu;
    return !closed;
}
static void CloseHandle(HANDLE h) { ++closed; }
""")
        (work / "test.c").write_text("""
#include "owner_file.c"
int main(void) {
    if (pc_hd_process_ticks(0) != 0) return 1;
    // 1970-01-01 in DateTime ticks.
    if (pc_hd_process_ticks(1) != 621355968000000000ULL) return 2;
    if (pc_hd_process_ticks(1) != 0 || closed != 2) return 3;
    return 0;
}
""")
        sp.run(
            [
                os.environ.get("CC", "cc"),
                "-std=c11",
                "-D_WIN32",
                "-D_DLL",
                "-I",
                name,
                "-I",
                source.parent,
                "test.c",
                "-o",
                "ticks",
            ],
            cwd=work,
            check=True,
        )
        sp.run([work / "ticks"], cwd=work, check=True)
        print("Windows process ticks, static headers and handle cleanup OK")


if __name__ == "__main__":
    main()
