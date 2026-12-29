"""Compare the storage writers: handshake, migrations in both directions, every operation, and the file formats.

`differential_verify.py hostdb-writer` leaves a receipt. This script alone needs no host:
verify_hostdb_writer.py [part ...]
"""
import contextlib
import functools
import json
import os
from pathlib import Path
import shutil
import re
import subprocess as sp
import sys
import tempfile
import threading
import time
import traceback

import hostdb_cases_custody
import hostdb_cases_exports
import hostdb_cases_history
import hostdb_cases_imports
import hostdb_cases_memory
import hostdb_cases_reads
import hostdb_cases_schedules
import hostdb_cases_transfer
import hostdb_cases_writes
import hostdb_compact
import hostdb_letter_tables
import hostdb_ops
import hostdb_pricing
import hostdb_run
import hostdb_serve
import hostdb_word_tables
import nfkc_tables
from hostdb_fixtures import database
from hostdb_migrations import Upgrades, locks_first, versions
from hostdb_run import ANY, Talk, launch
from lab import NATIVE, ROOT, SYSTEM, WINDOWS, Pair, require, sandbox

sys.path.append(str(ROOT / "parity"))
from check_parity import LEDGER, inventory, read_json

SEEDS = (None, 0, 1, 2, 3)


# Operations that no group of cases has, and the part with their own check. Both of these belong to a long session.
OWN_CHECKS = {"migrate": "modes", "stage_thread_transfer": "transfer"}


@functools.cache
def tools():
    """A folder for the programs that this run compiles. It goes away with this process."""
    return tempfile.TemporaryDirectory(prefix="hostdb-tools-", ignore_cleanup_errors=True)


@functools.cache
def rust_tool():
    """The Rust library as a program. It stops at the schema version of an older app, or lists characters."""
    from lab import EXT
    from rust_contracts import extern, link_dir, optimized, target_flags
    base = Path(tools().name)
    deps = link_dir(base)
    sp.run(["rustc", "--edition", "2024", *optimized(), ROOT / "scripts/fixtures/hostdb_schema.rs", *extern(deps, "poracode_hostdb_writer", "rusqlite", "unicode_normalization"),
            "-L", f"dependency={deps}", "-o", base / ("rust-schema" + EXT), *target_flags()], cwd=NATIVE, check=True)
    return base / ("rust-schema" + EXT)


def characters():
    return sp.run([rust_tool(), "--characters"], capture_output=True, check=True, text=True).stdout


@functools.cache
def blood_tool():
    """The Blood library as a program that stops at the schema version of an older app."""
    from build import blood, compiler_env, copy_workspace
    from lab import EXT
    base = Path(tools().name)
    stage = base / "workspace"
    copy_workspace(stage)
    shutil.copyfile(ROOT / "scripts/fixtures/hostdb_schema.blood", stage / "hostdb-writer/zz_fixture.blood")
    blood(compiler_env(base / "stores"), "build", "hostdb.fixture.main", "--release", "-o", base / ("blood-schema" + EXT), cwd=stage)
    return base / ("blood-schema" + EXT)


def invoke(binary, args, data=b"", expect=ANY, replies=0):
    with sandbox("hostdb") as (root, env):
        code, out, err = launch(binary, args, data, expect=expect, replies=replies, cwd=root, env=env)
        return code, out.replace(b"\r\n", b"\n"), err.replace(b"\r\n", b"\n"), sorted(p.name for p in root.iterdir() if p.is_file())


def command_line(pair):
    needs_value = ("--database", "--data-dir", "--thread-id", "--runtime-notice", "--import-transfer", "--items-out", "--thread-file")
    lines = [[], ["--nope"], ["--database", "x.db"], ["--migrate"], ["--serve"], ["--batch"], ["--compact"], ["--export-session"], ["é"],
             ["--import-transfer", "missing"], ["--import-transfer", "missing", "--database", "x.db"], ["--import-transfer", "missing", "--parse-only"],
             ["--hello", "--nope"], ["--hello", "--database"], ["--migrate", "--hello"], ["--export-session", "--database", "x.db"],
             ["--migrate", "--database", ""], *([name] for name in needs_value)]
    for args in lines:
        pair.compare("arguments", lambda binary: invoke(binary, args))
    if WINDOWS:
        return
    # Rust ends with a panic, whose text names a thread. Nothing may be opened.
    for args in ([b"--migrate", b"--database", b"\xff.db"], [b"\xff"], [b"--hello", b"\xff"]):
        out, files = pair.compare("arguments-not-text", lambda binary: invoke(binary, args, expect=101)[1::2])
        require(not out and not files, "text that is not UTF-8 must be refused")


