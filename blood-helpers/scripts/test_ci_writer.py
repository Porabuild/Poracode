"""Contract tests for the CI schedule. No compiler or live helper required."""
from collections import Counter
import copy
import json
from pathlib import Path
import runpy
import subprocess as sp
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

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
            self.assertEqual(len(plan), 4 if platform == "win32" else 2)
            cells = [(v, seed) for parts, seeds in plan if "migrations" in parts
                     for v in versions for seed in seeds]
            self.assertCountEqual(cells, [(v, seed) for v in versions for seed in (None, 0, 1, 2, 3)])
            parts = Counter(part for names, _ in plan for part in names)
            self.assertEqual(parts.pop("migrations"), 2 if platform == "win32" else 1)
            self.assertCountEqual(parts.elements(), set(verify.PARTS) - {"migrations"})

    def test_windows_keeps_custody_separate_and_splits_migration_seeds(self):
        verify = ci_writer.verify
        plan = ci_writer.groups("win32")
        self.assertEqual(plan[:3], [
            (("custody",), ()),
            (("migrations",), verify.SEEDS[:3]),
            (("migrations", "imports"), verify.SEEDS[3:]),
        ])
        parts, seeds = plan[3]
        self.assertEqual(parts[0], "history")
        self.assertEqual(seeds, ())

    def test_windows_runs_each_shard_in_one_sequential_call(self):
        verify = ci_writer.verify
        for parts, seeds in ci_writer.groups("win32"):
            with self.subTest(parts=parts), patch.object(sys, "platform", "win32"), \
                    patch.object(ci_writer, "Pair") as pair, patch.object(verify, "SEEDS", ()), \
                    patch.object(verify, "rust_tool"), patch.object(verify, "run") as run:
                run.side_effect = lambda pair, selected: self.assertEqual(verify.SEEDS, seeds)
                ci_writer.compare(parts, seeds)
                run.assert_called_once_with(pair.return_value, parts)

    def reports(self, platform):
        reports = []
        for parts, seeds in ci_writer.groups(platform):
            cases = {"migrate-empty" if seed is None else f"migrate-seed-{seed}": 84 for seed in seeds}
            reports.append(dict(platform=platform, parts=parts, cases=cases, source="source", reference="rust",
                                blood="writer", operations=["ping", "migrate", "stage_thread_transfer"]
                                if "names" in parts else [], accepted={"ping": 1} if "imports" in parts else {}))
        return reports

    def test_coverage_across_processes(self):
        for platform in ("win32", "linux", "darwin"):
            reports = self.reports(platform)
            rows = dict(modes={}, commands={}, errors={}, edges={}, rustTests={"t": ["migrate-empty"]}, platforms={})
            with patch.object(ci_writer.verify, "SYSTEM", "linux"), \
                    patch.object(ci_writer.verify, "ledger", return_value=rows), \
                    patch.object(ci_writer.hostdb_run, "ACCEPTED", {}):
                ci_writer.check(reports, platform)
                for key, value in (("blood", "different"), ("source", "different"), ("reference", "different"),
                                   ("parts", []), ("cases", {"migrate-empty": 83})):
                    broken = copy.deepcopy(reports)
                    report = next(r for r in broken if "migrate-empty" in r["cases"])
                    report[key] = value
                    with self.subTest(key=key), self.assertRaises(AssertionError):
                        ci_writer.check(broken, platform)
                for broken in (reports[:-1], reports + reports[:1], [{**r, "accepted": {}} for r in reports]):
                    with self.assertRaises(AssertionError):
                        ci_writer.check(broken, platform)
                rows["edges"]["missing"] = ["never ran"]
                with self.assertRaises(AssertionError):
                    ci_writer.check(reports, platform)

    def test_ubuntu_aggregates_only_windows_reports_and_uses_windows_ledger(self):
        reports = self.reports("win32")
        rows = dict(modes={}, commands={}, errors={}, edges={"exclusive": ["windows-only"]},
                    rustTests={}, platforms={"windows-only": ["windows"]})
        with tempfile.TemporaryDirectory() as folder, patch.object(ci_writer.sys, "platform", "linux"), \
                patch.object(ci_writer.verify, "SYSTEM", "linux"), patch.object(ci_writer.hostdb_run, "ACCEPTED", {}), \
                patch.object(ci_writer.verify, "ledger", return_value=rows), \
                patch.object(sys, "argv", ["ci_writer.py", "--platform", "win32", folder]):
            for i, report in enumerate(reports):
                (Path(folder) / f"writer-{i}.json").write_text(json.dumps(report))
            with self.assertRaisesRegex(AssertionError, "windows-only"):
                ci_writer.main()
            reports[0]["cases"]["windows-only"] = 1
            (Path(folder) / "writer-0.json").write_text(json.dumps(reports[0]))
            ci_writer.main()
            for group in (reports[:1], reports):
                for report in group:
                    report["platform"] = "linux"
                with self.assertRaisesRegex(AssertionError, "expected only win32"):
                    ci_writer.check(reports, "win32")

    def test_local_workers_follow_the_plan_and_check_their_reports(self):
        plan = ci_writer.groups(sys.platform)
        reports = self.reports(sys.platform)

        def worker(command, *, check):
            self.assertTrue(check)
            self.assertEqual(command[-2], "--group")
            i = int(command[-1])
            (Path(command[-3]) / f"writer-{i}.json").write_text(json.dumps(reports[i]))

        with patch.object(ci_writer.sp, "run", side_effect=worker) as run, patch.object(ci_writer, "check") as check, \
                patch.object(sys, "argv", ["ci_writer.py", "--parallel"]):
            ci_writer.main()
            self.assertEqual(run.call_count, len(plan))
            check.assert_called_once_with(json.loads(json.dumps(reports)), sys.platform)


