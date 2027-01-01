"""Show that the comparison of the storage writers can fail: test_verify_hostdb_writer.py

Two programs that are both dead, or that both crash, agree about everything. Each part has to notice
them. This needs the two built writers and takes seconds, because each part stops at the first one.
"""
import contextlib
from concurrent.futures import ThreadPoolExecutor
import io
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import hostdb_run
from hostdb_fixtures import database, empty
from hostdb_migrations import Upgrades
from hostdb_run import ANY, Dead, ended
from lab import WINDOWS, Pair
import nfkc_tables
import verify_hostdb_writer as verify

FAKE = """
import subprocess, sys
kind, broken, *command = sys.argv[1:]
if kind in ("reader", "writer"):
    import sqlite3
    db = sqlite3.connect(command[command.index("--database") + 1])
    try:
        if kind == "reader":
            db.execute("SELECT value FROM app_state WHERE key='schema_version'").fetchone()
        else:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT INTO app_state VALUES('writer','1')")
            db.execute("UPDATE conversation_search_meta SET generation='4.visual2'")
            db.commit()
    finally:
        db.close()
    sys.exit(0)
if kind == "dead" and broken in command[0]:
    sys.exit(3)
code = subprocess.run(command).returncode
if kind == "crash" and broken in command[0]:
    print("panic after the last reply", file=sys.stderr)
    code = 101
sys.exit(code)
"""
# These two compile and read files. They have tests of their own below.
WITHOUT_WRITERS = {"tables", "library"}
ONLY_POSIX = {"errors"}
# Where a program may start by another way than `launch` and `Talk`: preparation, compilers and timings.
STARTS = {"hostdb_run.py": 3, "hostdb_fixtures.py": 1, "hostdb_cases_reads.py": 1, "hostdb_migrations.py": 1, "hostdb_letter_tables.py": 2, "hostdb_benchmark.py": 3, "verify_hostdb_writer.py": 5}