def wire(pair):
    """Framing, bad requests and the end of the input, which both server modes share."""
    lines = ['{"id":1,"op":"ping"}', "", "   ", '{"id":[1.0,-0.0,1e21],"op":"ping"}', "{bad", "5", "[]", '"x"', '{"op":"nope","id":"é\\u0000"}', '{"id":2}',
             '{"op":7}', '{"id":3,"op":"migrate"}', '{"id":{"b":1,"a":2},"op":"ping","params":null}', '{"id":1,"id":2,"op":"ping"}', "\u00a0{} ",
             '{"id":4,"op":"host.files"}', '{"id":5,"op":"get_state","params":[]}', '{"id":6,"op":"shutdown"}', '{"id":7,"op":"ping"}']
    for mode in ("--batch", "--serve"):
        for tail in ("\n", "", "\r\n"):
            data = (tail or "\n").join(lines) + tail
            for part in (data, data[:data.index('{"id":6')], ""):
                pair.compare(mode[2:] + "-framing", lambda binary: invoke(binary, [mode, "--database", "x.db"], part.encode(), 0, 1 if part else 0))
        pair.compare(mode[2:] + "-not-text", lambda binary: invoke(binary, [mode, "--database", "x.db"], b'{"id":1,"op":"ping"}\n\xff\n{"id":2,"op":"ping"}\n', replies=1))
        pair.compare(mode[2:] + "-unusable-file", lambda binary: invoke(binary, [mode, "--database", "."], expect=1))


def feed(talk, data):
    with contextlib.suppress(OSError):
        talk.process.stdin.write(data)
    talk.stop("stdin")


def broken_pipe(pair):
    """A reader that goes away ends the program, with the data checkpointed and no transaction left."""
    lines = b"".join(json.dumps({"id": i, "op": "set_state", "params": {"key": f"k{i}", "value": "v" * 500}}).encode() + b"\n" for i in range(4000))

    def exercise(binary, mode):
        with sandbox("pipe") as (root, env):
            path = root / "x.db"
            with Talk(binary, [mode, "--database", path], cwd=root, env=env) as talk:
                feeder = threading.Thread(target=feed, args=(talk, lines))
                feeder.start()
                talk.hear()
                talk.stop("stdout")
                feeder.join()
                code, _, err = talk.close(ANY)
            with database(path) as db:
                check = db.execute("PRAGMA integrity_check").fetchall()
                whole = db.execute("SELECT count(*)>0 FROM app_state WHERE key LIKE 'k%'").fetchall()
            return code, err.replace(b"\r\n", b"\n"), check, whole
    for mode in ("--batch", "--serve"):
        pair.compare("broken-pipe", lambda binary: exercise(binary, mode))


def no_reader(pair):
    """Standard error is closed. The program still ends by itself. Rust panics in most cases, and Blood has the same status."""
    if WINDOWS:
        return

    def exercise(binary, args, expect):
        with sandbox("deaf") as (root, env):
            read, write = os.pipe()
            os.close(read)
            try:
                return launch(binary, args, expect=expect, stderr=write, cwd=root, env=env)[:2]
            finally:
                os.close(write)
    for expect, *args in ((101, "--nope"), (101, "--migrate", "--database", "."), (1, "--export-session", "--database", "missing.db", "--thread-id", "t"), (101, "--import-transfer", "missing", "--parse-only"), (101, "--compact", "--database", "missing.db")):
        pair.compare("no-reader-of-errors", lambda binary: exercise(binary, args, expect))


