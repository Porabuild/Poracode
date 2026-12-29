"""Drive requests through both writers one by one, and compare every reply and every row.

`compare` waits for each reply, so that a case can look at what another connection sees in between. A request is
(op, params) or (op, params, [members to hide]), where a hidden member is random. {"$": [index, "member", ...]} in the parameters is
filled in from the result of an earlier request, and {"$sql": text} from the file. ("!sql", text) changes the file through another connection, ("!lock",) takes the
write lock with it, and ("!unlock",) gives the lock back. ("!look", select) records rows that a later request changes again.
"""
import datetime
import json
from pathlib import Path
import re
import shutil
import sqlite3
import time

from hostdb_fixtures import database, dump_json
from hostdb_run import Talk, dump, excerpt, resolve, table_changes

V4 = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b")
HEX = re.compile(r"\b[0-9a-f]{32}\b")
ISO = re.compile(r"\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")
MS = re.compile(r"(?<![\d.\w-])1[0-9]{12}(?![\d.\w])")
PRAGMAS = ("user_version", "auto_vacuum", "integrity_check", "foreign_key_check")
# Values that SQLite itself draws at random.
RANDOM = {("thread_history_revisions", "incarnation")}
# Rust writes the first list in the order of a HashSet, and the second is in the order of random ids.
UNORDERED = {"protectedThreadIds", "touchedIds"}


class Clean:
    """Hides random ids, and a time only when it lies within the run of this writer. An id in a reply still tells in which
    columns of the final file it is, so that a wrong or an unknown one is a difference."""

    def __init__(self, known):
        self.known, self.begin, self.end, self.places = known, time.time() * 1000 - 1, None, {}

    def stamp(self, ms):
        return self.begin <= ms <= self.end + 1

    def iso(self, m):
        try:
            at = datetime.datetime.fromisoformat(m[0]).timestamp() * 1000
        except ValueError:
            return m[0]
        return "<now>" if self.stamp(at) else m[0]

    def reply(self, s, hidden):
        s = V4.sub(lambda m: f"<uuid of {' '.join(sorted(self.places.get(m[0], ['nothing'])))}>", s)
        if hidden or any(name in s for name in UNORDERED):
            s = dump_json(hide(json.loads(s), hidden)) + "\n"
        return self.text(s)

    def text(self, s):
        s = V4.sub("<uuid>", s)
        s = HEX.sub(lambda m: m[0] if m[0] in self.known else "<hex>", s)
        s = ISO.sub(self.iso, s)
        return MS.sub(lambda m: "<ms>" if self.stamp(int(m[0])) else m[0], s)

    def value(self, table, column, v):
        if (table, column) in RANDOM:
            return column
        if isinstance(v, str):
            for name in V4.findall(v):
                self.places.setdefault(name, set()).add(f"{table}.{column}")
            return self.text(v)
        return "<ms>" if isinstance(v, int) and self.stamp(v) else v


def hide(value, names):
    if isinstance(value, dict):
        return {k: "<random>" if k in names else sorted(v) if k in UNORDERED else hide(v, names) for k, v in value.items()}
    return [hide(v, names) for v in value] if isinstance(value, list) else value


def beside(path):
    """Another connection to the file that the writer has open."""
    return database(path, isolation_level=None, timeout=5)


def play(binary, path, source, requests, mode):
    """([(index, reply)], how it ended, the store, accepted operations)."""
    if source:
        shutil.copyfile(source, path)
    clean = Clean(set(HEX.findall(path.read_bytes().decode("latin-1"))) if source else set())
    results, replies, accepted, other = {}, [], set(), None

    def look(sql):
        with beside(path) as db:
            return db.execute(sql).fetchall()
    with Talk(binary, [mode, "--database", str(path)]) as talk:
        # The first reply shows that the file is open, so a lock of a case meets a request and not the start.
        talk.ask(b'{"id":"ready","op":"ping"}\n')
        for i, (op, *rest) in enumerate(requests):
            if op == "!sql":
                with beside(path) as db:
                    try:
                        db.executescript(rest[0])
                    except sqlite3.DatabaseError as e:
                        replies.append((i, f"other connection: {e}"))
            elif op == "!look":
                replies.append((i, repr(look(rest[0]))))
            elif op == "!lock":
                other = sqlite3.connect(path, isolation_level=None)
                other.execute("BEGIN IMMEDIATE")
            elif op == "!unlock":
                other.execute("COMMIT")
                other.close()
            else:
                params = resolve(rest[0], results, {"$sql": lambda sql: look(sql)[0][0]})
                line = talk.ask((dump_json({"id": i, "op": op, "params": params}) + "\n").encode("utf-8", "surrogatepass")).decode()
                reply = json.loads(line)
                results[i] = reply.get("result")
                if reply["ok"]:
                    accepted.add(op)
                replies.append((i, line, *rest[1:]))
        end = talk.close()
    clean.end = time.time() * 1000
    store = dump(path, clean.value, PRAGMAS)
    return [(i, clean.reply(line, *hidden or [()])) for i, line, *hidden in replies], end, store, accepted


def compare(rust, blood, source, folder, requests, mode="--batch"):
    """(problems, accepted operations). The mode is --batch or --serve."""
    # SQLite draws random ids while it fills the source, so both writers get copies of one file.
    folder, seed = Path(folder), None
    if source:
        seed = folder / "seed.db"
        source(seed)
    left, end, before, accepted = play(rust, folder / "rust.db", seed, requests, mode)
    right, end2, after, _ = play(blood, folder / "blood.db", seed, requests, mode)
    problems = [f"#{i} {dump_json(requests[i])[:260]}\n{excerpt(a, b)}" for (i, a), (_, b) in zip(left, right) if a != b]
    if end != end2 or len(left) != len(right):
        problems.append(f"end: rust {len(left)} replies {end} blood {len(right)} replies {end2}")
    return problems + table_changes(before, after), accepted


WRONG = [None, 5, "", [], {}, True, 1.5]


def variants(op, params, wrong=WRONG, keys=None):
    """The request itself, with each parameter left out, and with values of another type."""
    out = [(op, bad) for bad in (None, [], "x", 5)]
    for key in keys or params:
        out.append((op, {k: v for k, v in params.items() if k != key}))
        out += [(op, {**params, key: bad}) for bad in wrong]
    return [*out, (op, params)]
