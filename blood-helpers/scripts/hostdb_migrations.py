"""Migrate databases of every older version with both writers, in both directions."""
from concurrent.futures import ThreadPoolExecutor
import os
import re
import shutil
import signal
import sqlite3
import subprocess as sp
import threading
import time

import hostdb_seed
from hostdb_fixtures import database
from hostdb_run import ANY, Talk, launch
from hostdb_serve import Server

LATEST = 86
WORKERS = 6
UNIVERSAL = re.compile(rb"\r\n")


def versions(rust_crate):
    text = (rust_crate / "src/migrations.rs").read_text(encoding="utf-8")
    listed = [int(v) for v in re.findall(r'^    \(\s*(\d+),\s*"', text, re.M)]
    assert len(listed) == 83 and listed[-1] == LATEST, "the registry of the Rust writer changed"
    return [1, *listed]


def migrate(binary, path):
    """A refusal is an answer as well. The callers decide which one is right."""
    code, out, err = launch(binary, ["--migrate", "--database", str(path)], expect=ANY)
    return code, UNIVERSAL.sub(b"\n", out), UNIVERSAL.sub(b"\n", err)


def content(path):
    return path.read_bytes()


def random_values(path):
    """Whether a migration drew ids at random, so that files cannot be equal."""
    with database(path) as db:
        return any(db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone()
                   for table in ("thread_runtime_gaps", "thread_history_revisions", "threads"))


def locks_first(package):
    """A startup transaction that reads before it locks fails when another program commits in between.

    The gap lasts microseconds, so no race from outside finds it reliably. The source shows it.
    """
    count = 0
    for path in sorted((package / "migrations").glob("*.blood")):
        if path.name.endswith("_tests.blood") or path.name == "profile.blood":  # that one only reads
            continue
        text = path.read_text(encoding="utf-8")
        assert "begin_deferred" not in text and not re.search(r"\bBEGIN\b(?! IMMEDIATE)\s*(;|\"|DEFERRED|TRANSACTION)", text), f"{path.name} starts a transaction without the lock"
        count += text.count("conn.begin()?")
    assert count >= 3, "the startup transactions are gone"
    return count