def confirmed_shutdown(pair):
    """The database is closed when the reply to a shutdown arrives, and nobody keeps it open when a reader went away."""
    keep = b'{"id":1,"op":"set_state","params":{"key":"k","value":"v"}}\n'

    def close(binary):
        with sandbox("shutdown") as (root, env), Talk(binary, ["--serve", "--database", root / "x.db"], cwd=root, env=env) as talk:
            talk.tell(keep + b'{"id":2,"op":"shutdown"}\n')
            replies = [talk.hear(), talk.hear()]
            left = sorted(f.name for f in root.glob("x.db*"))
            end = talk.close()
            require(left == ["x.db"], f"the database is still open after the reply: {left}")
            return replies, end

    def abandoned(binary):
        with sandbox("abandoned") as (root, env):
            place = root / "cache/thread-transfers/o/exports/j"
            place.mkdir(parents=True)
            with Talk(binary, ["--serve", "--database", root / "x.db"], cwd=root, env=env) as talk:
                talk.ask(keep)
                talk.stop("stdout")
                start = time.monotonic()
                feed(talk, json.dumps({"id": 2, "op": "stage_thread_transfer", "params": {"threadId": "t", "itemsGzipPath": str(place / "items.json.gz")}}).encode() + b"\n")
                code, _, err = talk.close(ANY)
                require(time.monotonic() - start < 4, "an open snapshot kept the database busy")
            return code, err.replace(b"\r\n", b"\n"), sorted(f.name for f in root.glob("x.db*"))
    for _ in range(5):
        pair.compare("shutdown-is-complete", close)
    pair.compare("abandoned-export", abandoned)


def killed(pair):
    """A killed writer leaves a file that the other writer opens with every confirmed row."""
    for first, second in ((pair.rust, pair.blood), (pair.blood, pair.rust)):
        with sandbox("kill") as (root, env):
            path = root / "x.db"
            with Talk(first, ["--serve", "--database", path], cwd=root, env=env) as talk:
                for i in range(50):
                    reply = talk.ask(json.dumps({"id": i, "op": "set_state", "params": {"key": f"k{i}", "value": "é"}}).encode() + b"\n")
                    require(json.loads(reply)["ok"], "write refused")
                talk.process.kill()
            _, out, _ = launch(second, ["--batch", "--database", path], b'{"id":1,"op":"read_state_keys","params":{"keys":["k0","k49"]}}\n', replies=1, cwd=root, env=env)
            require(out.count("é".encode()) == 2, f"rows lost after a kill: {out[:200]!r}")
        pair.record("killed-then-reopened")


def names(pair):
    """Both writers know the same operations. Each word of the Rust source is tried as a name."""
    crate = NATIVE / "hostdb-writer/src"
    words = {word for path in crate.rglob("*.rs") for word in re.findall(r'"([a-z][a-z0-9_]{2,60})"', path.read_text(encoding="utf-8"))} - {"shutdown"}
    lines = "".join(json.dumps({"id": word, "op": word, "params": {}}) + "\n" for word in sorted(words)).encode()

    def known(binary, mode):
        _, out, err, _ = invoke(binary, [mode, "--database", "x.db"], lines, 0, len(words))
        replies = [json.loads(line) for line in out.splitlines()]
        require((err, len(replies)) == (b"", len(words)), f"{len(replies)} replies to {len(words)} requests")
        return sorted(r["id"] for r in replies if (r.get("error") or {}).get("code") != "unknown-op")
    found = pair.compare("operation-names", lambda binary: known(binary, "--batch"))
    served = pair.compare("operation-names", lambda binary: known(binary, "--serve"))
    require(len(found) > 200 and set(found) < set(served), f"{len(found)} and {len(served)} operations")
    pair.operations = set(served)
    # A receipt is only checked by hand, so a new or renamed Rust test has to be noticed here.
    known, listed = set(inventory("hostdb-writer")[0]), set(ledger()["rustTests"])
    require(known == listed, f"Name the cases of these Rust tests in {LEDGER.name}: {sorted(known - listed)}. These are gone: {sorted(listed - known)}")


