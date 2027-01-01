"""Contract tests for the CI schedule. No compiler or live helper required."""
from collections import Counter
import copy
import runpy
import threading
import unittest
from unittest.mock import patch

import ci_writer
from lab import ROOT, source_paths, HELPERS

BUILD = runpy.run_path(str(ROOT.parent / "scripts/build-blood-helpers.py"))


class WriterSchedule(unittest.TestCase):
    def test_receipt_inputs(self):
        for helper in HELPERS:
            inputs = source_paths(helper)
            for name in ("ci_writer.py", "test_ci_writer.py"):
                self.assertNotIn(ROOT / "scripts" / name, inputs)

    def test_all_parts_and_seeds(self):
        verify = ci_writer.verify
        versions = verify.versions(ci_writer.NATIVE / "hostdb-writer")
        self.assertEqual(len(set(versions)), 84)
        for platform in ("win32", "linux", "darwin"):
            plan = ci_writer.groups(platform)
            self.assertEqual(len(plan), 3 if platform == "win32" else 2)
            cells = [(v, seed) for parts, seeds in plan if "migrations" in parts
                     for v in versions for seed in seeds]
            self.assertCountEqual(cells, [(v, seed) for v in versions for seed in (None, 0, 1, 2, 3)])
            parts = Counter(part for names, _ in plan for part in names)
            self.assertEqual(parts.pop("migrations"), 3 if platform == "win32" else 1)
            self.assertCountEqual(parts.elements(), set(verify.PARTS) - {"migrations"})

    def test_windows_runs_each_assigned_part_and_joins_both_failures(self):
        parts, seeds = ci_writer.groups("win32")[2]
        barrier = threading.Barrier(2, timeout=5)

        def fail(pair, selected):
            barrier.wait()
            self.assertEqual(ci_writer.verify.SEEDS, seeds)
            raise ValueError(selected)

        with patch.object(ci_writer.sys, "platform", "win32"), patch.object(ci_writer, "Pair"), \
                patch.object(ci_writer.verify, "SEEDS", ()), patch.object(ci_writer.verify, "rust_tool"), \
                patch.object(ci_writer.verify, "run", side_effect=fail), self.assertRaises(ExceptionGroup) as caught:
            ci_writer.compare(parts, seeds)
        self.assertEqual(len(caught.exception.exceptions), 2)
        self.assertCountEqual([p for exc in caught.exception.exceptions for p in exc.args[0]], parts)

    def test_coverage_across_processes(self):
        for platform in ("win32", "linux", "darwin"):
            reports = []
            for parts, seeds in ci_writer.groups(platform):
                cases = {"migrate-empty" if seed is None else f"migrate-seed-{seed}": 84 for seed in seeds}
                reports.append(dict(parts=parts, cases=cases, source="source", reference="rust", blood="writer",
                                    operations=["ping", "migrate", "stage_thread_transfer"] if "names" in parts else [],
                                    accepted={"ping": 1} if "imports" in parts else {}))
            rows = dict(modes={}, commands={}, errors={}, edges={}, rustTests={"t": ["migrate-empty"]}, platforms={})
            with patch.object(ci_writer.sys, "platform", platform), \
                    patch.object(ci_writer.verify, "ledger", return_value=rows), \
                    patch.object(ci_writer.hostdb_run, "ACCEPTED", {}):
                ci_writer.check(reports)
                for key, value in (("blood", "different"), ("source", "different"), ("reference", "different"),
                                   ("parts", []), ("cases", {"migrate-empty": 83})):
                    broken = copy.deepcopy(reports)
                    broken[0][key] = value
                    with self.subTest(key=key), self.assertRaises(AssertionError):
                        ci_writer.check(broken)
                for broken in (reports[:-1], reports + reports[:1], [{**r, "accepted": {}} for r in reports]):
                    with self.assertRaises(AssertionError):
                        ci_writer.check(broken)
                rows["edges"]["missing"] = ["never ran"]
                with self.assertRaises(AssertionError):
                    ci_writer.check(reports)


class Qualification(unittest.TestCase):
    def test_failure_does_not_hide_another_branch(self):
        barrier = threading.Barrier(2, timeout=5)

        def fail():
            barrier.wait()
            raise ValueError("boom")

        with self.assertRaises(ExceptionGroup) as caught:
            BUILD["together"]({"a": fail, "b": fail})
        self.assertEqual([str(e) for e in caught.exception.exceptions], ["boom", "boom"])

    def test_build_and_comparison_order(self):
        for platform in ("linux", "darwin", "win32"):
            for compare in (True, False):
                calls = []
                def record(*args, **kwargs):
                    calls.append(str(args[1]))

                build = BUILD["build"]
                with patch.object(ci_writer.sys, "platform", platform), \
                        patch.dict(build.__globals__, run=record, cargo=lambda *a, **k: ROOT,
                                   ensure_cached=lambda *a: ROOT, linux_prefix=lambda: ROOT,
                                   build_hostd=lambda **k: calls.append("daemon"),
                                   verify_cli=lambda: calls.append("CLI"),
                                   verify_hostd=lambda: calls.append("hostd"),
                                   verify_hostdb=lambda **k: calls.append("writer")), \
                        patch("pathlib.Path.is_file", return_value=True), patch("shutil.which", return_value=None), \
                        patch.dict("os.environ"):
                    build(prepared_writer=compare and platform == "win32", compare=compare)
                self.assertEqual(calls[0], "scripts/build.py")
                self.assertEqual(calls.count("daemon"), 1)
                if platform == "darwin":
                    self.assertLess(calls.index("scripts/macos_universal.py"), calls.index("daemon"))
                self.assertEqual(calls.count("CLI"), int(compare))
                self.assertEqual(calls.count("hostd"), int(compare))
                self.assertEqual(calls.count("writer"), int(compare and platform != "win32"))
                if compare:
                    self.assertLess(calls.index("daemon"), calls.index("hostd"))


if __name__ == "__main__":
    unittest.main()
