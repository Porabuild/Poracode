"""Record only original Rust executable tests run successfully on both arms."""
import collections
import re
import subprocess as sp
import sys
import tempfile

from lab import ROOT, TMP, identical, require


def paired(pair):
    argv = [sys.executable, "-u", str(ROOT / "scripts/rust_contracts.py"), pair.helper, "--arm", "both", "--extended"]
    print(f"{pair.helper}: running original executable contracts on both arms", flush=True)
    with tempfile.TemporaryFile(dir=TMP) as out:
        result = sp.run(argv, cwd=ROOT, stdout=out, stderr=sp.STDOUT)
        out.seek(0)
        log = out.read().decode("utf-8", "replace")
    if result.returncode:
        # Keep the first failure locally. No child environment or raw test log
        # is copied into the redistributable evidence.
        path = TMP / ("contracts-" + pair.helper + "-failed.log")
        path.write_text(log, encoding="utf-8")
        raise AssertionError(f"unmodified {pair.helper} suite failed, see {path.name}")
    tests = collections.defaultdict(set)
    suite = None
    for line in log.splitlines():
        if match := re.match(r"^([\w-]+) (\w+)\.rs -> (rust|blood)$", line):
            helper, suite, arm = match.groups()
            identical("test runner", pair.helper, helper)
        elif suite and (match := re.search(r"\btest (\w+) \.\.\. ok\b", line)):
            tests[arm].add(f"upstream.{suite}.{match.group(1)}")
    identical("upstream executable test inventories", tests["rust"], tests["blood"])
    require(tests["rust"], "no upstream cases captured")
    for test in sorted(tests["rust"]):
        pair.record(test)
    print(f"{pair.helper}: {len(tests['rust'])} original binary contracts on each arm", flush=True)
