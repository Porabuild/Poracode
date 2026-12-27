"""SQLite compatibility, interrupted upgrades and v6 recovery scenarios."""
from __future__ import annotations

import contextlib
import hashlib
import json
import shutil
import sqlite3
import subprocess as sp
import sys
import time
import uuid

from executor import MIGRATION, ROOT_ID, identity, service, uid
from lab import WINDOWS, identical, require
from verify_execd import launch, program, stable_rows, stream, take_inventory


@contextlib.contextmanager
def database(folder):
    path = folder / "custody.sqlite3"
    require(path.is_file() and not path.is_symlink(), "store missing")
    with contextlib.closing(sqlite3.connect(path)) as db:
        with db:
            yield db


def seed(binary, folder, env, version=5):
    with service(binary, folder, env, version) as owner:
        peer = owner.connect()
        identical("initial inventory", [], peer.open())
        peer.shutdown()
    with database(folder) as db:
        identical("schema version", version, db.execute("PRAGMA user_version").fetchone()[0])
        identical("application id", 0x50455844, db.execute("PRAGMA application_id").fetchone()[0])
    return owner.ready["executorStoreId"]


def signatures(folder):
    with database(folder) as db:
        check = db.execute("PRAGMA integrity_check").fetchall()
        identical("database integrity", [("ok",)], check)
        objects = db.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
        state = db.execute("SELECT highest_epoch,authority,highest_seq,admitted_count,saturated,"
                           "highest_incarnation,readoption_count FROM state").fetchall()
        rows = db.execute("SELECT generation_id,operation_seq,scope_key,state,proof,exit_code "
                          "FROM executions ORDER BY operation_seq").fetchall()
        closed = db.execute("SELECT count(*) FROM instances WHERE closed=0").fetchone()[0]
        return objects, state, rows, closed


def seed_records(folder, count, state="retired"):
    rows = []
    for i in range(1, count+1):
        ids = identity(i)
        generation = ids["executionGenerationId"]
        job = "Local\\poracode-execd-" + ROOT_ID + "-" + generation if WINDOWS else f"pgid:0:{generation}"
        rows.append((generation, i, ids["leaseId"], "scope-" + str(i), state, job, int(state == "retired")))
    with database(folder) as db:
        db.executemany("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,"
                       "claim_epoch,state,job_name,session_id,cols,rows,proof,created_at,updated_at) "
                       "VALUES(?1,?1,?2,?3,?4,1,?5,?6,'fixture',80,24,?7,1,1)", rows)
        db.execute("UPDATE state SET highest_seq=?,admitted_count=?", (count, count))


def cross_open(pair, root, env):
    for version in [5, 6]:
        def exercise(binary):
            other = pair.blood if binary == pair.rust else pair.rust
            folder = root / f"cross-#%-{version}-{binary.parent.name}"
            with service(binary, folder, env, version) as owner:
                initial = owner.connect()
                initial.open()
                execution, _ = launch(initial, root, env, "once", "c3a9ff00")
                identical("cross-version bytes", b"\xc3\xa9\xff\0", stream(initial, execution, 4))
                initial.until("retired")
                initial.shutdown()
                store = owner.ready["executorStoreId"]
            initial_schema = signatures(folder)
            with service(other, folder, env, version, create=False) as reader:
                identical("persistent identity", store, reader.ready["executorStoreId"])
                peer = reader.connect(epoch=2)
                rows = stable_rows(peer.open(repeat=True))
                require(len(rows) == 1 and rows[0]["state"] == "retired", "retirement lost on swap")
                if version == 6:
                    identical("volatile output became gap", "gap", rows[0]["outputDisposition"])
                peer.shutdown()
            with service(binary, folder, env, version, create=False) as back:
                peer = back.connect(epoch=3)
                identical("second reopen", rows, stable_rows(peer.open()))
                peer.shutdown()
            return initial_schema, signatures(folder), rows
        pair.compare(f"store.swap-v{version}", exercise)


