"""Prove a named behavior test catches each fault in an isolated workspace."""

import argparse
import hashlib
import json
import os
import platform
import re
import subprocess as sp
import tempfile
from pathlib import Path

import adapters
import changes
import edges
import guard_changes
import mock_changes
from fixtures import workspace
from parity import obligations, read


def fingerprint(data):
    return hashlib.sha256(data).hexdigest()


def test_names(helper):
    tests = {}
    for path in sorted(helper.rglob("*.blood")):
        for name in re.findall(r'^test "([^"]+)"', path.read_text(), re.MULTILINE):
            if name in tests:
                raise ValueError(f"duplicate test name: {name}")
            tests[name] = path
    return tests


def mock_test(name):
    import guard_cases
    import mock_host
    import retirement
    import streaming

    modules = (guard_cases, mock_host, retirement, streaming)
    tests = [getattr(module, name) for module in modules if hasattr(module, name)]
    if len(tests) != 1 or not callable(tests[0]):
        raise ValueError(f"unknown or ambiguous mock scenario: {name}")
    return tests[0]


def cases(helper):
    seen = set()
    tests = test_names(helper)
    for kind, group in [
        ("blood", changes.BLOOD + guard_changes.BLOOD + edges.BLOOD),
        ("adapter", guard_changes.NATIVE),
        ("mock", mock_changes.CASES),
    ]:
        for key, prefix, source, before, after in group:
            name = kind + "." + key
            if name in seen:
                raise ValueError("duplicate mutation " + name)
            seen.add(name)
            if kind == "blood":
                found = [n for n in tests if n.startswith(prefix)]
                if len(found) != 1:
                    raise ValueError(f"ambiguous test prefix {prefix}: {found}")
                test = found[0]
                test_file = tests[test]
            elif kind == "mock":
                test = prefix
                test_file = helper / "tests" / (mock_test(test).__module__ + ".py")
            else:
                test = prefix
                test_file = helper / "tests/darwin" / (test + adapters.extension(test))
            path = helper / (source if Path(source).suffix else source + ".blood")
            original = path.read_text()
            if (
                "tests" in path.parts
                or path.name.endswith("_tests.blood")
                or before == after
                or original.count(before) != 1
            ):
                raise ValueError(f"{name} must edit one production expression: found {original.count(before)}")
            yield name, test, test_file, path, original, original.replace(before, after)


def guarded(work, env, test, mutated):
    output = sp.run(
        ["blood", "test", "--guard", "-k", test, "computer-use-helper"],
        cwd=work,
        env=env,
        stdout=sp.PIPE,
        stderr=sp.STDOUT,
        text=True,
        check=False,
        timeout=120,
    )
    log = output.stdout
    if mutated:
        ok = (
            output.returncode != 0
            and "failed=1" in log
            and "refused=0" in log
            and test in log
            and "executed=1" in log
            and "blood failure" in log
        )
    else:
        ok = output.returncode == 0 and "executed=1" in log and "passed=1" in log and "refused=0" in log
    if not ok:
        raise AssertionError(f"{test} unexpected outcome, mutated={mutated}\n{log[-1000:]}")


def native(helper, output, test, mutated):
    binary = output / test
    adapters.compile_adapter(helper, test, binary)
    result = adapters.exercise(binary)
    if mutated:
        if result.returncode != 86 or b"Assertion failed" not in result.stderr:
            raise AssertionError(f"expected a failing native assertion in {test}: {result.stderr[:300]!r}")
    elif result.returncode != 0:
        raise AssertionError(f"baseline failed in {test}: {result.stderr[:300]!r}")


def mock_image(helper, root, test, path, original, broken, mutated):
    import mock_host

    binary = root / "mock"
    patch = (path.relative_to(helper), original, broken) if mutated else None
    mock_host.build(binary, patch)
    run_test = mock_test(test)
    try:
        run_test(binary)
    except AssertionError:
        if mutated:
            return
        raise
    if mutated:
        raise AssertionError("mock test did not catch the fault")


def receipt(helper, name, test, test_file, path, original, broken):
    result = {
        "test": test,
        "testPath": test_file.relative_to(helper).as_posix(),
        "path": path.relative_to(helper).as_posix(),
        "sourceSha256": fingerprint(original.encode()),
        "mutantSha256": fingerprint(broken.encode()),
        "testSha256": fingerprint(test_file.read_bytes()),
    }
    dependencies = []
    if name.startswith("mock."):
        dependencies.extend(
            ["tests/mock_host.py", "backend/mock/desktop.c", "backend/mock/guard.c", "backend/mock/fixture.h"]
        )
        if test in ("abandoned_guard", "unread_guard", "congested_guard"):
            dependencies.append("tests/guard_cases.py")
        if test_file.name == "streaming.py":
            dependencies.append("tests/retirement.py")
    if name.startswith("adapter."):
        dependencies.append("tests/darwin/expect.h")
    if test == "portable":
        dependencies.append("tests/keymap.h")
    if dependencies:
        result["inputs"] = {
            entry: fingerprint((helper / entry).read_bytes())
            for entry in dependencies
            if entry != result["testPath"]
        }
    return result


def run(output, pattern, resume=False):
    if not __debug__:
        raise ValueError("assertions are required")
    with tempfile.TemporaryDirectory(prefix="cu-mutate-") as raw:
        root = Path(raw)
        work = root / "workspace"
        helper = workspace(work)
        env = dict(os.environ, BLOOD_DB=str(root / "db"))
        version = sp.check_output(["blood", "--version"], env=env, cwd=work, text=True).strip()
        if not version.startswith("blood 0.0.30 "):
            raise ValueError("wrong toolchain")
        metadata = {"compiler": version, "system": platform.system(), "machine": platform.machine()}
        history = {}
        if resume and output.exists():
            previous = json.loads(output.read_text())
            if previous["environment"] == metadata:
                history = previous["killed"]
        checks = list(cases(helper))
        bindings = obligations(read(helper / "evidence/ledger.json"))
        selected = [(name, *rest) for name, *rest in checks if re.search(pattern, name)]
        if not selected:
            raise ValueError("no mutation cases selected")
        passed = set()
        rejected = []

        def exercise(case, mutated):
            name, test, _, path, original, broken = case
            if name.startswith("blood."):
                guarded(work, env, test, mutated)
            elif name.startswith("mock."):
                mock_image(helper, root, test, path, original, broken, mutated)
            else:
                native(helper, root, test, mutated)

        for case in selected:
            name, test, test_file, path, original, broken = case
            details = receipt(helper, name, test, test_file, path, original, broken)
            details["obligations"] = bindings.get(name, [])
            if history.get(name) == details:
                continue
            history.pop(name, None)

            if test not in passed:
                exercise(case, False)
                passed.add(test)
            try:
                if not name.startswith("mock."):
                    path.write_text(broken)
                exercise(case, True)
                history[name] = details
                print(f"killed {name} via {test}", flush=True)
            except (AssertionError, sp.CalledProcessError) as error:
                print(f"REJECTED {name}: {error}", flush=True)
                rejected.append(name)
            finally:
                path.write_text(original)
                output.write_text(
                    json.dumps({"environment": metadata, "killed": history}, indent=2, sort_keys=True) + "\n"
                )
        if rejected:
            raise SystemExit(f"unverified mutations: {rejected}")
        print(f"{len(selected)} mutations verified, {len(history)} recorded", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--match", default=".")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    run(args.output, args.match, args.resume)
