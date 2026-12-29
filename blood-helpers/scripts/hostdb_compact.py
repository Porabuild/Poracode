"""`--compact`: orphaned images go, an old file gets incremental vacuum, and free pages return to the system."""
from pathlib import Path
import shutil
import sqlite3

import hostdb_seed
from hostdb_fixtures import empty
from hostdb_run import launch


def prepare(path, *, vacuum="INCREMENTAL", journal="DELETE", orphans=0, kept=0, free=0, schema=None):
    db = sqlite3.connect(path, isolation_level=None)
    db.execute(f"PRAGMA auto_vacuum={vacuum}")
    db.execute("VACUUM")
    db.execute("INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES('p','P','posix','/p','2026')")
    db.execute("INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at) "
               "VALUES('t','p','T','claude','{}','idle','none','2026','2026')")
    db.execute("BEGIN")
    for i in range(orphans + kept):
        key = f"{i:064x}"
        db.execute("INSERT INTO runtime_inline_image_blobs VALUES(?,'raw_svg','','image/svg+xml',?,9000,NULL,NULL)", [key, bytes([i % 251]) * 9000])
        if i >= orphans:
            db.execute("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES('t',?,?,'user_message','completed','{}')",
                       [f"i{i}", i])
            db.execute("INSERT INTO thread_runtime_item_image_refs VALUES('t',?,'[\"a\"]',?)", [f"i{i}", key])
    for i in range(free):
        db.execute("INSERT INTO app_state(key,value) VALUES(?,?)", [f"free{i}", "x" * 3000])
    db.execute("COMMIT")
    db.execute("DELETE FROM app_state WHERE key LIKE 'free%'")
    if schema is not None:
        db.execute("UPDATE app_state SET value=? WHERE key='schema_version'", [schema])
    db.execute(f"PRAGMA journal_mode={journal}")
    db.close()


CASES = {
    "nothing-to-do": {}, "orphans": {"orphans": 40, "kept": 3}, "several-batches": {"orphans": 600, "kept": 1}, "free-pages": {"free": 2000},
    "legacy": {"vacuum": "NONE", "orphans": 5, "free": 500}, "legacy-clean": {"vacuum": "NONE"}, "full-vacuum": {"vacuum": "FULL", "orphans": 5},
    "wal": {"journal": "WAL", "orphans": 20, "free": 300}, "legacy-wal": {"vacuum": "NONE", "journal": "WAL", "free": 300},
    "newer-schema": {"schema": "87", "orphans": 3}, "damaged-marker": {"schema": "x", "orphans": 3},
}


def compact(binary, path, expect=0):
    code, out, err = launch(binary, ["--compact", "--database", str(path)], expect=expect)
    return code, out.replace(b"\r\n", b"\n"), err.replace(b"\r\n", b"\n")


def compare(rust, blood, folder):
    """{case: comparisons}. Raises at the first difference."""
    folder = Path(folder) / "compact"
    counts = {}
    for name, options in CASES.items():
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir()
        base = folder / "base.db"
        base.write_bytes(empty())
        prepare(base, **options)
        results = []
        for binary, arm in ((rust, "a"), (blood, "b")):
            path = folder / arm / "state.db"
            path.parent.mkdir()
            shutil.copyfile(base, path)
            replies = [compact(binary, path, 1 if "schema" in options else 0) for _ in range(2)]
            assert [p.name for p in path.parent.iterdir()] == ["state.db"], f"{name}: sidecars are left"
            results.append((replies, hostdb_seed.contents(path), path.stat().st_size, path.read_bytes()))
        for i, label in enumerate(("replies", "contents", "size", "file")):
            assert results[0][i] == results[1][i], f"{name}: {label} differ\n  rust  {str(results[0][i])[:500]}\n  blood {str(results[1][i])[:500]}"
        counts[name] = 4
    # Files that cannot be compacted. A missing one must not be created.
    text = folder / "text.db"
    text.write_text("not a database " * 100)
    for path in (folder / "missing.db", folder, text):
        replies = [compact(binary, path, 1) for binary in (rust, blood)]
        assert replies[0] == replies[1], replies
        assert not (folder / "missing.db").exists()
    # A reader with an open transaction keeps the old pages.
    outcomes = []
    for binary, arm in ((rust, "c"), (blood, "d")):
        path = folder / f"{arm}.db"
        path.write_bytes(empty())
        prepare(path, journal="WAL", orphans=30, free=300)
        reader = sqlite3.connect(path, isolation_level=None)
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM threads").fetchone()
        outcomes.append((compact(binary, path), reader.execute("SELECT count(*) FROM runtime_inline_image_blobs").fetchone()))
        reader.close()
    assert outcomes[0] == outcomes[1], outcomes
    return counts | {"refusals": 3, "open-reader": 1}


if __name__ == "__main__":
    import sys
    import tempfile
    with tempfile.TemporaryDirectory() as place:
        print(compare(sys.argv[1], sys.argv[2], place))