def upgrades(pair, root, env):
    seed_folder = root / "source-v4"
    store = seed(pair.rust, seed_folder, env)
    seed_records(seed_folder, 3)
    with database(seed_folder) as db:
        db.executescript("DROP TABLE readoptions; ALTER TABLE state DROP COLUMN readoption_count;"
                         "ALTER TABLE state DROP COLUMN incarnation_instance;"
                         "ALTER TABLE state DROP COLUMN highest_incarnation; PRAGMA user_version=4;")
    def exercise(binary):
        folder = root / ("upgrade-" + binary.parent.name)
        shutil.copytree(seed_folder, folder)
        with service(binary, folder, env, create=False) as owner:
            identical("old store id", store, owner.ready["executorStoreId"])
            peer = owner.connect(epoch=2)
            v5 = stable_rows(peer.open())
            peer.shutdown()
        with database(folder) as db:
            identical("v4 upgrade", (5,), db.execute("PRAGMA user_version").fetchone())
        with service(binary, folder, env, version=6, create=False) as owner:
            peer = owner.connect(epoch=3)
            v6 = stable_rows(peer.open(repeat=True))
            peer.shutdown()
        with database(folder) as db:
            identical("v6 upgrade", (6,), db.execute("PRAGMA user_version").fetchone())
            key, rev = db.execute("SELECT receipt_key,receipt_revision FROM recovery_meta").fetchone()
            require(json.loads(key)["binding"]["migrationId"] == MIGRATION and rev > 0, "missing receipt binding")
        require(len(v6) == len(v5) == 3, "lost historical records")
        for version, changes in [(5, {}), (6, {"migrationId": uid(99)})]:
            with service(binary, folder, env, version, create=False, expect_ready=False, patch=changes) as invalid:
                identical("wrong generation refused", "executor store unavailable", invalid.ready["detail"])
        return v5, v6, signatures(folder)
    pair.compare("store.upgrade", exercise)


def rejected_stores(pair, root, env):
    source = root / "corruption-base"
    seed(pair.rust, source, env)
    seed_records(source, 2)
    changes = {
        "future": "PRAGMA user_version=7",
        "old": "PRAGMA user_version=3",
        "foreign": "PRAGMA application_id=1",
        "other-root": "UPDATE state SET root_id='" + str(uuid.uuid4()) + "'",
        "witness": "UPDATE state SET highest_seq=1",
        "missing": "DELETE FROM executions WHERE operation_seq=1",
        "bad-proof": "UPDATE executions SET proof=0 WHERE operation_seq=1",
        "epoch": "UPDATE state SET authority=NULL",
        "incarnation": "UPDATE state SET incarnation_instance=NULL, highest_incarnation=70",
        "readoptions": "UPDATE state SET readoption_count=1",
        "invalid-instance": "UPDATE instances SET closed=0,creation_ticks='0'",
        "wal": "",
        "header": "",
    }
    for case, sql in changes.items():
        def exercise(binary):
            folder = root / (case + "-" + binary.parent.name)
            shutil.copytree(source, folder)
            dbfile = folder / "custody.sqlite3"
            if sql:
                with database(folder) as db:
                    db.execute(sql)
            elif case == "wal":
                (folder / "custody.sqlite3-wal").write_bytes(b"untouched")
            else:
                dbfile.write_bytes(b"truncated")
            def contents():
                return {p.name: hashlib.sha256(p.read_bytes()).digest() for p in folder.iterdir()}
            original = contents()
            with service(binary, folder, env, create=False, expect_ready=False) as refused:
                require(refused.ready["detail"] == "executor store unavailable", "foreign state accepted")
            if case in {"future", "old", "foreign", "other-root", "wal", "header"}:
                identical("preflight must not write or recover", original, contents())
            return refused.ready
        pair.compare("store.reject-" + case, exercise)


def pages(pair, root, env):
    source = root / "snapshot-data"
    seed(pair.rust, source, env, version=6)
    seed_records(source, 267)
    def exercise(binary):
        folder = root / ("pages-" + binary.parent.name)
        shutil.copytree(source, folder)
        with service(binary, folder, env, version=6, create=False, framing="flag") as owner:
            old = owner.connect(epoch=2)
            items, sizes = old.pages(repeat=True)
            identical("paged inventory", [128, 128, 11], sizes)
            identical("history order", list(range(1, 268)), [row["operationSeq"] for row in items])
            fence = dict(snapshotId=old.barrier["binding"]["snapshotId"], receiptId=uid(990))
            old.send("inventory-commit", fence)
            old.read("inventory-fenced")
            old.close()
            peer = owner.connect(epoch=2, incarnation=2)
            require(peer.barrier["binding"]["snapshotId"] != fence["snapshotId"], "reused snapshot")
            peer.send("open", fence)
            try:
                reply = peer.read()
            except (EOFError, ConnectionResetError, BrokenPipeError):
                reply = None
            require(reply is None, "foreign receipt was accepted")
            peer.close()
            active = owner.connect(epoch=2, incarnation=3)
            identical("stale receipt must leave inventory intact", items, active.open(repeat=True))
            active.shutdown()
        return items, sizes
    pair.compare("recovery.pages", exercise)


