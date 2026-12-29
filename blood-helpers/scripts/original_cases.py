"""Record only original Rust executable tests run successfully on both arms."""
import collections
import re
import subprocess as sp
import sys
import tempfile

from lab import ROOT, TMP, identical, require
from rust_contracts import SUPERSEDED


# These integration files also contain library-only tests. Running them in
# both test executables cannot establish parity for the selected binary.
LIBRARY_ONLY = {
    "credstore": {"cli.windows_record_filename_keeps_the_legacy_prefix_invariant"},
    "git-helper": {"allocator_init.configure_process_libgit2_sets_allocator_purge_delay_and_bounds",
                   "daemon_integration.contained_symlinks_and_root_replacement_are_resolved_on_each_listing"},
    "mcp-relay": {"modes.scoped_launch_rejects_relative_oversized_and_linked_files"},
}


def executable_case(helper, rust_test):
    if not rust_test.startswith("tests/") or helper == "relay-server":
        return None
    case = rust_test.removeprefix("tests/").replace(".rs::", ".")
    if case.rsplit(".", 1)[1] in SUPERSEDED.get(helper, ()):
        return SUPERSEDED[helper][case.rsplit(".", 1)[1]]
    # Most forwarder tests call the library that the Rust image is made of.
    if helper == "hook" and not case.startswith("forwarder.binary_"):
        return None
    if helper == "usage-scanner" and case != "scanner.cli_handshake_and_scan_round_trip":
        return None
    if case in LIBRARY_ONLY.get(helper, ()):
        return None
    return "upstream." + case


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
    superseded = {test for test in tests["rust"] if test.rsplit(".", 1)[1] in SUPERSEDED.get(pair.helper, ())}
    tests["rust"] -= superseded
    identical("upstream executable test inventories", tests["rust"], tests["blood"])
    require(tests["rust"], "no upstream cases captured")
    matched = 0
    for test in sorted(tests["rust"]):
        suite, name = test.removeprefix("upstream.").split(".", 1)
        if executable_case(pair.helper, f"tests/{suite}.rs::{name}"):
            pair.record(test)
            matched += 1
    require(matched, "no original binary contracts executed")
    print(f"{pair.helper}: {matched} original binary contracts on each arm", flush=True)
