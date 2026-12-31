"""Run custody requests through both writers. The journal is a second file beside the database.

Requests of one case depend on earlier replies, so `compare` talks to each writer line by line and
fills these values in: {"$": [index, "member", ...]} from the result of an earlier request, and
{"$path": "text"} with {dir} as the folder of the database, and {"$witness": [number, [index, ...]]}
as the highest number that these launches got. A row with {"$if": index} is left out when that
request was refused. A request ("!sql", text) changes the journal through another connection,
and ("!do", function) gets the folder.
"""
import functools
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import tempfile
import time
import uuid

from hostdb_fixtures import database, empty
from hostdb_run import Talk, dump, resolve, table_changes

NAME = "execution-custody.sqlite"
V4 = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b")
SCHEMA = (Path(__file__).parent.parent / "hostdb-writer/custody/schema.blood").read_text(encoding="utf-8")
SQL = {m[1]: m[3] for m in re.finditer(r'^priv const (\w+): str = r(#+)"(.*?)"\2$', SCHEMA, re.S | re.M)}
REVISED = re.search(r"REVISED: .*?= \[(.*?)\]", SCHEMA, re.S)[1].replace('"', "").replace(",", " ").split()


def uid(name):
    """A fixed id that no writer draws, since those have version 4."""
    return str(uuid.uuid5(uuid.NAMESPACE_OID, name))


@functools.cache
def journal(version):
    """The bytes of an empty journal of an older app. The Rust writer refuses it if this differs from its own."""
    with tempfile.TemporaryDirectory() as folder:
        with database(Path(folder) / "journal", isolation_level=None) as db:
            fill(db, version)
        return (Path(folder) / "journal").read_bytes()


def fill(db, version):
    db.execute("PRAGMA synchronous=OFF")
    for v in range(1, version + 1):
        if v == 2:
            db.execute(SQL["MARK_RETIREMENTS"], ["retirement-proof-v1"])
        db.executescript(SQL[f"V{v}"])
        if v == 7:
            for table in REVISED:
                for action in ("INSERT", "UPDATE", "DELETE"):
                    db.execute(f"CREATE TRIGGER inventory_v6_revision_{table}_{action} AFTER {action} ON {table}\n                 "
                               "BEGIN UPDATE inventory_v6_revision SET revision=revision+1 WHERE id=1; END;")
        db.execute(f"PRAGMA user_version={v}")


def present(value, results):
    """A row about a launch is left out when that launch was refused."""
    if isinstance(value, dict):
        return {k: present(v, results) for k, v in value.items() if k != "$if"}
    if isinstance(value, list):
        return [present(v, results) for v in value if not (isinstance(v, dict) and "$if" in v and not results[v["$if"]])]
    return value


def play(binary, folder, source, requests, mode):
    """(how it ended, replies, the journal, the files, accepted operations)."""
    folder.mkdir()
    (folder / "state.sqlite").write_bytes(empty())
    path = folder / NAME
    if source:
        source(path)
    begin = time.time() * 1000 - 1
    results, replies, accepted, names = {}, [], set(), {}
    special = {"$path": lambda text: text.format(dir=folder),
               "$witness": lambda given: max([given[0], *(((results[i] or {}).get("receipt") or {}).get("operationSeq") or 0 for i in given[1])])}

    # JSON has each backslash of a Windows path twice.
    places = [text for place in (str(folder.resolve()), str(folder)) for text in (json.dumps(place)[1:-1], place)]

    def text(s):
        for place in places:
            s = s.replace(place, "<dir>")
        return V4.sub(lambda m: names.setdefault(m[0], f"<id{len(names)}>"), s)

    with Talk(binary, [mode, "--database", str(folder / "state.sqlite")]) as talk:
        # The first step may lock the folder. In the middle of the start that is a disk error, in either program.
        talk.ask(b'{"id":"ready","op":"ping"}\n')
        for i, (op, given) in enumerate(requests):
            if op == "!sql":
                with database(path, isolation_level=None) as db:
                    db.executescript(re.sub(r"\{(\d+):(\w+)\}", lambda m: str(results[int(m[1])][m[2]]), given))
                replies.append(None)
            elif op == "!do":
                given(folder)
                replies.append(None)
            else:
                params = resolve(present(given, results), results, special)
                if isinstance(params, dict) and "path" not in params:
                    params["path"] = str(path)
                line = talk.ask(json.dumps({"id": i, "op": op, "params": params}, ensure_ascii=False).encode("utf-8", "surrogatepass") + b"\n").decode()
                reply = json.loads(line)
                results[i] = reply.get("result")
                if reply["ok"]:
                    accepted.add(op)
                replies.append(text(line))
        code, rest, err = talk.close()
    end = time.time() * 1000 + 1

    def clean(_, column, v):
        # Only the columns of a time, and only when the run itself wrote them.
        if column in ("created_at", "updated_at") and isinstance(v, int) and begin < v < end:
            return "<now>"
        return text(v) if isinstance(v, str) else v

    stored = None
    if path.is_file() and not path.is_symlink():
        mode = oct(stat.S_IMODE(os.stat(path).st_mode))
        os.chmod(path, 0o600)
        try:
            stored = dump(path, clean, ("user_version", "journal_mode", "integrity_check"))
        except sqlite3.DatabaseError:
            stored = {"bytes": path.read_bytes()}
        stored["mode"] = mode
    return (code, rest, text(err.decode())), replies, stored, sorted((f.name, f.is_symlink()) for f in folder.iterdir()), accepted


def compare(rust, blood, source, folder, requests, mode="--batch"):
    """(problems, accepted operations). Ids are compared by the order in which they first appear."""
    folder = Path(folder)
    a, b = (play(binary, folder / name, source, requests, mode) for name, binary in (("rust", rust), ("blood", blood)))
    problems = [] if a[0] == b[0] else [f"end: rust {a[0]} blood {b[0]}"]
    problems += [f"#{i} {str(requests[i])[:400]}\n    rust  {x[:500]}\n    blood {y[:500]}" for i, (x, y) in enumerate(zip(a[1], b[1])) if x != y]
    if a[3] != b[3]:
        problems.append(f"files: rust {a[3]} blood {b[3]}")
    if (a[2] is None) != (b[2] is None):
        problems.append("only one journal exists")
    return problems + table_changes(a[2] or {}, b[2] or {}), a[4]