def pending(pair, root, env):
    def exercise(binary):
        folder = root / ("range-" + binary.parent.name)
        with service(binary, folder, env, version=6, framing="env") as owner:
            initial = owner.connect()
            initial.open()
            execution, _ = launch(initial, root, env, "once", "010203040506070809")
            stream(initial, execution, 9)
            initial.until("retired")
            initial.send("output-ack", execution, committedHighWaterByte=4)
            # A stale renewal response is a round-trip barrier behind the ack.
            initial.send("renew", execution)
            initial.read("error")
            initial.close()
            peer = owner.connect(incarnation=2)
            rows = stable_rows(peer.open())
            require(len(rows) == 1 and rows[0]["outputDisposition"] == "pending" and
                    rows[0]["finalFromByte"] == 4 and rows[0]["finalToByte"] == 9, "bad final range")
            peer.send("collect-final", execution, committedHighWaterByte=2)
            data = stream(peer, execution, 5, 4)
            identical("pending tail", b"\x05\x06\x07\x08\x09", data)
            peer.send("output-ack", execution, committedHighWaterByte=99)
            peer.send("renew", execution)
            peer.read("error")
            peer.close()
            last = owner.connect(incarnation=3)
            acked = stable_rows(last.open())
            require(acked[0]["outputDisposition"] == "acknowledged" and acked[0]["finalFromByte"] is None,
                    "acknowledged range retained")
            last.shutdown()
            return rows, data, acked
    pair.compare("recovery.pending", exercise)


def refused_write(pair, root, env):
    for stage, trigger in [
        ("insert", "BEFORE INSERT ON executions"), ("started", "BEFORE UPDATE OF pid ON executions"),
        ("closed", "BEFORE UPDATE OF closed ON instances WHEN new.closed=1"),
    ]:
        def exercise(binary):
            folder = root / (stage + "-tx-" + binary.parent.name)
            seed(binary, folder, env)
            with database(folder) as db:
                db.execute("CREATE TRIGGER reject " + trigger + " BEGIN SELECT RAISE(FAIL,'fixture'); END;")
            marker = root / "side-effect"
            with service(binary, folder, env, create=False) as owner:
                peer = owner.connect(epoch=2)
                peer.open()
                if stage == "closed":
                    peer.send("shutdown")
                else:
                    peer.send("start", identity(), scopeKey="guard", **program(root, env, "record", marker))
                try:
                    reply = peer.read(timeout=9)
                except (EOFError, ConnectionResetError, BrokenPipeError):
                    reply = None
                require(not reply or reply["type"] not in ("started", "shutdown-complete", "retired"),
                        "commit failure yielded affirmative protocol evidence")
                owner.wait(1)
            require(not marker.exists(), "process executed before durable commit")
            with database(folder) as db:
                return reply, db.execute("SELECT highest_seq,admitted_count FROM state").fetchone()
        pair.compare("store.abort-" + stage, exercise)


def locks(pair, root, env):
    from concurrent.futures import ThreadPoolExecutor
    for wait in (True, False):
        def exercise(binary):
            folder = root / f"locked-{binary.parent.name}-{wait}"
            with service(binary, folder, env) as owner:
                first = owner.connect()
                first.open()

                def attempt():
                    with service(binary, folder, env, create=False, expect_ready=wait) as contender:
                        if not wait:
                            return contender.ready
                        peer = contender.connect(epoch=2)
                        items = peer.open()
                        peer.shutdown()
                        return items
                if wait:
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        pending = pool.submit(attempt)
                        time.sleep(0.35)
                        require(not pending.done(), "second owner did not wait for exclusive store")
                        identical("first owner remains authoritative", [], take_inventory(first))
                        first.shutdown()
                        result = pending.result(timeout=12)
                        identical("contender acquired released store", [], result)
                else:
                    before = time.monotonic()
                    result = attempt()
                    require(time.monotonic() - before >= 9.5, "busy deadline not respected")
                    identical("busy error", "executor store busy", result["detail"])
                    first.shutdown()
            return result
        pair.compare("store.lock-" + ("wait" if wait else "busy"), exercise)


def journal(pair, root, env):
    def exercise(binary):
        folder = root / ("journal-" + binary.parent.name)
        seed(binary, folder, env)
        with database(folder) as db:
            db.executemany("INSERT INTO instances VALUES(?,?,1,'1','fixture',1,1)",
                           [(uid(200 + i), uid(400 + i)) for i in range(150)])
        script = ("import os,sqlite3,sys; db=sqlite3.connect(sys.argv[1]); "
                  "db.executescript('PRAGMA cache_size=1; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; "
                  "UPDATE state SET highest_epoch=77; UPDATE instances SET session_id=hex(zeroblob(1500));'); "
                  "os._exit(0)")
        sp.run([sys.executable, "-c", script, str(folder / "custody.sqlite3")], cwd=root,
               env=env, check=True, timeout=10)
        require((folder / "custody.sqlite3-journal").stat().st_size > 512, "no hot journal")
        with service(binary, folder, env, create=False) as owner:
            identical("rolled back transaction", 1, owner.ready["highestAcceptedEpoch"])
            peer = owner.connect(epoch=2)
            peer.open()
            peer.shutdown()
        require(not (folder / "custody.sqlite3-journal").exists(), "journal not recovered")
        return signatures(folder)
    pair.compare("store.hot-journal", exercise)


