"""One fresh interpreter per sample, so the OS child high-water mark starts at zero."""
from __future__ import annotations

import importlib
import json
import os
from pathlib import Path
import resource
import sys

from lab import HELPERS, SYSTEM, isolated, require


def main():
    helper, name, directory = sys.argv[1:]
    require(helper in HELPERS, "unknown workload")
    workload = importlib.import_module("verify_" + helper.replace("-", "_")).benchmark
    root = Path(directory).resolve()
    env = isolated(root)
    require(env["PORACODE_BASE_DIR"] == os.environ.get("PORACODE_BASE_DIR"), "expected a private fixture")
    require(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss == 0, "preexisting subprocess measurement")
    metric, value = workload(Path(name), root, env)
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    require(value > 0 and usage.ru_maxrss > 0, "missing workload measurement")
    print(json.dumps({metric: value, "hot_cpu_ms": (usage.ru_utime + usage.ru_stime) * 1000,
                      "hot_peak_bytes": usage.ru_maxrss * (1 if SYSTEM == "darwin" else 1024)}))


if __name__ == "__main__":
    main()