class Upgrades:
    """`tools` are the two fixtures that stop at a version: {"rust": path, "blood": path}."""

    def __init__(self, rust, blood, tools, folder):
        self.arms = {"rust": rust, "blood": blood}
        self.tools = tools
        self.folder = folder
        self.made = {}

    def old(self, version):
        """The bytes of an empty database of an older app. Both libraries make the same."""
        if version not in self.made:
            files = [self.folder / f"v{version}-{name}.db" for name in self.tools]
            for tool, path in zip(self.tools.values(), files):
                sp.run([tool, str(path), str(version)], check=True, timeout=60)
            made = [content(path) for path in files]
            assert made[0] == made[1], f"schema {version} differs between the libraries"
            for path in files:
                path.unlink()
            self.made[version] = made[0]
        return self.made[version]

    def start(self, version, seed):
        base = self.folder / f"v{version}-{seed}.db"
        base.write_bytes(self.old(version))
        if seed is not None:
            hostdb_seed.fill(str(base), version, seed)
        return base

    def one(self, job):
        version, seed = job
        base = self.start(version, seed)
        outcome, files = {}, {}
        for name, binary in self.arms.items():
            files[name] = base.with_name(f"{base.stem}-{name}.db")
            shutil.copyfile(base, files[name])
            outcome[name] = migrate(binary, files[name])
        assert outcome["rust"] == outcome["blood"], f"schema {version} seed {seed}: {outcome}"
        rows = {name: hostdb_seed.contents(path) for name, path in files.items()}
        for left, right in zip(*rows.values()):
            assert left == right, f"schema {version} seed {seed}: {left[0]} differs"
        migrated = outcome["rust"][0] == 0
        if migrated:
            if not random_values(files["rust"]):
                assert content(files["rust"]) == content(files["blood"]), f"schema {version} seed {seed}: files differ"
            # Either writer opens the other's result and has nothing left to do.
            for name, path in files.items():
                before = content(path)
                other = self.arms["blood" if name == "rust" else "rust"]
                assert migrate(other, path) == outcome["rust"], f"schema {version} seed {seed}: reopen by the other writer"
                assert content(path) == before, f"schema {version} seed {seed}: the other writer changed a current file"
        for path in (base, *files.values()):
            path.unlink()
        return migrated

    def every(self, listed, seeds):
        jobs = [(version, seed) for version in listed for seed in seeds]
        with ThreadPoolExecutor(WORKERS) as pool:
            return list(pool.map(self.one, jobs))

    def fresh(self):
        """New files, also in folders that do not exist, are equal byte for byte."""
        for place in ("new.db", "a/b c/é/new.db"):
            files = []
            for name, binary in self.arms.items():
                path = self.folder / f"fresh-{name}" / place
                assert migrate(binary, path)[0] == 0
                files.append(content(path))
                assert [p.name for p in path.parent.iterdir()] == ["new.db"], "a clean close leaves no sidecar"
            assert files[0] == files[1], f"{place}: new files differ"
        blocked = self.folder / "fresh-rust/new.db/below/x.db"
        replies = [migrate(binary, blocked) for binary in self.arms.values()]
        assert replies[0] == replies[1] and replies[0][0] == 1, replies
        return 3

    def markers(self):
        """Newer, damaged and odd version markers. A refusal leaves the file alone."""
        count = 0
        for value in (87, "87", 999999, 9223372036854775807, -1, "-1", "", "abc", " 86 ", "+86", "86.0", 86.0, None, b"86", "085", 0, "0", "47"):
            base = self.folder / "marker.db"
            base.unlink(missing_ok=True)
            assert migrate(self.arms["rust"], base)[0] == 0
            db = sqlite3.connect(base)
            db.execute("PRAGMA user_version=7")
            try:
                db.execute("UPDATE app_state SET value=? WHERE key='schema_version'", [value])
            except sqlite3.IntegrityError:
                db.execute("DELETE FROM app_state WHERE key='schema_version'")
            db.commit()
            db.close()
            before, results = content(base), []
            for name, binary in self.arms.items():
                path = self.folder / f"marker-{name}.db"
                shutil.copyfile(base, path)
                reply = migrate(binary, path)
                results.append((reply, hostdb_seed.contents(path)))
                if reply[0]:
                    assert content(path) == before, f"{name} changed a database that it refused ({value!r})"
                with database(path) as db:
                    assert db.execute("PRAGMA user_version").fetchone() == (7,)
            assert results[0] == results[1], f"marker {value!r}: {results[0][0]} {results[1][0]}"
            count += 1
        return count

    def sidecars(self):
        """The host keeps its own connection open when a writer stops, and that one goes on in WAL mode."""
        for name, binary in self.arms.items():
            folder = self.folder / f"sidecars-{name}"
            folder.mkdir()
            server = Server(binary, folder)
            assert b'"ok":true' in server.ask("set_state", {"key": "probe", "value": "kept"})
            wal = server.path.with_name("state.sqlite-wal")
            assert wal.exists(), f"{name} serves without a log"
            other = sqlite3.connect(server.path)
            assert other.execute("PRAGMA journal_mode").fetchone() == ("wal",)
            assert server.close() == (0, b"", b"")
            assert wal.exists(), f"{name} removed a log that is in use"
            assert other.execute("PRAGMA journal_mode").fetchone() == ("wal",)
            assert other.execute("SELECT value FROM app_state WHERE key='probe'").fetchone() == ("kept",)
            other.execute("INSERT INTO app_state VALUES('later','1')")
            other.commit()
            other.close()
            assert [p.name for p in folder.iterdir()] == ["state.sqlite"], "the last close leaves no sidecar"
            alone = Server(binary, folder)
            alone.ask("ping")
            assert alone.close() == (0, b"", b"")
            assert content(alone.path)[18:20] == b"\2\2", f"{name} left the WAL mode"
        return 1

    def odd_tables(self):
        """Two projects of one folder meet a table of another shape, or a date that no clock has. Notes are never lost."""
        two = "".join(f"INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES('{name}','P','posix','/p','{date}');" for name, date in (("a", "{0}"), ("b", "{1}")))
        fine = ("2024-01-01T00:00:00.000Z", "2024-01-02T00:00:00.000Z")
        cases = {
            "notes": (fine, "ALTER TABLE project_notes RENAME COLUMN doc TO text; INSERT INTO project_notes(project_id,text,todos,updated_at) VALUES('b','kept','[]','x');"),
            "no-watches": (fine, "DROP TABLE pr_watches;"),
            "date": (("2024-01-01T9000000000000000000:00:00Z", "2024-01-01T00:9223372036854775807:00Z"), ""),
        }
        for name, (dates, change) in cases.items():
            base = self.start(49, None)
            db = sqlite3.connect(base)
            db.executescript(two.format(*dates) + change)
            db.commit()
            db.close()
            outcome = []
            for arm, binary in self.arms.items():
                path = base.with_name(f"odd-{arm}.db")
                shutil.copyfile(base, path)
                outcome.append((migrate(binary, path), hostdb_seed.contents(path)))
                if name == "notes":
                    with database(path) as db:
                        assert db.execute("SELECT text FROM project_notes").fetchall() == [("kept",)], f"{arm} lost a note"
                path.unlink()
            base.unlink()
            assert outcome[0] == outcome[1], f"{name}: rust {outcome[0][0]} blood {outcome[1][0]}"
        return len(cases)

    def unchanged(self):
        """`--migrate` on a current file writes nothing, in either journal mode."""
        for name, binary in self.arms.items():
            for mode in ("delete", "wal"):
                path = self.folder / f"current-{name}-{mode}.db"
                assert migrate(binary, path)[0] == 0
                db = sqlite3.connect(path)
                assert db.execute(f"PRAGMA journal_mode={mode}").fetchone() == (mode,)
                db.close()
                before = content(path)
                assert migrate(binary, path)[0] == 0
                assert content(path) == before, f"{name} changed a current file in {mode} mode"
        return 2

    def raced(self, rounds=8):
        """Several writers, of both kinds, create one database at the same moment."""
        for turn in range(rounds):
            path = self.folder / f"raced-{turn}" / "state.sqlite"
            starts = [Talk(binary, ["--batch", "--database", str(path)]) for binary in list(self.arms.values()) * 3]
            for talk in starts:
                with talk:
                    assert talk.close() == (0, b"", b""), f"{talk.what} complained beside other writers"
            db = sqlite3.connect(path)
            assert db.execute("SELECT value FROM app_state WHERE key='schema_version'").fetchone() == (str(LATEST),)
            assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            db.close()
        # Another program is filling the empty file when the writer starts. The writer has to
        # wait for the lock before it looks, or neither of the two can go on.
        for name, binary in self.arms.items():
            path = self.folder / f"raced-{name}.db"
            rival = sqlite3.connect(path, isolation_level=None, timeout=1)
            rival.execute("BEGIN IMMEDIATE")
            rival.execute("CREATE TABLE competitor(id INTEGER)")
            with Talk(binary, ["--migrate", "--database", str(path)]) as talk:
                time.sleep(.4)
                assert talk.process.poll() is None, f"{name} did not wait"
                rival.execute("COMMIT")
                assert talk.close()[2] == b"", f"{name} complained after another program filled the file"
            assert rival.execute("SELECT count(*) FROM competitor").fetchone() == (0,)
            assert rival.execute("SELECT value FROM app_state WHERE key='schema_version'").fetchone() == (str(LATEST),)
            rival.close()
        return rounds + 1

    def starved(self):
        """A file that may not grow far enough. An upgrade leaves the old version, and works later."""
        if os.name == "nt":
            return 0
        import resource
        # Python ignores SIGXFSZ, and the writer inherits that, so a write fails instead.
        assert signal.getsignal(signal.SIGXFSZ) == signal.SIG_IGN
        count = 0
        for version, seed in ((None, None), (47, 0), (68, 3), (84, 3)):
            base = None if version is None else self.start(version, seed)
            room = 0 if base is None else base.stat().st_size
            for extra in (0, 8192, 65536):
                results = []
                for name, binary in self.arms.items():
                    path = self.folder / f"starved-{name}.db"
                    if base is not None:
                        shutil.copyfile(base, path)
                    limit = room + extra
                    code, out, err = launch(binary, ["--migrate", "--database", str(path)], expect=ANY, restore_signals=False,
                                            preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_FSIZE, (limit, resource.RLIM_INFINITY)))
                    left = hostdb_seed.contents(path)
                    results.append((code, out, err, left))
                    if code and base is None:
                        assert left[0] == [], f"{name} left part of a new database"
                    assert migrate(binary, path)[0] == 0, f"{name} cannot continue from schema {version} after a full disk"
                    for old in self.folder.glob(path.name + "*"):
                        old.unlink()
                assert results[0] == results[1], f"schema {version} with {extra} bytes left: {results[0][:3]} {results[1][:3]}"
                count += results[0][0] != 0
            if base is not None:
                base.unlink()
        assert count >= 4, f"only {count} of the upgrades ran out of space"
        return count

    def contended(self, rounds=6):
        """Start while another connection commits all the time.

        In WAL mode a transaction that reads before it writes fails at once when a
        commit lands in between, so every startup transaction must begin with the lock.
        """
        def compete(path, stop, count):
            db = sqlite3.connect(path, isolation_level=None, timeout=0)
            while not stop.is_set():
                try:
                    db.execute("INSERT INTO app_state(key,value) VALUES('competitor','1') ON CONFLICT(key) DO UPDATE SET value=value+1")
                    count[0] += 1
                except sqlite3.OperationalError:
                    count[1] += 1
                # Without a pause the lock is never free when the other side retries.
                time.sleep(.0003)
            db.close()

        total = 0
        for version, setup in ((LATEST, ""), (LATEST, "UPDATE conversation_search_meta SET generation='3.visual2'"), (68, ""), (79, ""), (84, "")):
            for name, binary in self.arms.items():
                committed = refused = 0
                for turn in range(rounds):
                    path = self.folder / f"busy-{name}-{turn}.db"
                    for old in path.parent.glob(path.name + "*"):
                        old.unlink()
                    path.write_bytes(self.old(version))
                    db = sqlite3.connect(path)
                    db.execute("PRAGMA journal_mode=WAL")
                    db.execute(setup or "SELECT 1")
                    db.commit()
                    stop, count = threading.Event(), [0, 0]
                    rival = threading.Thread(target=compete, args=(path, stop, count))
                    rival.start()
                    try:
                        # A server start uses WAL. It ends when the input does.
                        _, _, err = launch(binary, ["--batch", "--database", str(path)])
                    finally:
                        stop.set()
                        rival.join()
                    assert err == b"", f"{name} from schema {version}: {err[:300]!r}"
                    stored = db.execute("SELECT value,(SELECT generation FROM conversation_search_meta) FROM app_state WHERE key='schema_version'").fetchone()
                    assert stored == (str(LATEST), "4.visual2"), stored
                    db.close()
                    committed, refused = committed + count[0], refused + count[1]
                assert committed and refused, f"the rival never met {name}: {committed} {refused}"
            total += 1
        return total