def ledger():
    return read_json(LEDGER)["helpers"]["hostdb-writer"]


def everything_covered(rows, cases):
    """Each row of the ledger names cases, and all of them ran on this system."""
    named = {(group, row): names for group in ("modes", "commands", "errors", "edges", "rustTests") for row, names in rows[group].items()}
    empty = [row for row, names in named.items() if not names]
    elsewhere = {case for case, systems in rows["platforms"].items() if SYSTEM not in systems}
    gone = {row: missing for row, names in named.items() if (missing := set(names) - set(cases) - elsewhere)}
    require(not empty and not gone, f"{LEDGER.name} has rows without a case: {empty}. These cases did not run: {gone}")


def tables(pair):
    """The generated data still matches the locked crates, the toolchain and the prices of the reference."""
    for module in (hostdb_word_tables, hostdb_pricing):
        require(module.TARGET.read_text(encoding="utf-8") == module.render(), f"{module.TARGET.name} is out of date. Run {module.__name__}.py")
        pair.record("table." + module.__name__)
    hostdb_letter_tables.check()
    pair.record("table.hostdb_letter_tables")
    nfkc_tables.check(characters())
    pair.record("table.nfkc_tables")


def library(pair, folder):
    """The guarded tests of the modules. They cover what no request or argument can show."""
    from build import compiler, compiler_env, copy_workspace
    stage = folder / "workspace"
    copy_workspace(stage)
    done = sp.run([compiler(), "test", "--guard", "--json", "hostdb-writer"], cwd=stage, env=compiler_env(folder / "stores"), capture_output=True, text=True, encoding="utf-8")
    start = done.stdout.find("{")
    require(start >= 0, f"no test report: {done.stderr[-600:]}")
    tests = json.JSONDecoder().raw_decode(done.stdout[start:])[0]["choices"]
    failed = [t["name"] + " " + (t["refusal"] or str(t["observation"])[:300]) for t in tests if t["refusal"] or (t["observation"] or {}).get("stop") != "Complete"]
    require(done.returncode == 0 and tests and not failed, f"{len(failed)} library tests failed\n" + "\n".join(failed[:8] or [done.stdout[-1500:], done.stderr[-1500:]]))
    for test in tests:
        pair.record("blood:" + re.sub(r"^hostdb\.(?:[a-z]+\.)?", "", test["name"]))


def migrations(pair, folder):
    locks_first(ROOT / "hostdb-writer")
    upgrades = Upgrades(pair.rust, pair.blood, {"rust": rust_tool(), "blood": blood_tool()}, folder)
    listed = versions(NATIVE / "hostdb-writer")
    if WINDOWS:
        # Programs start slowly there, and this starts eight for each version and seed. An upgrade from the oldest
        # version runs all steps anyway. The other systems start from every version.
        listed = [*listed[:-6:6], *listed[-6:]]
    for seed in SEEDS:
        migrated = upgrades.every(listed, [seed])
        require(sum(migrated) >= len(listed) * (1 if seed in (None, 0, 3) else .3), f"seed {seed}: too many refusals")
        pair.record("migrate-empty" if seed is None else f"migrate-seed-{seed}", len(migrated))
    for check in (upgrades.fresh, upgrades.markers, upgrades.odd_tables, upgrades.unchanged, upgrades.sidecars, upgrades.raced, upgrades.starved, upgrades.contended):
        start = time.monotonic()
        count = check()
        print(f"    {check.__name__}: {time.monotonic() - start:.0f} s", flush=True)
        if count:
            pair.record("migrate-" + check.__name__.replace("_", "-"), count)


def modes(pair, folder):
    for prefix, compare in (("serve", hostdb_serve.compare), ("compact", hostdb_compact.compare)):
        for name, count in compare(pair.rust, pair.blood, folder).items():
            pair.record(f"{prefix}-{name.replace('_', '-')}", count)


