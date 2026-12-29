"""Start the storage writers, judge how they ended, and compare what they said and stored.

Two dead programs agree about everything. So every program of the comparison starts in this file,
by `launch` or `Talk`, and both end in `ended`, which no caller can turn off. test_verify_hostdb_writer.py
shows for every part that dead and crashing programs fail it.
"""
import atexit
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, wait
import contextlib
import functools
import importlib
import multiprocessing
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess as sp
import tempfile
import threading

from lab import SYSTEM, require

MODES = ("--batch", "--serve")
# Done, refused, wrong arguments, not a package. A panic has 101, and a signal is negative.
STATUS = (0, 1, 2, 3)
ANY = None
TIMEOUT = 120
# 0 runs every case in this process. More are of no use to four processors, because the writers need some too.
WORKERS = min(4, os.cpu_count() or 1)
# {operation: how often both writers accepted it}, for the check that no operation is only ever refused.
ACCEPTED = {}


class Dead(AssertionError):
    """A program that gave no proper answer. No comparison can make up for it."""


def program(binary):
    """The start of a command line. The self-test puts a broken program here."""
    return [str(binary)]


def ended(what, code, out, err, expect=0, replies=0):
    """The rule for every program that stopped.

    `expect` is the status, or ANY when the case is about both outcomes. A refusal has to say something.
    `err` is None when nobody could read it. `replies` is the least number of lines on standard output.
    """
    if code not in STATUS and code != expect:
        raise Dead(f"{what} crashed with {code}: {(err or b'')[-300:]!r}")
    if expect is not ANY and code != expect:
        raise Dead(f"{what} ended with {code} and not {expect}: {(err or b'')[-300:]!r}")
    if code and err is not None and not err.strip():
        raise Dead(f"{what} ended with {code} and did not say why")
    lines = sum(1 for line in out.split(b"\n") if line.strip())
    if lines < replies:
        raise Dead(f"{what} did not answer: {lines} of {replies} replies, status {code}, {(err or b'')[-300:]!r}")
    return code, out, err


def launch(binary, arguments, data=b"", *, expect=0, replies=0, timeout=TIMEOUT, **options):
    """Run a program once with all of its input."""
    p = sp.run([*program(binary), *arguments], input=data, stdout=sp.PIPE, stderr=options.pop("stderr", sp.PIPE), timeout=timeout, **options)
    return ended(f"{binary} {arguments[:1]}", p.returncode, p.stdout, p.stderr, expect, replies)


class Talk:
    """A program that gets its requests one by one. A silent one is stopped after a while, so that a read cannot hang."""

    def __init__(self, binary, arguments, *, timeout=TIMEOUT, **options):
        self.what = f"{binary} {arguments[:1]}"
        self.process = sp.Popen([*program(binary), *arguments], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, **options)
        self.watch = threading.Timer(timeout, self.process.kill)
        self.watch.daemon = True
        self.watch.start()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.watch.cancel()
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait()
        for name in ("stdin", "stdout", "stderr"):
            self.stop(name)

    def stop(self, name):
        """Close one of the three pipes."""
        stream = getattr(self.process, name)
        setattr(self.process, name, None)
        if stream:
            with contextlib.suppress(OSError):
                stream.close()

    def tell(self, data):
        try:
            self.process.stdin.write(data)
            self.process.stdin.flush()
        except OSError:
            self.gone()

    def hear(self):
        return self.process.stdout.readline() or self.gone()

    def ask(self, data):
        self.tell(data)
        return self.hear()

    def gone(self):
        self.process.kill()
        raise Dead(f"{self.what} stopped before it answered: {self.process.wait()}, {self.process.stderr.read()[-300:]!r}")

    def close(self, expect=0):
        """End the input and wait: (status, what was left on standard output, standard error)."""
        out, err = self.process.communicate()
        self.watch.cancel()
        return ended(self.what, self.process.returncode, out or b"", err, expect)


def peak(binary, arguments):
    """(most memory in MiB, standard error) of one run. Windows has no such number."""
    with sp.Popen([*program(binary), *arguments], stdout=sp.DEVNULL, stderr=sp.PIPE) as p:
        said = p.stderr.read()
        _, status, usage = os.wait4(p.pid, 0)
        p.returncode = os.waitstatus_to_exitcode(status)
    ended(f"{binary} {arguments[:1]}", p.returncode, b"", said)
    return usage.ru_maxrss / (2**20 if SYSTEM == "darwin" else 2**10), said


# --- What two runs left behind.