class Qualification(unittest.TestCase):
    def test_writer_flags_are_exclusive(self):
        result = sp.run([sys.executable, "-B", BUILD["__file__"], "--verify-hostdb", "--parallel",
                         "--writer-shard", "0"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("not allowed with argument --parallel", result.stderr)

    def test_windows_writer_producer_and_shards_build_the_same_static_reference(self):
        build = BUILD["build_hostdb_reference"]
        with patch.object(sys, "platform", "win32"), patch("subprocess.run") as run:
            producer = build(stage_sources=True)
            commands = {c.args[0][1]: c for c in run.call_args_list}
            self.assertEqual(len(run.call_args_list), 2)
            self.assertEqual(commands["metadata"].args[0], ["cargo", "metadata", "--locked", "--format-version=1"])
            self.assertEqual(commands["build"].args[0][-2:], ("-p", "poracode-hostdb-writer"))
            self.assertEqual(commands["build"].args[0].count("-p"), 1)
            run.reset_mock()
            self.assertEqual(build(), producer)
            self.assertEqual(run.call_args_list, [commands["build"]])
        target = ci_writer.NATIVE / "target-blood-hostdb"
        self.assertEqual(producer["CARGO_TARGET_DIR"], str(target))
        self.assertEqual(producer["CARGO_BUILD_BUILD_DIR"], str(target))
        self.assertEqual(producer["RUST_BIN_DIR"], str(target / "x86_64-pc-windows-msvc/ci-release"))
        self.assertEqual(producer["CARGO_ENCODED_RUSTFLAGS"], "-C\x1ftarget-feature=+crt-static")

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

                def cargo(triple, *args, **kwargs):
                    calls.append(triple)
                    return ROOT

                build = BUILD["build"]
                together = Mock(wraps=BUILD["together"])
                writer = Mock(side_effect=lambda **k: calls.append("writer"))
                with patch.object(ci_writer.sys, "platform", platform), \
                        patch.dict(build.__globals__, run=record, cargo=cargo, together=together,
                                   ensure_cached=lambda *a: ROOT, linux_prefix=lambda: ROOT,
                                   build_hostd=lambda **k: calls.append("daemon"),
                                   verify_cli=lambda: calls.append("CLI"),
                                   verify_hostd=lambda: calls.append("hostd"),
                                   verify_hostdb=writer), \
                        patch("pathlib.Path.is_file", return_value=True), patch("shutil.which", return_value=None), \
                        patch.dict("os.environ"):
                    build(prepared_writer=compare and platform == "win32", compare=compare)
                self.assertEqual(calls[1], "scripts/build.py")
                self.assertEqual(calls.count("daemon"), 1)
                if platform == "darwin":
                    self.assertLess(calls.index("scripts/build.py"), calls.index("x86_64-apple-darwin"))
                    self.assertLess(calls.index("x86_64-apple-darwin"), calls.index("scripts/macos_universal.py"))
                    self.assertLess(calls.index("scripts/macos_universal.py"), calls.index("daemon"))
                self.assertEqual(calls.count("CLI"), int(compare))
                self.assertEqual(calls.count("hostd"), int(compare))
                self.assertEqual(calls.count("writer"), int(compare and platform != "win32"))
                if compare:
                    self.assertLess(calls.index("daemon"), calls.index("hostd"))
                    together.assert_called_once()
                    tasks = together.call_args.args[0]
                    self.assertEqual(len(tasks), 3 if platform == "linux" else 2)
                    if platform == "darwin":
                        self.assertLess(calls.index("CLI"), calls.index("writer"))
                        writer.assert_called_once_with(parallel=False)
                    elif platform == "linux":
                        writer.assert_called_once_with(parallel=True)


if __name__ == "__main__":
    unittest.main()