def operations(module, compare=None):
    """Every case of one group, in both server modes. A group that needs more has a `run` of its own."""
    def check(pair, folder):
        group = module.__name__.removeprefix("hostdb_cases_")
        counts = hostdb_run.run(module.__name__, compare, pair.rust, pair.blood, folder) if compare else module.run(pair.rust, pair.blood, folder)
        for name, count in counts.items():
            pair.record(f"{group}.{name}", count)
    return check


def command(check):
    return lambda pair, _: check(pair)


PARTS = {
    "arguments": command(command_line), "framing": command(wire), "names": command(names), "pipes": command(broken_pipe), "errors": command(no_reader), "shutdown": command(confirmed_shutdown), "kill": command(killed),
    "tables": command(tables), "library": library, "migrations": migrations, "modes": modes,
    "reads": operations(hostdb_cases_reads, hostdb_ops.compare), "history": operations(hostdb_cases_history, hostdb_ops.compare), "writes": operations(hostdb_cases_writes),
    "custody": operations(hostdb_cases_custody), "memory": operations(hostdb_cases_memory), "schedules": operations(hostdb_cases_schedules),
    "exports": operations(hostdb_cases_exports), "imports": operations(hostdb_cases_imports), "transfer": operations(hostdb_cases_transfer),
}


def benchmark(binary, root, env):
    """Store the events of 400 replies, 20 events in a transaction."""
    from hostdb_benchmark import writing
    path = root / f"bench-{os.getpid()}.db"
    sp.run([binary, "--migrate", "--database", path], check=True, capture_output=True, env=env, timeout=30)
    with database(path) as db:
        db.execute("INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES('p1','P','posix','/p','a')")
        db.execute("INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at) VALUES('t1','p1','T','claude','{}','inactive','none','a','a')")
    batches = writing(400)
    lines = b"".join(json.dumps({"id": i, **batch}, ensure_ascii=False).encode() + b"\n" for i, batch in enumerate(batches))
    start = time.perf_counter_ns()
    done = sp.run([binary, "--batch", "--database", path], input=lines, capture_output=True, check=True, env=env, timeout=60)
    elapsed = (time.perf_counter_ns() - start) / 1e9
    require(done.stdout.count(b'"outcome":"committed"') == len(batches), f"not everything was stored: {done.stdout[:300]!r}")
    path.unlink()
    return "events_per_s", 20 * len(batches) / elapsed


def run(pair, parts=PARTS):
    """Every part runs, also after a failure: a system that is only reached in CI should report all it has."""
    failures = []
    for name in parts:
        start = time.monotonic()
        try:
            with tempfile.TemporaryDirectory(prefix="hostdb-", ignore_cleanup_errors=WINDOWS) as directory:
                PARTS[name](pair, Path(directory).resolve())
        except Exception as error:
            error.add_note(f"in the part {name}")
            failures.append(error)
            # Now and not at the end, which a time limit may cut off.
            traceback.print_exception(error, limit=-3, chain=False, file=sys.stdout)
        print(f"  {name}: {'FAILED, ' if failures and f'in the part {name}' in failures[-1].__notes__ else ''}{time.monotonic() - start:.0f} s", flush=True)
    if failures:
        raise ExceptionGroup("the storage writers differ", failures)
    if set(parts) == set(PARTS):
        everything_accepted(pair.operations)
        everything_covered(ledger(), pair.cases)


def everything_accepted(operations):
    """A case that is refused by both writers proves little. So each operation has to be accepted at least once."""
    never = operations - set(hostdb_run.ACCEPTED)
    require(never == set(OWN_CHECKS), f"never accepted, but without a check of their own: {sorted(never - set(OWN_CHECKS))}. Accepted, but listed in OWN_CHECKS: {sorted(set(OWN_CHECKS) - never)}")


if __name__ == "__main__":
    if not __debug__:
        sys.exit("assertions are required")
    both = Pair("hostdb-writer", alone=True)
    both.hello()
    try:
        run(both, sys.argv[1:] or PARTS)
    except* Exception as failed:
        sys.exit(f"{len(failed.exceptions)} parts failed. Each error is printed above.")
    print(f"hostdb-writer: {sum(both.cases.values())} differential comparisons across {len(both.cases)} cases")