def capacity(pair, root, env):
    source = root / "capacity-source"
    seed(pair.rust, source, env)
    seed_records(source, 4096, "not-admitted")
    def exercise(binary):
        folder = root / ("capacity-" + binary.parent.name)
        shutil.copytree(source, folder)
        # v6 streams history without applying the v5 single-frame inventory
        # limit. Not-admitted records do not take a live execution slot.
        with service(binary, folder, env, 6, create=False, framing="flag") as owner:
            peer = owner.connect(epoch=2)
            rows = peer.open()
            require(len(rows) == 4096 and all(item["state"] == "not-admitted" for item in rows),
                    "history prevented bounded v6 recovery")
            execution, start = launch(peer, root, env, "once", "4142", seq=4097)
            identical("available slot", b"AB", stream(peer, execution, 2))
            peer.until("retired")
            peer.shutdown()
            return len(rows), rows[-1], start["operationSeq"]
    pair.compare("store.capacity", exercise)


def invalid_recovery(pair, root, env):
    def exercise(binary):
        folder = root / ("bad-page-" + binary.parent.name)
        with service(binary, folder, env, version=6, framing="flag") as owner:
            outcomes = []
            for inc, issue in enumerate(["first", "ordinal", "cursor", "wrong", "before-commit",
                                          "bad-receipt", "v5"], 1):
                peer = owner.connect(incarnation=inc)
                snapshot = peer.barrier["binding"]["snapshotId"]
                if issue == "first":
                    peer.send("inventory")
                elif issue == "v5":
                    peer.send("open", v=5)
                elif issue == "before-commit":
                    peer.pages()
                    peer.send("open", snapshotId=snapshot, receiptId=uid(89))
                elif issue == "bad-receipt":
                    peer.pages()
                    peer.send("inventory-commit", snapshotId=snapshot, receiptId=uid(89))
                    peer.read("inventory-fenced")
                    peer.send("open", snapshotId=snapshot, receiptId=uid(90))
                else:
                    peer.send("inventory-next", snapshotId=uid(80) if issue == "wrong" else snapshot,
                              ordinal=1 if issue == "ordinal" else 0, afterSeq=1 if issue == "cursor" else 0)
                try:
                    reply = peer.read(timeout=4)
                except (EOFError, ConnectionResetError, BrokenPipeError):
                    reply = None
                if WINDOWS and issue == "v5":
                    identical("malformed Windows v6 control", dict(type="error", v=6, rootId=ROOT_ID,
                              code="protocol", detail="invalid request or executor state"), reply)
                    owner.wait(1)
                else:
                    require(reply is None, f"invalid recovery {issue} did not revoke the client")
                outcomes.append(issue)
                peer.close()
            if not WINDOWS:
                peer = owner.connect(incarnation=8)
                peer.open()
                peer.shutdown()
            return outcomes
    pair.compare("recovery.invalid", exercise)


def saturation(pair, root, env):
    source = root / "capacity-v5"
    seed(pair.rust, source, env)
    seed_records(source, 1750, "not-admitted")
    def exercise(binary):
        folder = root / ("full-" + binary.parent.name)
        shutil.copytree(source, folder)
        marker = root / "must-never-start"
        existing = identity(1)
        responses = []
        for epoch in [2, 3]:
            with service(binary, folder, env, create=False) as owner:
                peer = owner.connect(epoch=epoch)
                require(len(peer.open()) == 1750, "v5 history missing")
                peer.send("start", existing, scopeKey="scope-1", **program(root, env, "record", marker))
                previous = peer.read("error")
                identical("committed refusal", "terminal launch not admitted", previous["detail"])
                peer.send("start", identity(1751), scopeKey="fresh", **program(root, env, "record", marker))
                denied = peer.read("error")
                identical("no false claim of durable refusal", "terminal launch failed", denied["detail"])
                peer.shutdown()
                responses.append([previous, denied])
            require(not marker.exists(), "saturated store still ran a command")
            with database(folder) as db:
                identical("saturation witness", (1750, 1750, 1),
                          db.execute("SELECT admitted_count,highest_seq,saturated FROM state").fetchone())
        return responses
    pair.compare("store.saturation", exercise)