# Every test of the Rust writer about versions, stored numbers and images, and what covers it here.
_m, _c, _t = "migrations.rs::", "migrations/contention_tests.rs::", "migrations/transforms.rs::"
RUST_TESTS = {
    _m + "repairs_multiple_missing_columns_in_one_table": ["blood:missing columns of one table are repaired together"],
    _m + "registry_digest_matches_pinned_value": ["blood:the registry digest is the pinned one"],
    _m + "digest_text_rejects_no_empty_registry": ["blood:the registry digest is the pinned one"],
    _m + "fresh_migration_reaches_schema_86": ["fresh", "every"],
    _m + "refuses_invalid_or_newer_schema_before_writing": ["markers"],
    _m + "missing_marker_on_migrated_profile_cannot_replay_migrations": ["markers"],
    _m + "fresh_schema_rolls_back_as_a_unit_on_storage_exhaustion": ["starved", "blood:a new database that runs out of space stays empty"],
    _m + "interrupted_schema_changes_roll_back_and_resume": ["starved", "blood:an interrupted migration rolls back and resumes"],
    _m + "schema_85_database_with_worktree_threads_opens_unchanged": ["every"],
    _m + "catalog_date_indexes_support_seek_on_new_and_reopened_databases": ["blood:catalog pages by date use an index, also after it was lost"],
    _m + "migration_is_idempotent_at_latest_version": ["every", "blood:a migration that another connection finished is not replayed"],
    _m + "schedule_search_text_matches_javascript_nfkc_lowercase": ["blood:search text is NFKC in lowercase"],
    _m + "clean_shutdown_keeps_wal_and_sidecars_for_other_connections": ["sidecars"],
    _m + "configure_connection_and_open_and_migrate_set_bounded_pragmas": ["sidecars", "blood:a connection keeps its memory small"],
    _c + "reopening_a_current_database_survives_concurrent_commits": ["contended"],
    _c + "upgrading_an_older_database_survives_concurrent_commits": ["contended"],
    _c + "rebuilding_the_search_generation_survives_concurrent_commits": ["contended"],
    _c + "creating_a_database_survives_a_concurrent_commit": ["raced", "locks_first"],
    _c + "does_not_replay_migrations_another_connection_finished": ["blood:a migration that another connection finished is not replayed"],
    _c + "migrating_a_current_database_leaves_the_file_unchanged": ["unchanged"],
    "migrations/profile.rs::refuses_drift_before_runtime_admission": ["blood:drift is refused before a host writes"],
    _t + "inline_image_backfill_covers_multiple_batches": ["blood:the image backfill covers several batches and is repeatable"],
    _t + "context_suffix_matching_is_utf8_boundary_safe": ["blood:a context size is split from ASCII digits only"],
    _t + "base64_dimension_probe_is_utf8_boundary_safe": ["blood:text around a multi-byte character is not an image"],
    _t + "classify_inline_image_is_utf8_boundary_safe": ["blood:text around a multi-byte character is not an image"],
    _t + "classify_inline_image_keeps_javascript_prefix_semantics": ["blood:an image is known by its first characters", "blood:text around a multi-byte character is not an image"],
    _t + "a_project_merge_keeps_a_watch_selection_from_a_newer_app": ["blood:a merge of two projects keeps a watch selection from a newer app"],
    _t + "jpeg_height_comes_from_the_frame_header": ["blood:a JPEG height comes from the frame header"],
    _t + "png_orientation_comes_from_the_exif_chunk": ["blood:a PNG turns by its eXIf chunk"],
    _t + "a_cut_webp_exif_chunk_asks_for_more_bytes": ["blood:a WebP whose EXIF chunk is cut asks for more"],
    _t + "duplicate_folders_merge_when_upgrading_from_before_schema_50": ["every"],
    "base_schema.rs::base_schema_ddl_sha256_matches_pinned_digest": ["blood:the registry digest is the pinned one"],
    "js_json.rs::matches_json_stringify_for_usage_cost_values": ["blood:stored numbers are written as JSON.stringify writes them"],
    "js_json.rs::negative_zero_serializes_as_zero": ["blood:stored numbers are written as JSON.stringify writes them"],
    "js_json.rs::integer_numbers_keep_exact_values": ["blood:stored numbers are written as JSON.stringify writes them"],
    "js_json.rs::strings_and_control_escapes_match_json_stringify": ["blood:text is escaped as JSON.stringify escapes it"],
    "js_json.rs::preserves_object_insertion_order_and_arrays": ["blood:objects keep insertion order, and a removal moves the last member"],
}
