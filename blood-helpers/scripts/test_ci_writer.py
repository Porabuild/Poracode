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
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

# Match direct script execution when unittest imports this file from the repo root.
with patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
    import ci_writer
    import hostdb_migrations
    from lab import ROOT, source_paths, HELPERS

BUILD = runpy.run_path(str(ROOT.parent / "scripts/build-blood-helpers.py"))


class WriterSchedule(unittest.TestCase):
    def test_receipt_inputs(self):
        for helper in HELPERS:
            inputs = source_paths(helper) | source_paths(helper, rust=True)
            self.assertNotIn(Path(BUILD["__file__"]), inputs)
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
        defaults = ci_writer.hostdb_run.WORKERS, hostdb_migrations.WORKERS
        for parts, seeds in ci_writer.groups("win32"):
            with self.subTest(parts=parts), patch.object(sys, "platform", "win32"), \
                    patch.object(ci_writer, "Pair") as pair, patch.object(verify, "SEEDS", ()), \
                    patch.object(verify, "rust_tool"), patch.object(verify, "run") as run:
                run.side_effect = lambda pair, selected: self.assertEqual(verify.SEEDS, seeds)
                ci_writer.compare(parts, seeds)
                run.assert_called_once_with(pair.return_value, parts)
                self.assertEqual((ci_writer.hostdb_run.WORKERS, hostdb_migrations.WORKERS), defaults)

    def test_group_caps_workers_before_the_first_pool(self):
        driver = ci_writer.hostdb_run

        def verify_limits(pair, parts):
            self.assertEqual(driver.WORKERS, 2)
            self.assertEqual(hostdb_migrations.WORKERS, 2)
            self.assertEqual(driver.pool.cache_info().currsize, 0)
            driver.together([])
            driver.pool()

        self.addCleanup(driver.pool.cache_clear)
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(sys, "argv", ["ci_writer.py", folder, "--group", "0", "--workers", "2"]), \
                patch.object(driver, "WORKERS", 4), patch.object(hostdb_migrations, "WORKERS", 6), \
                patch.object(driver, "ThreadPoolExecutor") as threads, patch.object(driver, "atexit"), \
                patch.object(driver, "ProcessPoolExecutor") as processes, \
                patch.object(ci_writer, "Pair") as pair, patch.object(ci_writer.verify, "SEEDS", ()), \
                patch.object(ci_writer.verify, "run", side_effect=verify_limits) as run:
            pair.return_value = SimpleNamespace(hello=Mock(), cases={}, binaries=("rust", "blood"),
                                                source="source", reference="rust")
            ci_writer.main()
            run.assert_called_once()
            threads.assert_called_once_with(2)
            self.assertEqual(processes.call_args.args[0], 2)

    def test_workers_must_be_positive(self):
        for value in ("0", "-1", "1.5"):
            with self.subTest(value=value), tempfile.TemporaryDirectory() as folder:
                result = sp.run([sys.executable, "-B", ci_writer.__file__, folder, "--group", "0", "--workers", value],
                                capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("--workers", result.stderr)
                self.assertNotIn("unrecognized arguments", result.stderr)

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
        def worker(command, *, check):
            self.assertTrue(check)
            _, _, directory, group_flag, index, workers_flag, workers = command
            self.assertEqual(group_flag, "--group")
            self.assertEqual((workers_flag, workers), ("--workers", str(expected)))
            (Path(directory) / f"writer-{index}.json").write_text(json.dumps(reports[int(index)]))

        for platform, available, expected in (("linux", 4, 2), ("darwin", 3, 2), ("linux", 1, 1), ("win32", 4, 1)):
            reports = self.reports(platform)
            with self.subTest(platform=platform, available=available), patch.object(sys, "platform", platform), \
                    patch.object(ci_writer.hostdb_run, "WORKERS", available), \
                    patch.object(ci_writer.sp, "run", side_effect=worker) as run, patch.object(ci_writer, "check") as check, \
                    patch.object(sys, "argv", ["ci_writer.py", "--parallel"]):
                ci_writer.main()
                self.assertEqual(run.call_count, len(ci_writer.groups(platform)))
                check.assert_called_once_with(json.loads(json.dumps(reports)), platform)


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

    def schedule(self, platform, *, compare=True, computer_use=False, failures=()):
        build = BUILD["build"]
        calls = []

        def record(name):
            calls.append(name)
            if name in failures:
                raise ValueError(name)

        def run(python, script, *args, **kwargs):
            record(script)
            if script == "scripts/build.py":
                if windows and compare:
                    self.assertTrue(args)
                    self.assertNotIn("hostdb-writer", args)
                else:
                    writer_path.touch()

        def cargo(triple, *args, **kwargs):
            record(triple)
            return ROOT

        def together(tasks):
            try:
                BUILD["together"](tasks)
            finally:
                # Record the join even on failure, without relying on thread timing.
                calls.append(set(tasks))

        windows = platform == "win32"
        writer = Mock(side_effect=lambda **k: record("writer"))
        with tempfile.TemporaryDirectory(prefix="poracode-schedule-") as folder:
            workspace = Path(folder)
            (workspace / "bin").mkdir()
            writer_path = workspace / "bin/poracode-hostdb-writer"
            if windows and compare:
                writer_path.with_suffix(".exe").touch()
            with patch.dict(
                build.__globals__, WORKSPACE=workspace, sys=SimpleNamespace(platform=platform, executable=sys.executable),
                os=SimpleNamespace(name="nt" if windows else "posix"),
                run=run, cargo=cargo, together=together, ensure_cached=lambda *a: ROOT, linux_prefix=lambda: ROOT,
                build_hostd=lambda **k: record("daemon"), verify_cli=lambda: record("CLI"),
                verify_hostd=lambda: record("hostd"), verify_hostdb=writer,
            ):
                if computer_use:
                    BUILD["qualify_with_computer_use"](SimpleNamespace(qualify=compare, computer_use=["--verify"]))
                else:
                    build(prepared_writer=compare and windows, compare=compare)
        if compare and not windows:
            writer.assert_called_once_with(parallel=True)
        else:
            writer.assert_not_called()
        return calls

    def test_build_and_comparison_order(self):
        for platform in ("linux", "darwin", "win32"):
            for compare in (True, False):
                with self.subTest(platform=platform, compare=compare):
                    calls = self.schedule(platform, compare=compare)
                    self.assertEqual(calls[1], "scripts/build.py")
                    self.assertEqual(calls.count("daemon"), 1)
                    if platform == "darwin":
                        self.assertLess(calls.index("scripts/build.py"), calls.index("x86_64-apple-darwin"))
                        self.assertLess(calls.index("x86_64-apple-darwin"), calls.index("scripts/macos_universal.py"))
                        self.assertLess(calls.index("scripts/macos_universal.py"), calls.index("daemon"))
                    self.assertEqual(calls.count("CLI"), int(compare))
                    self.assertEqual(calls.count("hostd"), int(compare))
                    if compare:
                        self.assertLess(calls.index("daemon"), calls.index("hostd"))
                        expected = [{"finish and compare hostd", "compare CLI"}]
                        if platform != "win32":
                            expected.append("writer")
                        self.assertEqual(calls[-len(expected):], expected)

    def test_writer_waits_for_both_pools(self):
        for platform in ("linux", "darwin", "win32"):
            for compare in (True, False):
                with self.subTest(platform=platform, compare=compare):
                    calls = self.schedule(platform, compare=compare, computer_use=True)
                    self.assertEqual(calls.count("blood-helpers/computer-use-helper/stage.py"), 1)
                    joined = calls.index({"computer-use", "helpers"})
                    if compare:
                        self.assertLess(calls.index("daemon"), calls.index("hostd"))
                        self.assertLess(calls.index("hostd"), joined)
                        self.assertLess(calls.index("CLI"), joined)
                        self.assertLess(calls.index({"finish and compare hostd", "compare CLI"}), joined)
                    self.assertEqual(calls[joined + 1:], ["writer"] if compare and platform != "win32" else [])

    def test_built_writer_still_runs_and_reports_all_failures(self):
        stage = "blood-helpers/computer-use-helper/stage.py"
        for platform in ("linux", "darwin"):
            for computer_use, failures in (
                (False, ["CLI", "writer"]),
                (False, ["hostd", "writer"]),
                (True, [stage, "writer"]),
                (True, [stage, "daemon", "CLI", "writer"]),
            ):
                with self.subTest(platform=platform, failures=failures):
                    with self.assertRaises(ExceptionGroup) as caught:
                        self.schedule(platform, computer_use=computer_use, failures=failures)
                    self.assertEqual([str(e) for e in caught.exception.exceptions], failures)

    def test_no_writer_after_failed_build(self):
        with self.assertRaises(ExceptionGroup) as caught:
            self.schedule("linux", computer_use=True, failures=("scripts/build.py", "writer"))
        self.assertEqual([str(e) for e in caught.exception.exceptions], ["scripts/build.py"])


if __name__ == "__main__":
    unittest.main()