class Liveness(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pair = Pair("hostdb-writer", alone=True)
        folder = tempfile.TemporaryDirectory(prefix="hostdb-fake-", ignore_cleanup_errors=True)
        cls.addClassCleanup(folder.cleanup)
        cls.fake = Path(folder.name) / "fake.py"
        cls.fake.write_text(FAKE, encoding="utf-8")

    @contextlib.contextmanager
    def broken(self, kind, binary=""):
        """Put the fake in front of both writers, or in front of one."""
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(hostdb_run, "WORKERS", 0))
            stack.enter_context(patch.object(hostdb_run, "program", lambda b: [sys.executable, "-I", "-S", str(self.fake), kind, str(binary), str(b)]))
            # The programs that make older databases need a compiler. No fake reads their result.
            stack.enter_context(patch.multiple(verify, rust_tool=lambda: None, blood_tool=lambda: None))
            stack.enter_context(patch.object(Upgrades, "old", lambda self, version: empty()))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            yield Path(stack.enter_context(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))).resolve()

    def parts(self):
        return [name for name in verify.PARTS if name not in WITHOUT_WRITERS and not (WINDOWS and name in ONLY_POSIX)]

    def test_every_part_notices_broken_writers(self):
        for kind, binary in (("dead", ""), ("crash", ""), ("crash", self.pair.blood)):
            for name in self.parts():
                start = time.monotonic()
                with self.subTest(part=name, kind=kind, only=str(binary)), self.broken(kind, binary) as folder, self.assertRaises(Dead):
                    verify.PARTS[name](self.pair, folder)
                self.assertLess(time.monotonic() - start, 30, f"{name} went on after a {kind} writer")

    def test_a_working_writer_passes_behind_the_fake(self):
        for name in ("framing", "shutdown"):
            with self.subTest(part=name), self.broken("none") as folder:
                verify.PARTS[name](self.pair, folder)

    def test_contention_requires_a_writer(self):
        with self.broken("reader") as folder:
            upgrades = Upgrades(self.pair.rust, self.pair.blood, {}, folder)
            with self.assertRaisesRegex(AssertionError, r"the rival never met rust: [1-9]\d* 0$"):
                upgrades.contended()

    @contextlib.contextmanager
    def contention_connections(self, factory=sqlite3.Connection):
        connections = []

        @contextlib.contextmanager
        def capture(*args, **kwargs):
            with database(*args, factory=factory, **kwargs) as db:
                connections.append(db)
                yield db

        with patch("hostdb_migrations.database", capture):
            yield connections
        for db in connections:
            with self.assertRaisesRegex(sqlite3.ProgrammingError, "closed"):
                db.execute("SELECT 1")

    def test_snapshot_detects_a_writer_that_finished_between_probes(self):
        failures = []
        snapshots = []

        class Connection(sqlite3.Connection):
            def __exit__(self, kind, error, traceback):
                result = super().__exit__(kind, error, traceback)
                if isinstance(error, sqlite3.OperationalError):
                    failures.append((error.sqlite_errorcode, self.in_transaction))
                return result

        class Pool(ThreadPoolExecutor):
            def submit(self, fn, *args):
                if fn is not hostdb_run.launch:
                    return super().submit(fn, *args)
                # The child has committed but the future still reports running.
                # Only a change in data_version can end the loop on this poll.
                writer = Mock()
                writer.result.return_value = fn(*args)
                writer.done.side_effect = [False, AssertionError("missed the writer's commit")]
                snapshots.append(writer)
                return writer

        with (self.broken("writer") as folder, self.contention_connections(Connection),
              patch("hostdb_migrations.ThreadPoolExecutor", Pool)):
            upgrades = Upgrades(self.pair.rust, self.pair.blood, {}, folder)
            self.assertEqual(upgrades.contended(rounds=1), 5)
        self.assertEqual(len(snapshots), 10)
        for writer in snapshots:
            writer.done.assert_called_once_with()
        self.assertEqual(failures.count((sqlite3.SQLITE_BUSY_SNAPSHOT, False)), 10)

    def test_contention_rolls_back_before_pool_shutdown(self):
        for rounds, exited in ((1, False), (0, False), (1, True)):
            with (self.subTest(rounds=rounds, exited=exited), self.broken("reader") as folder,
                  self.contention_connections() as connections, patch("hostdb_migrations.Talk"),
                  patch("hostdb_migrations.ThreadPoolExecutor.submit") as submit,
                  patch("hostdb_migrations.ThreadPoolExecutor.shutdown") as shutdown):
                writer = submit.return_value
                transactions = []

                def stop_at_shutdown(**kwargs):
                    transactions.append(connections[0].in_transaction)
                    if exited:
                        raise InterruptedError  # Stop before the next race.

                shutdown.side_effect = stop_at_shutdown
                if exited:
                    writer.done.return_value = True
                    writer.result.return_value = (0, b"", b"")
                else:
                    writer.done.side_effect = InterruptedError
                upgrades = Upgrades(self.pair.rust, self.pair.blood, {}, folder)
                with self.assertRaises(InterruptedError):
                    upgrades.contended(rounds=rounds)
                self.assertEqual(transactions, [False])

    def test_contention_propagates_non_busy_errors_and_closes_the_rival(self):
        def running():
            # Fail only the probe after the setup commit, independent of process timing.
            rival = connections[0]
            self.assertEqual(rival.execute("PRAGMA synchronous").fetchone(), (1,))  # NORMAL
            rival.execute("PRAGMA query_only=ON")
            yield False
            yield True

        for rounds, count in ((1, 1), (0, 2)):
            with (self.subTest(rounds=rounds), self.broken("reader") as folder,
                  self.contention_connections() as connections, patch("hostdb_migrations.Talk"),
                  patch("hostdb_migrations.ThreadPoolExecutor.submit") as submit):
                submit.return_value.done.side_effect = running()
                upgrades = Upgrades(self.pair.rust, self.pair.blood, {}, folder)
                with self.assertRaises(sqlite3.OperationalError) as raised:
                    upgrades.contended(rounds=rounds)
                self.assertEqual(raised.exception.sqlite_errorcode, sqlite3.SQLITE_READONLY)
                self.assertEqual(len(connections), count)

    def test_the_other_parts_need_a_result(self):
        with self.assertRaisesRegex(AssertionError, "listed 0 characters"):
            nfkc_tables.check("")
        import build
        for code, out in ((3, ""), (0, ""), (0, '{"choices":[]}'), (101, '{"choices":[{"name":"x","refusal":null,"observation":{"stop":"Complete"}}]}'), (0, '{"choices":[{"name":"x","refusal":null,"observation":null}]}')):
            done = verify.sp.CompletedProcess([], code, out, "")
            with self.subTest(code=code, out=out), patch.object(verify.sp, "run", return_value=done), patch.multiple(build, copy_workspace=lambda stage: None, compiler_env=lambda stores: {}), self.assertRaises(AssertionError):
                verify.library(self.pair, Path())

    def test_an_operation_that_is_never_accepted(self):
        both = dict.fromkeys(["ping", "set_state"], 1)
        with patch.object(hostdb_run, "ACCEPTED", both), patch.object(verify, "OWN_CHECKS", {"stage": "a check"}):
            verify.everything_accepted({"ping", "set_state", "stage"})
            for operations in ({"ping", "set_state", "stage", "new"}, {"ping", "set_state"}):
                with self.subTest(operations=operations), self.assertRaises(AssertionError):
                    verify.everything_accepted(operations)

    def test_a_ledger_row_without_a_case_that_ran(self):
        rows = {"modes": {}, "commands": {}, "errors": {}, "edges": {"e": ["b", "far"]}, "rustTests": {"t": ["a"]}, "platforms": {"far": ["elsewhere"]}}
        verify.everything_covered(rows, {"a": 1, "b": 1})
        for tests, cases in (({"t": []}, "ab"), ({"t": ["gone"]}, "ab"), ({"t": ["a"]}, "a")):
            with self.subTest(tests=tests, cases=cases), self.assertRaises(AssertionError):
                verify.everything_covered({**rows, "rustTests": tests}, dict.fromkeys(cases, 1))

    def test_the_rule(self):
        for code, out, err, expect, replies in ((0, b"", b"", 0, 0), (1, b"", b"no", ANY, 0), (1, b"", b"no", 1, 0), (3, b"", b"no", ANY, 0), (0, b"a\nb\n", b"", ANY, 2), (101, b"", b"panic", 101, 0), (1, b"", None, 1, 0)):
            ended("x", code, out, err, expect, replies)
        for code, out, err, expect, replies in ((1, b"", b"no", 0, 0), (0, b"", b"", 1, 0), (1, b"", b"", ANY, 0), (1, b"", b" \n", 1, 0), (101, b"a", b"panic", ANY, 0), (-11, b"", b"", ANY, 0), (-9, b"a", b"x", 0, 0), (0, b"a\n", b"", 0, 2), (0, b"\n\n", b"", ANY, 1)):
            with self.subTest(code=code, expect=expect, replies=replies), self.assertRaises(Dead):
                ended("x", code, out, err, expect, replies)


class Sources(unittest.TestCase):
    """What a part could do to get around the rule, or to fail on Windows alone."""

    def files(self):
        folder = Path(__file__).parent
        return [folder / "verify_hostdb_writer.py", *sorted(folder.glob("hostdb_*.py"))]

    def test_programs_start_in_one_place(self):
        found = {p.name: len(re.findall(r"\b(?:sp|subprocess)\.(?:run|Popen|check_output|call)\(", p.read_text(encoding="utf-8"))) for p in self.files()}
        self.assertEqual({name: count for name, count in found.items() if count}, STARTS, "use hostdb_run.launch or hostdb_run.Talk for the writers that are compared")

    def test_connections_are_closed(self):
        for path in self.files():
            self.assertNotRegex(path.read_text(encoding="utf-8"), r"with sqlite3\.connect\(|sqlite3\.connect\([^\n]*\)\.execute", f"{path.name}: use hostdb_fixtures.database. Windows deletes no open file")

    def test_the_compression_level_is_named(self):
        for path in self.files():
            self.assertNotRegex(path.read_text(encoding="utf-8"), r"gzip\.compress\(\w+(?:, mtime=0)?\)", f"{path.name}: the usual level differs between versions of Python")


if __name__ == "__main__":
    unittest.main()