def excerpt(a, b, before=100, after=240):
    at = next((k for k, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))
    return f"    at {at}\n    rust  {a[max(0, at - before):at + after]!r}\n    blood {b[max(0, at - before):at + after]!r}"


def changed(name, a, b):
    """What is different in one table, or in anything else."""
    if isinstance(a, list) and isinstance(b, list):
        a, b = [r for r in a if r not in b], [r for r in b if r not in a]
    return f"table {name}\n    rust  {str(a)[:600]}\n    blood {str(b)[:600]}"


def table_changes(before, after):
    """Problems as text. Both are {table: rows}."""
    return [changed(name, before.get(name), after.get(name)) for name in {**before, **after} if before.get(name) != after.get(name)]


def dump(path, clean, pragmas):
    """{table: rows in the order of their rowids}, because later reads depend on that order. `clean` gets table, column and value."""
    with contextlib.closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
        db.text_factory = lambda b: b.decode("utf-8", "surrogateescape")
        out = {"schema": db.execute("SELECT type,name,sql FROM sqlite_schema ORDER BY rowid").fetchall()}
        for name, sql in db.execute("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").fetchall():
            if (sql or "").startswith("CREATE VIRTUAL"):
                continue
            plain = "WITHOUT ROWID" in (sql or "").upper()
            columns = ([] if plain else ["rowid"]) + [c[1] for c in db.execute(f"PRAGMA table_info({name})")]
            rows = db.execute(f"SELECT {'' if plain else 'rowid,'}* FROM {name} ORDER BY {'1,2' if plain else 'rowid'}")
            out[name] = [[clean(name, c, v) for c, v in zip(columns, row)] for row in rows]
        for pragma in pragmas:
            out[pragma] = db.execute(f"PRAGMA {pragma}").fetchall()
    return out


def resolve(value, results, special=None):
    """Fill in what only a run knows. {"$": [index, "member", ...]} comes from the result of an earlier request,
    and `special` has a function for each other name that starts with $."""
    if isinstance(value, dict):
        if len(value) == 1:
            (name, given), = value.items()
            if name == "$":
                found = results.get(given[0])
                for key in given[1:]:
                    found = found[key] if isinstance(found, (dict, list)) and (isinstance(key, int) or key in found) else None
                return found
            if special and name in special:
                return special[name](given)
        return {k: resolve(v, results, special) for k, v in value.items()}
    return [resolve(v, results, special) for v in value] if isinstance(value, list) else value


# --- Groups of cases.

@functools.cache
def pool():
    # A fork would copy this process in the middle of what its threads do.
    workers = ProcessPoolExecutor(WORKERS, multiprocessing.get_context("spawn"))
    atexit.register(workers.shutdown, cancel_futures=True)
    return workers


def one(module, table, name, mode, compare, rust, blood, folder):
    """(case, mode, number of requests, problems, accepted operations). `compare` returns the last two."""
    place = Path(tempfile.mkdtemp(dir=folder))
    try:
        source, requests = getattr(importlib.import_module(module), table)[name]()
        return name, mode, len(requests), *compare(rust, blood, source, place, requests, mode)
    finally:
        shutil.rmtree(place, ignore_errors=True)


def together(calls):
    """The results of functions that mostly wait for programs, in order."""
    if not WORKERS:
        return [call() for call in calls]
    workers = ThreadPoolExecutor(WORKERS)
    try:
        return [f.result() for f in [workers.submit(call) for call in calls]]
    finally:
        workers.shutdown(cancel_futures=True)


def settled(problems):
    require(not problems, f"{len(problems)} differences\n" + "\n".join(str(p) for p in problems[:12]))


def run(module, compare, rust, blood, folder, modes=MODES, table="CASES", skip=()):
    """{case: requests compared} of every case in a table of a module. Raises when a reply or a stored row differs."""
    names = [name for name in getattr(importlib.import_module(module), table) if name not in skip]
    jobs = [(module, table, name, mode, compare, rust, blood, folder) for name in names for mode in modes]
    if WORKERS:
        futures = [pool().submit(one, *job) for job in jobs]
        try:
            found = [f.result() for f in futures]
        except BaseException:
            for f in futures:
                f.cancel()
            # The caller removes the folder in which the others still work.
            wait(futures)
            raise
    else:
        found = [one(*job) for job in jobs]
    settled([f"{name} {mode}: {text}" for name, mode, _, texts, _ in found for text in texts])
    counts = {}
    for name, _, count, _, accepted in found:
        counts[name] = counts.get(name, 0) + count
        for op in accepted:
            ACCEPTED[op] = ACCEPTED.get(op, 0) + 1
    return counts
