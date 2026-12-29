"""The registry of cases, and stores of the current schema for them."""
import contextlib
import functools
import json
from pathlib import Path
import random
import sqlite3
import subprocess as sp
import tempfile

from lab import RUST, executable

BIG, SAFE = 2**63 - 1, 2**53 - 1
AT = "2026-01-01T00:00:00.000Z"
LATER = "2026-01-02T00:00:00.000Z"
OLD = "2025-06-01T00:00:00.000Z"
PAIR = "😀"
SVG = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 80'>" + "<rect width='10' height='10' />" * 400 + "</svg>"
BINDING = {"version": 1, "kind": "family-member", "model": "m", "inertValues": {"fast": True}, "owner": {"agentKind": "claude", "presentationMode": "gui"}}
NEWER = {**BINDING, "version": 2}
dump_json = functools.partial(json.dumps, ensure_ascii=False, separators=(",", ":"))


class Cases(dict):
    """Name to a function that returns (what fills the store, the requests). Use it as a decorator."""

    def __call__(self, f):
        self[f.__name__] = f
        return f

    def seeded(self, seeds):
        """One case for each seed. The function gets the generator."""
        def add(f):
            for seed in seeds:
                self[f"{f.__name__}_{seed}"] = lambda seed=seed: f(random.Random(seed))
            return f
        return add


@contextlib.contextmanager
def database(path, **options):
    """Commit and close. A connection that is its own context only commits, and Windows deletes no open file."""
    db = sqlite3.connect(path, **options)
    try:
        yield db
        db.commit()
    finally:
        db.close()


@functools.cache
def empty():
    """The bytes of a new store. The Rust writer makes it once, as preparation and not as a comparison."""
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "x.db"
        sp.run([executable(RUST, "hostdb-writer"), "--migrate", "--database", path], check=True, capture_output=True, timeout=60)
        with database(path) as db:
            db.execute("PRAGMA journal_mode=DELETE")
        return path.read_bytes()


def store(fill):
    """What makes a store of the current schema, filled by fill(insert, db)."""
    def prepare(path):
        Path(path).write_bytes(empty())
        with database(path) as db:
            db.execute("PRAGMA synchronous=OFF")
            db.create_function("schedule_search_text", 1, lambda s: (s or "").lower())

            def insert(table, **row):
                db.execute(f"INSERT INTO {table} ({','.join(row)}) VALUES ({','.join('?' * len(row))})", list(row.values()))
            fill(insert, db)
    return prepare


def rehearse(fill):
    """Run fill once, for a case whose requests need the ids that it makes."""
    with tempfile.TemporaryDirectory() as folder:
        store(fill)(Path(folder) / "x.db")


def project(insert, id, **row):
    insert("projects", **{"id": id, "name": id, "location_kind": "posix", "location_path": f"/repo/{id}", "created_at": AT} | row)


def thread(insert, id, **row):
    insert("threads", **{"id": id, "project_id": "p1", "title": id, "agent_kind": "claude", "config": '{"model":"m"}', "status": "inactive", "attention": "none",
                         "created_at": AT, "updated_at": AT} | row)


def item(insert, thread, id, position, **row):
    insert("thread_runtime_items", **{"thread_id": thread, "item_id": id, "position": position, "type": "assistant_message", "state": "completed", "payload": "{}", "streams": "{}"} | row)
