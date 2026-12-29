"""Requests for the execution-custody journal. Run them with `COMPARE`, since the journal is a second file."""
import hashlib
import itertools
import json
import os
import random
import sqlite3

import hostdb_run
from hostdb_custody import NAME, compare as COMPARE, journal, uid
from hostdb_fixtures import Cases

MAX = 9007199254740991
PIDMAX = 4294967295
ROOT, OWNER, WRITER, AUTHORITY = uid("root"), uid("owner"), uid("writer"), uid("authority")
EXEC, STORE, BOOT = uid("exec"), uid("store"), uid("boot")
EPOCH = 3
AUTH = {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "ownerGeneration": OWNER, "writerGeneration": WRITER}
KEY = "ab" * 32
PROOF = {"executorConfirmed": True, "kernelEmpty": True, "resourcesJoined": True, "launchEffectsFenced": True}
OPEN = ("execution_custody_open", {"ownerGeneration": OWNER, "writerGeneration": WRITER})
D1, D2 = "a" * 64, "b" * 64
CASES = case = Cases()


def act(action, **more):
    return "execution_custody_commit", {"authority": AUTH, "action": action, **more}


def ask(query, **more):
    return "execution_custody_read", {"authority": AUTH, "query": query, **more}


def retirement(launch):
    b = bytearray(hashlib.sha256(f"execution-custody:v1:retire:{launch}".encode()).digest()[:16])
    b[6], b[8] = b[6] & 15 | 128, b[8] & 63 | 128
    h = b.hex()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"


def job(name, pid=None):
    return f"pgid:{pid if pid else 0}:{uid(name)}"


class Journal:
    """Rows of a journal at the current version, or of an older one."""

    def __init__(self, version=7, epoch=EPOCH, wal=True, authority=True):
        self.version, self.wal, self.rows, self.sequence = version, wal, [], 0
        if authority:
            self.add("execution_authority", id=1, root_id=ROOT, root_epoch=epoch, authority_instance_id=AUTHORITY, owner_generation=OWNER,
                     writer_generation=WRITER, created_at=1, updated_at=1)
            for n in sorted({1, 2, epoch}):
                if n <= epoch:
                    self.add("execution_epochs", root_epoch=n, root_id=ROOT, authority_instance_id=AUTHORITY if n == epoch else uid(f"a{n}"),
                             owner_generation=OWNER, writer_generation=WRITER, created_at=n)

    def add(self, table, **row):
        self.rows.append((table, row))
        return self

    def sql(self, text):
        self.rows.append((None, text))
        return self

    def executor(self, name="exec", store=STORE, epoch=EPOCH, witness=0, minted=2, keyed=True, ticks="900", pid=77, authority=AUTHORITY, at=5):
        row = dict(executor_instance_id=uid(name), root_id=ROOT, authority_instance_id=authority, root_epoch=epoch, highest_accepted_epoch=epoch,
                   executor_store_id=store, highest_admitted_operation_seq=witness, pid=pid, boot_id=BOOT, created_at=at, updated_at=at)
        if self.version >= 5:
            row.update(pipe_endpoint="/tmp/x.sock" if keyed else None, control_key=KEY if keyed else None,
                       highest_minted_controller_incarnation=minted, process_creation_time=ticks)
        return self.add("executor_instances", **row)

    def claim(self, name, scope=None, state="running", desired="run", seq=None, op=None, outcome=None, executor="exec", epoch=EPOCH, lease="",
              pid=None, ticks=None, jobname=None, digest=D1, kind=None, distro=None, oplease=None, **more):
        scope = scope or f"scope-{name}"
        lease = uid(f"lease-{name}") if lease == "" else lease
        op = op or {"prepared": "prepared", "dispatching": "dispatching", "running": "completed", "retired": "completed"}.get(state, "ambiguous")
        row = dict(execution_generation_id=uid(name), root_id=ROOT, scope_kind="controlled-windows-terminal", scope_key=scope, launch_digest=digest,
                   launch_schema_version=1, lease_id=lease, executor_instance_id=executor and uid(executor), os_pid=pid, os_creation_time=ticks,
                   state=state, desired_state=desired, created_at=10, updated_at=10)
        launch = dict(operation_id=uid(name), execution_generation_id=uid(name), scope_kind="controlled-windows-terminal", scope_key=scope,
                      kind="launch", request_digest=digest, state=op, outcome=outcome, created_at=10, updated_at=10)
        if self.version >= 2:
            row.update(root_epoch=epoch if executor else None, job_name=jobname)
            launch.update(root_epoch=epoch if executor else None, operation_seq=seq)
            self.sequence = max(self.sequence, seq or 0)
        if self.version >= 5:
            launch.update(lease_id=oplease or lease)
        if self.version >= 6:
            row.update(executor_kind=kind, wsl_distro=distro)
        row.update(more)
        self.add("execution_claims", **row)
        return self.add("execution_operations", **launch)

    def op(self, name, claim, kind="re-adopt", state="ambiguous", seq=None, lease=None, incarnation=None, epoch=EPOCH, outcome=None, scope=None, ident=None):
        row = dict(operation_id=ident or uid(name), execution_generation_id=uid(claim), scope_kind="controlled-windows-terminal",
                   scope_key=scope or f"scope-{claim}", kind=kind, request_digest=D2, state=state, outcome=outcome, created_at=11, updated_at=11)
        if self.version >= 2:
            row.update(root_epoch=epoch, operation_seq=seq)
            self.sequence = max(self.sequence, seq or 0)
        if self.version >= 5:
            row.update(lease_id=lease and uid(lease), controller_incarnation=incarnation)
        return self.add("execution_operations", **row)

    def retire(self, claim, state="dispatching", outcome=None, scope=None):
        return self.op("", claim, "retire", state, epoch=None, outcome=outcome, scope=scope, ident=retirement(uid(claim)))

    def inventory(self, items, witness=0, rejected=(), orphans=(), store=STORE, ident=None, **more):
        body = {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorInstanceId": EXEC, "executorStoreId": store,
                "highestAcceptedEpoch": EPOCH, "highestAdmittedOperationSeq": witness, "provenRejectedOperationSeqs": list(rejected),
                "provenRetiredOrphanOperationSeqs": list(orphans), "items": items, **more}
        return self.add("executor_inventory", id=ident, executor_instance_id=EXEC, root_id=ROOT, root_epoch=EPOCH, authority_instance_id=AUTHORITY,
                        highest_accepted_epoch=EPOCH, executor_store_id=store, highest_admitted_operation_seq=witness, evidence=json.dumps(body), created_at=20)

    def contradiction(self, body, ident=1, everything=0, reason="Executor inventory contradicts a retired launch", scopes=(), constraints=(), executor="exec"):
        self.add("executor_contradictions", id=ident, executor_instance_id=uid(executor), root_epoch=EPOCH, reason=reason,
                 evidence=body if isinstance(body, str) else json.dumps(body), created_at=21, **{"global": everything})
        for scope, name in scopes:
            self.add("executor_contradiction_scopes", contradiction_id=ident, scope_key=scope, execution_generation_id=uid(name))
        for scope, name in constraints:
            self.add("executor_rejected_constraints", contradiction_id=ident, scope_key=scope, execution_generation_id=uid(name))
        return self

    def __call__(self, path):
        path.write_bytes(journal(self.version))
        db = sqlite3.connect(path, isolation_level=None)
        db.execute("PRAGMA synchronous=OFF")
        if self.wal:
            db.execute("PRAGMA journal_mode=WAL")
        for table, row in self.rows:
            if table is None:
                db.executescript(row)
            else:
                names = ",".join(f'"{k}"' for k in row)
                db.execute(f"INSERT INTO {table}({names}) VALUES({','.join('?' * len(row))})", list(row.values()))
        if self.version >= 2 and self.sequence:
            db.execute("UPDATE execution_sequence SET highest_assigned=max(highest_assigned,?)", [self.sequence])
        if self.version >= 7:
            db.execute("UPDATE inventory_v6_revision SET revision=0")
        db.close()


def item(name, seq, state="running", pid=None, ticks=None, jobname="", scope=None, lease=None, proof=None, **more):
    row = {"executionGenerationId": uid(name), "operationId": uid(name), "operationSeq": seq, "scopeKey": scope or f"scope-{name}",
           "leaseId": uid(lease or f"lease-{name}"), "state": state, "pid": pid, "creationTicks": ticks,
           "jobName": job(name, pid) if jobname == "" else jobname, "remainingLeaseMs": 1000, "proof": proof or (PROOF if state == "retired" else None)}
    return {**row, **more}


def reject_all(action, good, bad):
    """The request with each member replaced or, for `...`, removed."""
    out = []
    for key, values in bad.items():
        for value in values:
            request = dict(good)
            if value is ...:
                request.pop(key, None)
            else:
                request[key] = value
            out.append(act(action, **request))
    return out


# --- Opening and files

@case
def open_new():
    return None, [OPEN, OPEN, ("execution_custody_read", {"authority": {"$": [0]}, "query": "projection"}),
                  ("execution_custody_read", {"authority": {"$": [1]}, "query": "projection"}),
                  ("execution_custody_open", {"ownerGeneration": OWNER.upper(), "writerGeneration": WRITER}),
                  ("execution_custody_commit", {"authority": {"$": [4]}, "action": "reserveEpoch", "highestAcceptedEpoch": 9}), OPEN]


@case
def open_parameters():
    good = OPEN[1]
    at = lambda path: ("execution_custody_open", {**good, "path": path})
    return None, [
        at(None), at(5), ("execution_custody_open", None), ("execution_custody_open", []), at(""), at(NAME), at("/" + NAME), at("/nowhere/" + NAME),
        at({"$path": "{dir}/other.sqlite"}), at({"$path": "{dir}/" + NAME + "x"}), at({"$path": "{dir}/"}), at({"$path": "{dir}/state.sqlite/" + NAME}),
        at({"$path": "{dir}\u0000/" + NAME}), at({"$path": "{dir}/../" + NAME}),
        ("execution_custody_open", {}), ("execution_custody_open", {"ownerGeneration": OWNER}), ("execution_custody_open", {"ownerGeneration": 1, "writerGeneration": 2}),
        ("execution_custody_open", {"ownerGeneration": "é" * 18, "writerGeneration": WRITER}), ("execution_custody_open", {"ownerGeneration": OWNER[:-1], "writerGeneration": WRITER}),
        ("execution_custody_open", {"ownerGeneration": OWNER.replace("-", "0"), "writerGeneration": WRITER}),
        ("execution_custody_open", {"ownerGeneration": OWNER, "writerGeneration": OWNER[:-1] + "g"}), ("execution_custody_open", {"ownerGeneration": OWNER, "writerGeneration": "{" + OWNER[:34] + "}"}),
        ("execution_custody_read", {"query": "projection"}), ("execution_custody_commit", {"action": "provision"}), OPEN,
    ]


@case
def open_path_forms():
    forms = ["{dir}//" + NAME, "{dir}/./" + NAME, "{dir}/" + NAME + "/", "{dir}/" + NAME + "/.", "{dir}/" + NAME + "/..", "{dir}/sub/../" + NAME, "{dir}/link/" + NAME, "{dir}/nolink/" + NAME]

    def links(folder):
        (folder / "sub").mkdir()
        os.symlink(folder, folder / "link")
        os.symlink(folder / "missing", folder / "nolink")
    return None, [("!do", links)] + [("execution_custody_open", {**OPEN[1], "path": {"$path": p}}) for p in forms]


def blocked_file(make):
    return [("!do", lambda folder: make(folder / NAME, folder)), OPEN, ask("projection"), act("admitLaunch")]


@case
def open_refuses_dangling_link():
    return None, blocked_file(lambda path, folder: os.symlink(folder / "elsewhere", path))


@case
def open_refuses_link_to_journal():
    def make(path, folder):
        Journal()(folder / "real.sqlite")
        os.symlink(folder / "real.sqlite", path)
    return None, blocked_file(make)


@case
def open_refuses_folder():
    return None, blocked_file(lambda path, folder: path.mkdir())


@case
def open_refuses_pipe():
    return None, blocked_file(lambda path, folder: os.mkfifo(path))


@case
def open_accepts_empty_file():
    return None, blocked_file(lambda path, folder: path.write_bytes(b""))


@case
def open_refuses_damaged_file():
    return None, blocked_file(lambda path, folder: path.write_bytes(b"not a database at all" * 200))


@case
def open_unwritable_folder():
    return None, [("!do", lambda folder: os.chmod(folder, 0o500)), OPEN, ("!do", lambda folder: os.chmod(folder, 0o700)), OPEN]


@case
def open_unreadable_file():
    return Journal(), [("!do", lambda folder: os.chmod(folder / NAME, 0)), OPEN, ask("projection"), act("reserveEpoch", highestAcceptedEpoch=1),
                       ("!do", lambda folder: os.chmod(folder / NAME, 0o644)), OPEN]


@case
def open_read_only_file():
    return Journal(), [("!do", lambda folder: os.chmod(folder / NAME, 0o400)), OPEN, ask("projection"), act("reserveEpoch", highestAcceptedEpoch=1)]


def versioned(version):
    def run():
        j = Journal(version, wal=version % 2 == 0) if version else Journal(0, authority=False, wal=False)
        if version:
            if version >= 2:
                j.executor(witness=4)
            ex = "exec" if version >= 2 else None
            for i, (state, op, desired) in enumerate([("prepared", "prepared", "run"), ("dispatching", "dispatching", "run"), ("running", "completed", "run"),
                                                      ("exit_observed", "completed", "run"), ("retiring", "completed", "retire"), ("retired", "completed", "retire"),
                                                      ("retired", "rejected", "retire"), ("reconciling", "ambiguous", "run"), ("unresolved", "ambiguous", "run")]):
                j.claim(f"g{i}", state=state, op=op, desired=desired, executor=ex if i % 2 else None, seq=i + 1 if i not in (0, 6) else None, pid=100 + i, ticks="55")
            j.retire("g5", "completed").retire("g4", "prepared").op("r7", "g7", state="prepared").op("r8", "g8", state="dispatching", seq=20)
        return j, [OPEN, ("execution_custody_read", {"authority": {"$": [0]}, "query": "projection"}), OPEN,
                   ("!sql", "CREATE TRIGGER unauthorized AFTER UPDATE ON execution_authority BEGIN SELECT 1; END;"), OPEN]
    run.__name__ = f"open_version_{version}"
    return run


for _v in range(8):
    case(versioned(_v))


def spoiled(name, change, version=7, **more):
    def run():
        j = Journal(version, **more)
        if version >= 2:
            j.executor(witness=1).claim("g1", seq=1, pid=5, ticks="6", jobname=job("g1", 5))
        else:
            j.claim("g1", executor=None)
        return j.sql(change), [OPEN, ask("projection"), act("admitLaunch")]
    run.__name__ = f"open_refuses_{name}"
    case(run)


NO_DELETE = "CREATE TRIGGER execution_epochs_no_delete BEFORE DELETE ON execution_epochs\n          BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;"
for _name, _sql, _version in [
    ("future_version", "PRAGMA user_version=8", 7), ("negative_version", "PRAGMA user_version=-1", 7), ("other_version", "PRAGMA user_version=5", 7),
    ("unversioned", "PRAGMA user_version=0", 7), ("extra_table", "CREATE TABLE extra(a)", 7), ("missing_index", "DROP INDEX inventory_v6_rows_job", 7),
    ("missing_trigger", "DROP TRIGGER execution_epochs_no_update", 1), ("extra_column", "ALTER TABLE execution_claims ADD COLUMN x TEXT", 6),
    ("foreign_keys", "PRAGMA foreign_keys=OFF; INSERT INTO inventory_v6_rejected VALUES('none',1)", 7),
    ("authority_epoch", "INSERT INTO execution_epochs VALUES(9,(SELECT root_id FROM execution_authority),'a','b','c',1)", 7),
    ("authority_owner", "UPDATE execution_authority SET owner_generation='x'", 7),
    ("no_authority", "PRAGMA foreign_keys=OFF; DROP TRIGGER execution_epochs_no_delete; DELETE FROM execution_operations; DELETE FROM execution_claims; DELETE FROM executor_instances; DELETE FROM execution_epochs; DELETE FROM execution_authority; " + NO_DELETE, 7),
    ("scope_mismatch", "UPDATE execution_operations SET scope_key='other'", 7), ("digest_mismatch", f"UPDATE execution_operations SET request_digest='{D2}'", 1),
    ("epoch_mismatch", "UPDATE execution_operations SET root_epoch=1", 7), ("sequence_behind", "UPDATE execution_sequence SET highest_assigned=0; UPDATE execution_operations SET operation_seq=5", 2),
    ("no_sequence", "DELETE FROM execution_sequence", 7), ("inventory_text", f"INSERT INTO executor_inventory VALUES(1,'{EXEC}','{ROOT}',1,'a',0,'s',0,'broken',1)", 7),
    ("inventory_items", f"INSERT INTO executor_inventory VALUES(1,'{EXEC}','{ROOT}',1,'a',0,'s',0,'{{}}',1)", 7),
    ("inventory_number", f"INSERT INTO executor_inventory VALUES(1,'{EXEC}','{ROOT}',1,'a',0,'s',0,'{{\"items\":5}}',1)", 7),
    ("contradiction_text", f"INSERT INTO executor_contradictions VALUES(1,'{EXEC}',3,0,'r','{{x',1)", 3), ("contradiction_array", f"INSERT INTO executor_contradictions VALUES(1,'{EXEC}',3,0,'r','[]',1)", 7),
]:
    spoiled(_name, _sql, _version)
spoiled("null_value", "UPDATE execution_epochs SET created_at=NULL WHERE root_epoch=9; CREATE TABLE t(a); INSERT INTO t VALUES(NULL); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE TABLE t(a NOT NULL)' WHERE name='t'; PRAGMA writable_schema=OFF;", 7)
spoiled("exhausted_epoch", "UPDATE execution_sequence SET highest_assigned=9", 7, epoch=MAX)


@case
def open_accepts_other_spacing():
    j = Journal(6)
    j.sql("PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql=replace(replace(sql,', ',' ,\n'),'(',' ( ') WHERE name='wsl_recovery_distros'; PRAGMA writable_schema=OFF;")
    return j, [OPEN]


def evidence_case(name, body, version=7, **more):
    def run():
        j = Journal(version).executor(witness=9).claim("g1", seq=1, pid=5, ticks="6", jobname=job("g1", 5)).claim("g2", seq=2, pid=7, ticks="0", jobname=None)
        return j.contradiction(body, **more), [OPEN]
    run.__name__ = f"evidence_{name}"
    case(run)


def rejected_body(items, **more):
    return {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorStoreId": STORE, "highestAcceptedEpoch": EPOCH,
            "highestAdmittedOperationSeq": 9, "items": items, "reasons": ["Executor inventory contradicts a retired launch"], **more}


ROLLED, LOST, OTHER = "Executor high-water rolled back", "Executor store witness is missing or rolled back", "Executor instance identity conflict"
for _name, _body, _more in [
    ("valid", rejected_body([item("g1", 1)]), dict(constraints=[("scope-g1", "g1")])),
    ("claim_process", rejected_body([item("x", 3, pid=5, ticks="6")]), dict(constraints=[("scope-g1", "x")])),
    ("claim_other_ticks", rejected_body([item("x", 3, pid=5, ticks="8")]), dict(constraints=[("scope-g1", "x")])),
    ("claim_bad_ticks", rejected_body([item("x", 3, pid=7, ticks="8")]), dict(constraints=[("scope-g2", "x")])),
    ("unrelated", rejected_body([item("x", 3)]), dict(constraints=[("scope-g1", "x")])),
    ("not_admitted", rejected_body([item("g1", 1, "not-admitted")]), dict(constraints=[("scope-g1", "g1")])),
    ("global_constraint", rejected_body([item("g1", 1)]), dict(everything=1, constraints=[("scope-g1", "g1")])),
    ("empty_scope", rejected_body([item("g1", 1)]), dict(constraints=[("", "g1")])), ("long_scope", rejected_body([item("g1", 1)]), dict(constraints=[("😀" * 101, "g1")])),
    ("notice", {"phase": "service-ready"}, dict(reason=ROLLED, everything=1)), ("notice_phase", {"phase": "x"}, dict(reason=ROLLED, everything=1)),
    ("notice_store", {}, dict(reason=LOST, everything=1)), ("notice_other", {}, dict(reason=OTHER, everything=1)),
    ("notice_inventory", {}, dict(reason="Executor inventory contradicts something", everything=1)), ("notice_identity", {}, dict(reason="Executor inventory identity differs", everything=1)),
    ("notice_constraint", {}, dict(reason=OTHER, constraints=[("s", "g1")])),
    ("items_null", rejected_body(None), {}), ("items_many", rejected_body([item("g1", 1)] * 4097), {}), ("no_witness", rejected_body([], highestAdmittedOperationSeq=None), {}),
    ("real_witness", rejected_body([], highestAdmittedOperationSeq=1.0), {}), ("negative_witness", rejected_body([], highestAdmittedOperationSeq=-1), {}), ("big_witness", rejected_body([], highestAdmittedOperationSeq=MAX + 1), {}),
    ("root", rejected_body([], rootId=uid("x")), {}), ("epoch", rejected_body([], rootEpoch=2), {}), ("authority", rejected_body([], authorityInstanceId=uid("x")), {}), ("store", rejected_body([], executorStoreId=uid("x")), {}),
    ("accepted", rejected_body([], highestAcceptedEpoch=4), {}), ("accepted_null", rejected_body([], highestAcceptedEpoch=None), {}), ("accepted_negative", rejected_body([], highestAcceptedEpoch=-1), {}),
    ("bad_item", rejected_body([item("g1", 10)]), {}), ("upper_item", rejected_body([{**item("g1", 1), "leaseId": uid("l").upper()}]), {}),
]:
    evidence_case(_name, _body, **_more)
for _v in (3, 4, 5):
    evidence_case(f"orphaned_{_v}", rejected_body([item("g1", 1, "orphaned", 5, "6")]), version=_v)


@case
def open_quarantines_conflicts():
    j = Journal().executor(witness=20)
    j.claim("ok", seq=1, pid=5, ticks="6", jobname=job("ok", 5)).claim("adv", seq=2, lease=uid("new")).op("ra", "adv", state="completed", seq=9, lease="new")
    j.sql(f"UPDATE execution_operations SET lease_id='{uid('old')}' WHERE operation_id='{uid('adv')}'")
    j.claim("nolease", seq=3, lease=None).claim("scope", seq=4).claim("pid", seq=5, pid=50, ticks="60").claim("ticks", seq=6, pid=51, ticks="61")
    j.claim("job", seq=7, jobname=job("job", 9)).claim("badjob", seq=8).claim("seq", seq=None, op="prepared", state="prepared").claim("win", seq=10)
    j.inventory([
        item("ok", 1, pid=5, ticks="6"), item("adv", 2, lease="old"), item("nolease", 3), item("scope", 4, scope="elsewhere"), item("pid", 5, pid=52, ticks="60"),
        item("ticks", 6, pid=51, ticks="62"), item("job", 7, pid=8), item("badjob", 8, jobname="pgid:0123"), item("other", 30, pid=50, ticks="60", scope="stolen"),
        item("other2", 31, lease="lease-ok"), item("other3", 10, scope="by-seq"), item("win", 10, jobname=f"Local\\poracode-execd-{ROOT}-{uid('win')}"),
        {"executionGenerationId": 5, "pid": 51}, {"pid": 5, "creationTicks": "7"}, {"jobName": job("job", 9)}, 5, None,
    ])
    return j, [OPEN, ("execution_custody_read", {"authority": {"$": [0]}, "query": "projection"})]


@case
def open_ignores_older_inventory():
    return Journal().executor(witness=20).claim("g", seq=1).inventory([item("g", 1, scope="x")]).inventory([]), [OPEN]


@case
def job_names():
    g = uid("g")
    names = ["pgid:12", "pgid:", "pgid:0", "pgid:012", "pgid:1x", f"pgid:0:{g}", f"pgid:12:{g}", f"pgid:12:{g.upper()}", f"pgid::{g}", "pgid:12:", "Local\\x", "other", f"Local\\poracode-execd-{ROOT}-{g}", "", "pgid:\u0661"]
    requests = []
    for pid in (None, 12, 13):
        for name in names:
            body = json.dumps({"items": [item("g", 1, pid=pid, jobname=name)]})
            requests += [("!sql", f"DELETE FROM executor_quarantined_scopes; DELETE FROM executor_inventory; INSERT INTO executor_inventory SELECT 1,'{EXEC}',root_id,root_epoch,'a',0,'s',0,'{body}',1 FROM execution_authority"),
                         OPEN, ("execution_custody_read", {"authority": {"$": [len(requests) + 1]}, "query": "projection"})]
    return Journal().executor(witness=20).claim("g", seq=1), requests


@case
def open_version_3_constraints():
    """The migration to version 4 decides row by row which old rejections still block."""
    r = random.Random(3)
    j = Journal(3).executor(witness=9)
    j.claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5)).claim("b", seq=2, state="retired", desired="retire", outcome="executor-inventory-retired-v1", jobname=job("b"))
    j.claim("c", seq=3, state="retired", desired="retire", op="completed").retire("c", "completed", "executor-retirement-proof-v1")
    j.inventory([item("a", 1, pid=5, ticks="6"), item("o", 5, "retired"), item("p", 6, "running")], 6, orphans=[5]).inventory([item("q", 7, "retired", jobname=None)], 7, orphans=[7, 1.0, "x"])
    rows = [("a", item("a", 1)), ("b", item("b", 2, "retired", jobname=job("b"))), ("c", item("c", 3, "retired", jobname=None)), ("o", item("o", 5, "retired")), ("n", item("n", 8)), ("n", item("n", 8, "not-admitted")), ("m", item("m", 9, pid=5)),
            ("m", item("m", 9, pid=5, ticks="9")), ("p", item("p", 6, scope="moved")), ("q", item("q", 7, "retired")), ("q", item("q", 7, "retired", jobname=None)), ("z", item("z", 4, jobname=job("a", 5))), ("z", item("z", 4, lease="lease-a"))]
    for i in range(30):
        chosen = r.sample(rows, r.randint(0, 4))
        reasons = r.choice([["Executor inventory contradicts previously witnessed rows"], ["Executor inventory contradicts a retired launch"], [], None, "x"])
        body = rejected_body([x for _, x in chosen], reasons=reasons, **({"highestAcceptedEpoch": 1} if r.random() < .3 else {}))
        j.contradiction(body, ident=i + 1, scopes=sorted({(x["scopeKey"], k) for k, x in chosen}))
    return j, [OPEN, ("execution_custody_read", {"authority": {"$": [0]}, "query": "projection"})]


# --- Reads

def busy():
    """One claim in every condition that reads tell apart."""
    j = Journal().executor(witness=5).executor("exec2", keyed=False, witness=4, at=4)
    wsl = dict(kind="wslexec-v2", executor=None)
    end = dict(state="retired", desired="retire")
    j.claim("run", seq=1, pid=5, ticks="6", jobname=job("run", 5)).claim("prep", state="prepared").claim("wsl", distro="Ubuntu", wsl_pid=9, wsl_process_start="1", wsl_daemon_instance_id="d", **wsl)
    j.claim("legacy", op="rejected", outcome="legacy-unverified-predispatch-v2", executor=None, **end).claim("early", op="rejected", executor=None, **end)
    j.claim("na", seq=2, op="rejected", outcome="executor-not-admitted-v1", **end).retire("na", "completed")
    j.claim("natt", seq=3, op="rejected", outcome="supervisor-not-attempted-v1", **end).retire("natt", "completed")
    j.claim("nattx", seq=4, op="rejected", outcome="supervisor-not-attempted-v1", **end).retire("nattx", "dispatching")
    j.claim("ina", seq=5, op="rejected", outcome="executor-inventory-not-admitted-v1", **end).claim("inv", seq=6, outcome="executor-inventory-retired-v1", **end)
    j.claim("invx", seq=7, outcome="executor-inventory-retired-v1", lease=None, **end)
    j.claim("proof", seq=8, op="ambiguous", **end).retire("proof", "completed", "executor-retirement-proof-v1")
    j.claim("proofx", seq=9, op="ambiguous", **end).retire("proofx", "completed", "retirement-proof-v1")
    j.claim("plain", op="ambiguous", executor=None, **end).retire("plain", "completed", "retirement-proof-v1")
    j.claim("plainx", op="ambiguous", executor=None, **end).retire("plainx", "completed", "executor-retirement-proof-v1")
    j.claim("wslr", outcome="wslexec-inventory-retired-v1", distro="U", **wsl, **end).claim("wslx", distro="U", **wsl, **end).claim("keep", state="retired", desired="run", op="rejected", executor=None)
    j.claim("amb", seq=10, state="reconciling").op("amb1", "amb", state="ambiguous", seq=11, lease="l1", incarnation=1).op("amb2", "amb", state="ambiguous", seq=12, lease="l2", incarnation=2)
    j.claim("stuck", state="unresolved", distro="Debian", **wsl).claim("disp", state="dispatching", executor=None)
    j.contradiction({}, reason=OTHER, scopes=[("scope-bad", "run")])
    return j.add("wsl_recovery_distros", root_id=ROOT, distro="Ubuntu", updated_at=1).add("wsl_recovery_distros", root_id=ROOT, distro="Arch", updated_at=1)


NAMES = ["run", "prep", "wsl", "legacy", "early", "na", "natt", "nattx", "ina", "inv", "invx", "proof", "proofx", "plain", "plainx", "wslr", "wslx", "keep", "amb", "stuck", "disp", "missing"]


@case
def reads():
    out = [ask("projection"), ask("executorWitness"), ask("wslRecovery"), ask("recoveryExecutorBinding"), ask("nothing"), ask(None), ask(5), ("execution_custody_read", {"authority": AUTH})]
    for name in NAMES:
        out += [ask("launchEvidence", operationId=uid(name)), ask("claim", executionGenerationId=uid(name)), ask("operation", operationId=uid(name).upper()),
                ask("recoveryClaim", executionGenerationId=uid(name)), ask("scopeClaim", scopeKey=f"scope-{name}"), ask("launchEvidence", operationId=retirement(uid(name)))]
    out += [ask("launchEvidence", operationId=uid("amb1")), ask("operation", operationId=uid("amb2"))]
    for query in ("launchEvidence", "claim", "operation", "recoveryClaim", "scopeClaim"):
        out += [ask(query), ask(query, operationId=None, executionGenerationId=5, scopeKey=None), ask(query, operationId="x", executionGenerationId="x", scopeKey="x")]
    for scopes in ([], ["scope-run"], ["scope-early", "scope-disp", "scope-none"], [1], None, "x", ["é\"\n"]):
        out.append(ask("recoveryBlockedScopes", recoveryScopes=scopes))
    return busy(), out + [ask("recoveryBlockedScopes")]


@case
def reads_of_empty_journal():
    return Journal(), [ask(q, operationId=uid("a"), executionGenerationId=uid("a"), scopeKey="a", recoveryScopes=[]) for q in
                       ("projection", "executorWitness", "launchEvidence", "claim", "scopeClaim", "operation", "recoveryBlockedScopes", "wslRecovery", "recoveryExecutorBinding", "recoveryClaim")]


@case
def reads_with_global_contradiction():
    return busy().contradiction({}, ident=2, reason=OTHER, everything=1), [
        ask("projection"), ask("launchEvidence", operationId=uid("run")), ask("launchEvidence", operationId=uid("early")), act("admitLaunch", operationId=uid("n"), scopeKey="n", requestDigest=D1)]


@case
def authority_checks():
    out = []
    for call in (lambda a: ("execution_custody_read", {"authority": a, "query": "projection"}), lambda a: ("execution_custody_commit", {"authority": a, "action": "admitLaunch", "operationId": uid("n"), "scopeKey": "n", "requestDigest": D1})):
        out += [call(None), call([]), call({}), call(5)]
        for key in AUTH:
            out += [call({k: v for k, v in AUTH.items() if k != key}), call({**AUTH, key: None}), call({**AUTH, key: uid("other") if key != "rootEpoch" else EPOCH - 1}), call({**AUTH, key: 1.5})]
        out += [call({**AUTH, "rootEpoch": float(EPOCH)}), call({**AUTH, "rootEpoch": 2 ** 63}), call({**AUTH, "rootId": ROOT.upper()})]
    return Journal(), out + [("execution_custody_read", {"query": "projection"}), ("execution_custody_commit", {})]


@case
def projection_refuses_damage():
    out = []
    for sql in ("UPDATE execution_operations SET scope_key=' ';UPDATE execution_claims SET scope_key=' '", "UPDATE execution_operations SET scope_key='x'", "UPDATE execution_operations SET scope_key='x';UPDATE execution_claims SET scope_key='x'",
                "INSERT INTO inventory_v6_receipts(snapshot_id,binding,root_id,store_id,claim_revision,phase) VALUES('s','{}','r','s',0,'active'); INSERT INTO inventory_v6_quarantine VALUES('\u00a0','g','s')", "DELETE FROM inventory_v6_quarantine",
                "PRAGMA foreign_keys=OFF; UPDATE execution_operations SET execution_generation_id='none'", "UPDATE execution_operations SET execution_generation_id=(SELECT execution_generation_id FROM execution_claims)",
                "UPDATE execution_operations SET operation_id='bad'", f"UPDATE execution_operations SET operation_id='{uid('g').upper()}'",
                "PRAGMA foreign_keys=OFF; UPDATE execution_operations SET execution_generation_id='bad'; UPDATE execution_claims SET execution_generation_id='bad'"):
        out += [("!sql", sql), ask("projection"), act("fenceWslDistro", distro="none")]
    return Journal().executor().claim("g", seq=1), out


# --- Executors

INSTANCE = {"rootId": ROOT, "executorInstanceId": uid("new"), "executorStoreId": STORE, "bootId": BOOT, "highestAcceptedEpoch": EPOCH, "highestAdmittedOperationSeq": 7, "pid": 88, "creationTicks": "123"}


@case
def executor_registration():
    known = {**INSTANCE, "executorInstanceId": EXEC, "pid": 77, "creationTicks": "900"}
    tries = [INSTANCE, INSTANCE, {**INSTANCE, "highestAdmittedOperationSeq": 6}, known, {**known, "creationTicks": None}, {**known, "pid": 78}, {**known, "bootId": uid("b")}, {**known, "executorStoreId": uid("s2")},
             {**known, "highestAcceptedEpoch": 2}, {**INSTANCE, "currentExecutorInstanceId": EXEC}, {**INSTANCE, "currentExecutorInstanceId": uid("new").upper()}, {**INSTANCE, "currentExecutorInstanceId": 5}]
    out = [act("recordExecutorInstance", **x) for x in tries] + reject_all("recordExecutorInstance", INSTANCE, {
        "rootId": [..., 5, "x", uid("other")], "executorInstanceId": [..., "x"], "executorStoreId": [..., None], "bootId": [..., "x"], "highestAcceptedEpoch": [..., -1, 1.0, MAX + 1],
        "highestAdmittedOperationSeq": [..., "1"], "pid": [..., 0, PIDMAX + 1, PIDMAX, "1"], "creationTicks": [..., "", "0", "01", "1" * 20, "1" * 21, "1x", 5], "currentExecutorInstanceId": ["x", None]})
    return Journal().executor(witness=7), out


@case
def executor_registration_first():
    return Journal(), [act("recordExecutorInstance", **{**INSTANCE, "currentExecutorInstanceId": EXEC}), act("provision", executorInstanceId=uid("new"), pipeEndpoint="/tmp/a.sock", controlKey=KEY),
                       act("recordExecutorInstance", **INSTANCE), ask("recoveryExecutorBinding"), act("recordExecutorInstance", **INSTANCE)]


@case
def executor_adoption_by_new_authority():
    old = dict(authority=uid("a1"), epoch=1)
    base = {**INSTANCE, "pid": 77}
    return Journal().executor(**old).executor("bare", keyed=False, **old).executor("noticks", ticks=None, **old), [
        act("recordExecutorInstance", **{**base, "executorInstanceId": uid(n), "creationTicks": t}) for n in ("exec", "bare", "noticks") for t in ("901", "900", None)]


CONFIRM = {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorInstanceId": EXEC, "currentExecutorInstanceId": EXEC, "currentExecutorInventoryRequired": False, "controllerIncarnation": 2}


@case
def executor_epochs():
    good = act("confirmExecutorEpochOpened", **CONFIRM)
    out = [good] + reject_all("confirmExecutorEpochOpened", CONFIRM, {
        "rootId": [..., uid("x")], "rootEpoch": [..., 1, -1], "authorityInstanceId": [..., uid("x")], "executorInstanceId": [..., uid("x"), "x"], "currentExecutorInstanceId": [..., uid("x"), "x", EXEC.upper()],
        "currentExecutorInventoryRequired": [..., True, 1], "controllerIncarnation": [..., None, 0, 1, 3, "2"]})
    for sql in ("UPDATE execution_operations SET operation_seq=9", "UPDATE execution_operations SET state='rejected'", "UPDATE executor_instances SET highest_accepted_epoch=4", "UPDATE executor_instances SET control_key=NULL"):
        out += [("!sql", sql), good]
    other = {**CONFIRM, "executorInstanceId": uid("p"), "currentExecutorInstanceId": uid("p"), "controllerIncarnation": 1}
    return Journal().executor(witness=8).claim("g", seq=1), out + [act("confirmExecutorEpochOpened", **other), act("provision", executorInstanceId=uid("p"), pipeEndpoint="/tmp/a.sock", controlKey=KEY), act("confirmExecutorEpochOpened", **other)]


@case
def executor_barrier():
    good = {"executorInstanceId": EXEC, "currentExecutorInstanceId": EXEC, "evidence": {"é": "x", "key": KEY, "n": 1e21, "f": 1.0}}
    return Journal().executor(), [act("recordExecutorBarrierIdentityContradiction", **good), ask("projection")] + reject_all("recordExecutorBarrierIdentityContradiction", good, {
        "executorInstanceId": [..., "x", uid("x")], "currentExecutorInstanceId": [..., None, uid("x"), "x"], "evidence": [..., None, [], "x", {}]})


PROVISION = {"executorInstanceId": uid("new"), "pipeEndpoint": f"\\\\.\\pipe\\poracode-execd-{ROOT}-{uid('new')}", "controlKey": KEY}


@case
def provisioning():
    known = {"executorInstanceId": EXEC, "pipeEndpoint": "/tmp/x.sock", "controlKey": KEY}
    out = [act("provision", **x) for x in (PROVISION, PROVISION, known, {**known, "pipeEndpoint": "/tmp/y.sock"}, {**known, "controlKey": D1}, {**known, "executorInstanceId": uid("bare")}, {**known, "executorInstanceId": uid("half")}, {**PROVISION, "controlKey": D1})]
    out += reject_all("provision", PROVISION, {"executorInstanceId": [..., "x"], "pipeEndpoint": [..., "", "/tmp/a", "tmp/a.sock", "/" + "a" * 94 + ".sock", "/" + "a" * 95 + ".sock", "/a\u0000.sock"], "controlKey": [..., "", D1.upper(), "a" * 63, "g" * 64]})
    out += [("!sql", f"UPDATE executor_provisions SET highest_minted_controller_incarnation={MAX - 1}"), act("provision", **PROVISION), act("provision", **PROVISION),
            ("!sql", f"UPDATE executor_instances SET highest_minted_controller_incarnation={MAX}"), act("provision", **known)]
    return Journal().executor().executor("bare", keyed=False).executor("half").sql(f"UPDATE executor_instances SET pipe_endpoint=NULL WHERE executor_instance_id='{uid('half')}'"), out


@case
def epoch_reservation():
    later = lambda epoch, action, **more: ("execution_custody_commit", {"authority": {**AUTH, "rootEpoch": epoch}, "action": action, **more})
    return Journal(), reject_all("reserveEpoch", {}, {"highestAcceptedEpoch": [..., None, -1, "1", MAX, MAX + 1]}) + [
        act("nothing"), act(None), act("reserveEpoch", highestAcceptedEpoch=1), act("reserveEpoch", highestAcceptedEpoch=1), later(4, "reserveEpoch", highestAcceptedEpoch=8), later(9, "nothing"), later(9, 5)]


# --- Launches

LAUNCH = {"operationId": uid("n"), "scopeKey": "new", "requestDigest": D1, "executorInstanceId": EXEC, "openedIncarnation": 2}


@case
def launches():
    def go(name, scope, digest=D1, **more):
        return act("admitLaunch", operationId=uid(name), scopeKey=scope, requestDigest=digest, **more)
    wsl = dict(executorKind="wslexec-v2", wslDistro="Ubuntu")
    out = [act("admitLaunch", **LAUNCH), act("admitLaunch", **LAUNCH), act("admitLaunch", **{**LAUNCH, "operationId": uid("n2")}), go("n3", "free", D2.upper()), go("n4", "wsl", D2, **wsl), go("n5", "wsl2", D2, **wsl, executorInstanceId=EXEC),
           go("p", "scope-p"), go("p2", "scope-p2", D2), go("p3", "scope-p3"), go("run", "scope-run"), go("n6", "scope-bad"), go("n7", "new"), ask("projection")]
    fresh = {**LAUNCH, "operationId": uid("f"), "scopeKey": "fresh"}
    out += reject_all("admitLaunch", fresh, {
        "operationId": [..., None, "x"], "scopeKey": [..., "", "é" * 201, "😀" * 101, 5], "requestDigest": [..., "a" * 63, "g" * 64], "executorInstanceId": [None, "x", uid("x")], "openedIncarnation": [..., 1, 3, "2"],
        "executorKind": ["wslexec-v2", None, "windows-execd"], "wslDistro": ["U", None]})
    out += [go("f", "fresh", executorKind=kind, wslDistro=distro) for kind, distro in (("wslexec-v2", ""), ("wslexec-v2", "x" * 257), ("wslexec-v2", "a\u0000"), ("wslexec-v2", 5), ("other", "U"), (None, None))]
    out += [act("admitLaunch", **{**fresh, "scopeKey": "😀" * 100}), ("!sql", "UPDATE executor_instances SET highest_admitted_operation_seq=0"), act("admitLaunch", **{**fresh, "operationId": uid("g"), "scopeKey": "g"}),
            ("!sql", f"UPDATE executor_instances SET highest_admitted_operation_seq=99;UPDATE execution_sequence SET highest_assigned={MAX - 1}"), go("h", "h"), go("i", "i")]
    j = Journal().executor(witness=1).claim("run", seq=1).claim("p", state="prepared", executor=None).claim("p2", state="prepared", executor=None).claim("p3", state="prepared", executor=None, lease=None)
    return j.contradiction({}, reason=OTHER, scopes=[("scope-bad", "run")]), out


@case
def launch_progress():
    j, out, n = Journal().executor(witness=1), [], 0
    for state in ("prepared", "dispatching", "running", "exit_observed", "retiring", "retired", "reconciling", "unresolved"):
        for op in ("prepared", "dispatching", "acknowledged", "completed"):
            for desired in ("run", "retire"):
                for action in ("completeLaunch", "markLaunchAmbiguous", "observeScopeExit", "markOwnerLost"):
                    name, n = f"c{n}", n + 1
                    j.claim(name, state=state, op=op, desired=desired, executor=None)
                    if action == "markOwnerLost":
                        j.retire(name, "dispatching" if n % 3 else "prepared").op(f"ra{n}", name, state=["prepared", "dispatching", "acknowledged", "ambiguous", "completed"][n // 4 % 5], epoch=None)
                    out.append(act(action, operationId=uid(name), scopeKey=f"scope-{name}"))
    out += [act("observeScopeExit", operationId=uid("c0"), scopeKey="other"), act("observeScopeExit", operationId=uid("c0")), act("completeLaunch"), act("completeLaunch", operationId=uid("none")), act("completeLaunch", operationId=retirement(uid("c3")))]
    return j, out


IDENTITY = {"operationId": uid("g"), "executorInstanceId": EXEC, "currentExecutorInstanceId": EXEC, "leaseId": uid("lease-g"), "pid": 12, "creationTicks": "34", "jobName": job("g", 12)}


@case
def launch_identity():
    out = [act("recordExecutionIdentity", **x) for x in (IDENTITY, IDENTITY, {**IDENTITY, "creationTicks": "35"}, {**IDENTITY, "pid": 13, "jobName": job("g", 13)})]
    out += reject_all("recordExecutionIdentity", IDENTITY, {"operationId": ["x", uid("none")], "executorInstanceId": [..., uid("exec2")], "currentExecutorInstanceId": [..., uid("exec2")], "leaseId": [..., uid("x")],
                                                            "pid": [..., 0, PIDMAX + 1], "creationTicks": [..., "0", "", 5], "jobName": [..., "x", job("g", 13)]})
    out += [act("recordExecutionIdentity", **{**IDENTITY, "operationId": uid(n), "leaseId": uid(f"lease-{n}"), "jobName": job(n, 12)}) for n in ("noseq", "prep", "done")]
    out += [("!sql", "UPDATE executor_instances SET authority_instance_id='x'"), act("recordExecutionIdentity", **IDENTITY)]
    return Journal().executor(witness=1).claim("g", state="dispatching", seq=5).claim("noseq", state="dispatching").claim("prep", state="prepared", seq=6).claim("done", state="retired", seq=7), out


# --- Retirement and outcomes

STATES = [(c, o, r) for c in ("dispatching", "running", "exit_observed", "reconciling", "retired", "unresolved") for o in ("prepared", "dispatching", "ambiguous", "completed", "rejected") for r in (None, "prepared", "dispatching", "ambiguous", "completed")]


@case
def retirements():
    j, out = Journal().executor(witness=1), []
    for i, (claim, op, retire) in enumerate(STATES + [("retiring", "completed", r) for r in ("prepared", "dispatching", "acknowledged", "ambiguous", "completed", "failed")]):
        name = f"r{i}"
        j.claim(name, state=claim, op=op, desired="retire" if claim == "retiring" else "run", executor=None)
        if retire:
            j.retire(name, retire)
        if i % 4 == 0:
            j.op(f"ra{i}", name, state=("prepared", "dispatching", "completed")[i % 3], epoch=None)
        ident = dict(operationId=uid(name))
        done = act("completeRetirement", **ident, proof=PROOF)
        out += [act("dispatchRetirement", **ident), act("markRetirementAmbiguous", **ident)] if i % 2 else []
        out += [done, done] + ([act("dispatchRetirement", **ident), act("markRetirementAmbiguous", **ident), done] if i % 3 == 0 else [])
    out += [act("completeRetirement", operationId=uid("r0"), proof=p) for p in (None, {}, {**PROOF, "kernelEmpty": False}, {**PROOF, "resourcesJoined": 1}, "x")]
    out += [act("completeRetirement", operationId=uid("r0")), act("dispatchRetirement"), act("dispatchRetirement", operationId=uid("none")), act("dispatchRetirement", operationId=retirement(uid("r1"))), act("completeRetirement", operationId=uid("none"), proof=PROOF),
            act("dispatchRetirement", operationId=uid("wrong")), act("markRetirementAmbiguous", operationId=uid("wrong")), act("completeRetirement", operationId=uid("wrong"), proof=PROOF),
            act("dispatchRetirement", operationId=uid("bad")), act("completeRetirement", operationId=uid("bad"), proof=PROOF)]
    j.claim("wrong", executor=None).op("", "wrong", "cancel", "dispatching", ident=retirement(uid("wrong")), epoch=None).claim("bad", state="retiring", desired="retire", executor=None).retire("bad")
    return j.contradiction({}, reason=OTHER, scopes=[("scope-bad", "r1")]), out


def outcome(name, **more):
    return {"operationId": uid(name), "currentExecutorInstanceId": EXEC, "currentExecutorOpenedEpoch": EPOCH, "currentExecutorOpenedIncarnation": 2, **more}


@case
def outcomes():
    j, out, n = Journal().executor(witness=1), [], 0
    outs = [None, "executor-not-admitted-v1", "supervisor-not-attempted-v1", "executor-inventory-not-admitted-v1", "executor-inventory-retired-v1"]
    for claim, op, retire in STATES + [("retiring", o, "dispatching") for o in ("dispatching", "completed", "ambiguous", "acknowledged") for _ in range(3)]:
        for known in outs if claim == "retired" else [None]:
            name, n = f"o{n}", n + 1
            j.claim(name, state=claim, op=op, outcome=known, desired="retire" if claim in ("retired", "retiring") else "run", seq=n, pid=5 if n % 5 == 0 else None)
            if retire:
                j.retire(name, retire, "executor-retirement-proof-v1" if n % 2 else None)
            proof = {"executorInstanceId": EXEC, "leaseId": uid(f"lease-{name}"), "operationSeq": n, **PROOF}
            identity = {k: proof[k] for k in ("executorInstanceId", "leaseId", "operationSeq")}
            if claim == "retired":
                out += [act("recordExecutorOutcomeContradiction", **outcome(name, identity=identity, reported=r, evidence={"k": KEY, "a": 1.5})) for r in ("started", "retired", "not-admitted", "not-attempted")[n % 2::2]]
                out.append(("!sql", "DELETE FROM executor_contradiction_scopes"))
            out.append(act(("recordExecutorNotAdmitted", "recordSupervisorNotAttempted", "completeExecutorRetirement")[n % 3], **outcome(name, evidence=proof)))
            out.append(act("completeExecutorRetirement", **outcome(name, evidence=proof)))
    return j, out


@case
def outcome_identity():
    proof = {"executorInstanceId": EXEC, "leaseId": uid("lease-g"), "operationSeq": 4, **PROOF}
    good, out = outcome("g", evidence=proof), []
    for action in ("completeExecutorRetirement", "recordExecutorNotAdmitted", "recordSupervisorNotAttempted"):
        out += reject_all(action, good, {"operationId": [..., "x", uid("none"), retirement(uid("g"))], "currentExecutorInstanceId": [..., "x", uid("x")], "currentExecutorOpenedEpoch": [..., 2], "currentExecutorOpenedIncarnation": [..., 1],
                                         "evidence": [..., None, "x"] + [{**proof, k: v} for k, v in (("executorInstanceId", None), ("executorInstanceId", uid("x")), ("leaseId", 5), ("leaseId", uid("x")), ("operationSeq", 0), ("operationSeq", 5),
                                                                                                    ("operationSeq", MAX + 1), ("launchEffectsFenced", False), ("launchEffectsFenced", 1))]})
    out.append(act("completeExecutorRetirement", **{**good, "evidence": {**proof, "kernelEmpty": False}}))
    base = outcome("g", identity=proof, evidence=None)
    out += [act("recordExecutorOutcomeContradiction", **base, **m) for m in ({}, {"reported": 5}, {"reported": "x"}, {"reported": "started"})] + [act("recordExecutorOutcomeContradiction", **outcome("g"))]
    out += [("!sql", "UPDATE executor_instances SET authority_instance_id='x'"), act("completeExecutorRetirement", **good), ("!sql", f"UPDATE executor_instances SET authority_instance_id='{AUTHORITY}',control_key=NULL"),
            act("completeExecutorRetirement", **{**good, "currentExecutorOpenedIncarnation": 9})]
    return Journal().executor(witness=1).claim("g", state="retiring", desired="retire", seq=4).retire("g"), out


# --- Re-adoption

ADOPT = {"operationId": uid("ad"), "executionGenerationId": uid("g"), "executorInstanceId": EXEC, "executorStoreId": STORE, "leaseId": uid("fresh"), "scopeKey": "scope-g", "launchDigest": D1, "digest": D2, "controllerIncarnation": 2}
DISPATCH = {"operationId": uid("ad"), "currentExecutorInstanceId": EXEC, "currentExecutorOpenedEpoch": EPOCH, "currentExecutorOpenedIncarnation": 2, "currentExecutorInventoryRequired": False}


def adopting(state="reconciling", **more):
    return Journal().executor(witness=1).claim("g", state=state, seq=4, pid=12, ticks="34", jobname=job("g", 12), **more)


def adopted(**more):
    return {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorInstanceId": EXEC, "executorStoreId": STORE, "executionGenerationId": uid("g"), "leaseId": uid("fresh"), "controllerIncarnation": 2,
            "pid": 12, "creationTicks": "34", "jobName": job("g", 12), "operationSeq": 5, "executorConfirmed": True, "wasOrphaned": True, "leaseUnexpiredAtCommit": True, "rotationApplied": True, **more}


@case
def adoption_flow():
    done = {**DISPATCH, "evidence": adopted()}
    return adopting(), [act("prepareReAdoption", **ADOPT), act("prepareReAdoption", **ADOPT), act("prepareReAdoption", **{**ADOPT, "digest": D1}), act("prepareReAdoption", **{**ADOPT, "operationId": uid("ad2")}),
                        act("prepareReAdoption", **{**ADOPT, "operationId": uid("ad2"), "leaseId": uid("fresh2")}), act("completeReAdoption", **done), act("markReAdoptionAmbiguous", operationId=uid("ad")),
                        act("markReAdoptionDispatching", **DISPATCH), act("markReAdoptionDispatching", **DISPATCH), act("completeReAdoption", **done), act("completeReAdoption", **done), act("resolveAmbiguousReAdoption", **done), ask("projection")]


@case
def adoption_requests():
    out = reject_all("prepareReAdoption", ADOPT, {
        "operationId": [..., "x"], "executionGenerationId": [..., uid("x")], "executorInstanceId": [..., uid("x")], "executorStoreId": [..., uid("x")], "leaseId": [..., uid("lease-g"), "x"], "scopeKey": [..., "", "a\u0000", "x" * 201, "other"],
        "launchDigest": [..., D2, D1.upper(), "a"], "digest": [..., D1.upper(), "z" * 64], "controllerIncarnation": [..., 0, 1, "2"]})
    out += [act("prepareReAdoption", **ADOPT)] + reject_all("markReAdoptionDispatching", DISPATCH, {
        "operationId": [..., uid("x"), uid("g")], "currentExecutorInstanceId": [..., 5, "x", uid("x")], "currentExecutorOpenedEpoch": [..., 2], "currentExecutorOpenedIncarnation": [..., 1], "currentExecutorInventoryRequired": [..., True, 5]})
    return adopting(), out + [("!sql", f"UPDATE execution_sequence SET highest_assigned={MAX}"), act("markReAdoptionDispatching", **DISPATCH)]


@case
def adoption_blocked_scope():
    j = adopting().contradiction({}, reason=OTHER, scopes=[("scope-g", "g")])
    return j, [act("prepareReAdoption", **ADOPT), ("!sql", "DELETE FROM executor_contradiction_scopes"), act("prepareReAdoption", **ADOPT), ("!sql", f"INSERT INTO executor_contradiction_scopes VALUES(1,'scope-g','{uid('g')}')"),
               act("markReAdoptionDispatching", **DISPATCH)]


BAD_EVIDENCE = {"rootId": [..., uid("x")], "rootEpoch": [..., 2, -1], "authorityInstanceId": [..., uid("x")], "executorInstanceId": [..., uid("x")], "executorStoreId": [..., uid("x")], "executionGenerationId": [..., uid("x")],
                "leaseId": [..., uid("x")], "controllerIncarnation": [..., 0, 1], "pid": [..., 0, 13, PIDMAX + 1], "creationTicks": [..., 5, "35"], "jobName": [..., "x"], "operationSeq": [..., 0, 6], "executorConfirmed": [..., False, 1],
                "wasOrphaned": [..., False], "leaseUnexpiredAtCommit": [..., False], "rotationApplied": [..., False, None]}


def adoption_outcomes(action, state, claim="reconciling", desired="run", **more):
    j = adopting(claim, desired=desired).op("ad", "g", state=state, seq=5, lease="fresh", incarnation=2, **more)
    reset = ("!sql", f"UPDATE execution_operations SET state='{state}' WHERE operation_id='{uid('ad')}'; UPDATE execution_claims SET state='{claim}',lease_id='{uid('lease-g')}'")
    out = []
    for key, values in BAD_EVIDENCE.items():
        for value in values:
            evidence = adopted(**{key: value})
            if value is ...:
                del evidence[key]
            out += [act(action, **DISPATCH, evidence=evidence), reset]
    out += reject_all(action, {**DISPATCH, "evidence": adopted()}, {"operationId": [..., uid("x"), uid("g")], "currentExecutorInstanceId": [..., None, 5, "x", uid("x")], "currentExecutorOpenedEpoch": [..., None, 2, "3", -1],
                                                                     "currentExecutorOpenedIncarnation": [..., None, 1], "currentExecutorInventoryRequired": [..., None, True], "evidence": [..., None, "x", {}]})
    return j, out + [act(action, **DISPATCH, evidence=adopted()), act(action, **DISPATCH, evidence=adopted())]


for _name, _args, _more in (("completion", ("completeReAdoption", "dispatching"), {}), ("resolution", ("resolveAmbiguousReAdoption", "ambiguous"), {}), ("resolution_while_retiring", ("resolveAmbiguousReAdoption", "ambiguous", "retiring", "retire"), {}),
                            ("other_epoch", ("completeReAdoption", "dispatching"), {"epoch": 2})):
    CASES[f"adoption_{_name}"] = lambda args=_args, more=_more: adoption_outcomes(*args, **more)


@case
def adoption_ambiguity():
    j, out = Journal().executor(witness=1), []
    for i, (claim, op) in enumerate((c, o) for c in ("reconciling", "running", "retiring") for o in ("prepared", "dispatching", "acknowledged", "ambiguous", "completed", "failed", "rejected")):
        j.claim(f"g{i}", state=claim, seq=i + 1).op(f"ad{i}", f"g{i}", state=op, seq=i + 50, lease=f"l{i}", incarnation=2)
        out += [act("markReAdoptionAmbiguous", operationId=uid(f"ad{i}"))] * 2
    return j, out + [act("markReAdoptionAmbiguous"), act("markReAdoptionAmbiguous", operationId=uid("g0")), act("markReAdoptionAmbiguous", operationId=uid("none"))]


# --- WSL

@case
def wsl_claims():
    j = Journal()
    for i, (state, desired) in enumerate([("dispatching", "run"), ("running", "run"), ("exit_observed", "run"), ("reconciling", "run"), ("unresolved", "run"), ("retiring", "retire"), ("retired", "retire"), ("prepared", "run")]):
        for kind, distro in (("wslexec-v2", "Ubuntu"), ("wslexec-v2", "Debian"), (None, None), ("windows-execd", None)):
            j.claim(f"w{i}{distro or kind}", state=state, desired=desired, executor=None, kind=kind, distro=distro)
    names = [f"w{i}{k}" for i in range(8) for k in ("Ubuntu", "Debian", None, "windows-execd")]
    out = [ask("wslRecovery")] + [act("classifyWsl", executionGenerationId=uid(n), distro="Ubuntu") for n in names] + [act("fenceWslClaim", executionGenerationId=uid(n)) for n in names[::3]]
    out += [ask("wslRecovery"), act("fenceWslDistro", distro="Ubuntu"), act("fenceWslDistro", distro="Ubuntu"), act("fenceWslDistro", distro="Ubuntu", executionGenerationId="x")]
    for distro in (..., None, "", "x" * 257, "😀" * 128, "a\u0000b", 5):
        more = {} if distro is ... else {"distro": distro}
        out += [act("fenceWslDistro", **more), act("classifyWsl", executionGenerationId=uid(names[0]), **more)]
    return j, out + [act("classifyWsl", distro="U"), act("fenceWslClaim"), act("fenceWslClaim", executionGenerationId=uid("none"))]


WADOPT = {"executionGenerationId": uid("g"), "operationId": uid("ad"), "distro": "Ubuntu", "daemonInstanceId": "daemon", "highWater": 5, "streamGenerationId": uid("stream")}
WDONE = {"daemonInstanceId": "daemon", "pid": 9, "highWater": 7, "streamGenerationId": uid("stream"), "processStart": "55", "verdict": "preserved"}


@case
def wsl_adoption():
    j = Journal()
    for name, state, more in (("g", "reconciling", {}), ("d", "dispatching", {}), ("r", "running", {}), ("nl", "reconciling", {"lease": None}), ("k", "reconciling", {"wsl_pid": 9, "wsl_process_start": "55", "wsl_daemon_instance_id": "daemon"}),
                              ("bad", "reconciling", {})):
        j.claim(name, state=state, executor=None, kind="wslexec-v2", distro="Ubuntu", **more)
    j.executor().contradiction({}, reason=OTHER, scopes=[("scope-bad", "g")])
    prepare = lambda name, ident: act("prepareWslReAdoption", **{**WADOPT, "executionGenerationId": uid(name), "operationId": uid(ident)})
    go = lambda action, name, evidence=WDONE: act(action, operationId=uid(name), evidence=evidence)
    out = reject_all("prepareWslReAdoption", WADOPT, {"executionGenerationId": [..., "x", uid("x"), uid("r"), uid("nl"), uid("bad")], "operationId": [..., "x"], "distro": [..., "", "Debian", 5], "daemonInstanceId": [..., "", None],
                                                       "highWater": [..., -1, MAX + 1, 1.0], "streamGenerationId": [..., "x"]})
    out += [prepare("g", "ad"), prepare("g", "ad"), go("completeWslReAdoption", "ad"), go("markWslReAdoptionAmbiguous", "ad"), go("markWslReAdoptionDispatching", "ad"), go("markWslReAdoptionDispatching", "ad")]
    for key, values in {"daemonInstanceId": [..., "", 5], "pid": [..., 0, -1, PIDMAX + 1], "highWater": [..., -1], "streamGenerationId": [..., "x"], "processStart": [None, "", "x", "1" * 21, 5], "verdict": [..., "x"]}.items():
        out += [go("completeWslReAdoption", "ad", {k: v for k, v in WDONE.items() if k != key} if value is ... else {**WDONE, key: value}) for value in values]
    out += [go("completeWslReAdoption", "ad", e) for e in (None, [], {}, {**WDONE, "processStart": "0", "verdict": "replaced"}, WDONE)]
    out += [prepare("d", "ad2"), go("markWslReAdoptionDispatching", "ad2"), go("markWslReAdoptionAmbiguous", "ad2"), go("markWslReAdoptionAmbiguous", "ad2"), go("rejectWslReAdoption", "ad2"), go("completeWslReAdoption", "ad2")]
    out += [prepare("k", f"k{i}") for i in range(4)] + [go("rejectWslReAdoption", "k0")] * 2
    for i, more in enumerate(({"pid": 10}, {"processStart": "56"}, {"daemonInstanceId": "other"})):
        out += [go("markWslReAdoptionDispatching", f"k{i + 1}"), go("completeWslReAdoption", f"k{i + 1}", {**WDONE, **more})]
    out.append(go("completeWslReAdoption", "k1", {k: v for k, v in WDONE.items() if k != "processStart"}))
    for action in ("markWslReAdoptionDispatching", "completeWslReAdoption", "markWslReAdoptionAmbiguous", "rejectWslReAdoption"):
        out += [act(action, evidence=WDONE), go(action, "none"), go(action, "g")]
    return j, out + [("!sql", f"UPDATE execution_sequence SET highest_assigned={MAX}; UPDATE execution_operations SET state='prepared' WHERE operation_id='{uid('k1')}'; UPDATE execution_claims SET state='reconciling'"), go("markWslReAdoptionDispatching", "k1")]


def wsl_item(name, state="running", **more):
    return {"executionId": uid(name), "state": state, "pid": 9, "retainedFrom": 0, "retainedTo": 5, "processStart": "55", **more}


@case
def wsl_inventory():
    r = random.Random(5)
    j, items = Journal(), []
    for i in range(160):
        state = r.choice(["dispatching", "running", "exit_observed", "reconciling", "retiring", "retired", "unresolved"])
        name = f"i{i}"
        j.claim(name, scope=f"scope-{r.randint(0, 40)}" if state == "retired" else f"scope-{i}", state=state, desired="retire" if state in ("retired", "retiring") else r.choice(["run", "run", "retire"]), op=r.choice(["completed", "ambiguous", "rejected"]),
                executor=None, kind="wslexec-v2", distro="Ubuntu" if i % 3 else "Debian", seq=i + 1 if i % 4 else None, wsl_pid=r.choice([None, 9, 9, 10]), wsl_process_start=r.choice([None, "55", "55", "56"]), wsl_daemon_instance_id=r.choice([None, "daemon", "daemon", "old"]))
        if r.random() < .85:
            row = wsl_item(name, r.choice(["running", "exited", "retired", "unresolved"]), retired=r.choice([True, False, None, 1]))
            if r.random() < .2:
                row["processStart"] = None
            items.append(row)
    base = {"rootId": ROOT, "distro": "Ubuntu", "daemonInstanceId": "daemon", "items": items}
    return j, [act("wslInventory", **base), act("wslInventory", **{**base, "distro": "Debian", "rootId": ROOT.upper()}), act("wslInventory", **base), act("wslInventory", **{**base, "daemonInstanceId": "next"}),
               act("wslInventory", **{**base, "daemonInstanceId": "next", "items": []}), ask("projection")]


@case
def wsl_inventory_requests():
    base = {"rootId": ROOT, "distro": "Ubuntu", "daemonInstanceId": "daemon", "items": []}
    out = reject_all("wslInventory", base, {"rootId": [..., "x", uid("x")], "distro": [..., "", "a\u0000", "x" * 257], "daemonInstanceId": [..., "", "x" * 257, "a\u0000"], "items": [..., None, {}]})
    for key, values in {"executionId": [..., "x"], "state": [..., "orphaned"], "pid": [..., 0, PIDMAX + 1], "retainedFrom": [..., -1, 6], "retainedTo": [..., MAX + 1, 0], "processStart": [..., "", "x", "1" * 21, 5], "retired": [None, "x"]}.items():
        out += [act("wslInventory", **{**base, "items": [{k: v for k, v in wsl_item("g").items() if k != key} if value is ... else wsl_item("g", **{key: value})]}) for value in values]
    return Journal().claim("g", state="reconciling", executor=None, kind="wslexec-v2", distro="Ubuntu", seq=1), out + [act("wslInventory", **{**base, "items": x}) for x in ([wsl_item("g"), wsl_item("g")], [5])]


# --- Whole inventories

INVENTORY = {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorInstanceId": EXEC, "currentExecutorInstanceId": EXEC, "executorStoreId": STORE, "highestAcceptedEpoch": EPOCH, "highestAdmittedOperationSeq": 0, "items": []}


def inventory(items, witness, **more):
    return act("reconcileInventory", **{**INVENTORY, "highestAdmittedOperationSeq": witness, "items": items, **more})


@case
def inventory_requests():
    clear = ("!sql", "DELETE FROM executor_quarantined_scopes; DELETE FROM executor_inventory; DELETE FROM executor_contradiction_scopes; DELETE FROM executor_rejected_constraints; DELETE FROM executor_contradictions; UPDATE executor_instances SET highest_admitted_operation_seq=0")
    out = []
    for request in reject_all("reconcileInventory", INVENTORY, {
            "rootId": [..., "x", uid("x")], "rootEpoch": [..., 2, "3"], "authorityInstanceId": [..., uid("x")], "executorInstanceId": [..., uid("x")], "currentExecutorInstanceId": [..., 5, "x", uid("x")], "executorStoreId": [..., uid("x")],
            "highestAcceptedEpoch": [..., 4, 2, -1], "highestAdmittedOperationSeq": [..., MAX + 1], "items": [..., None, {}, [5], [None], [item("a", 1)] * 4097]}):
        out += [request, clear]
    for key, values in {"executionGenerationId": [..., "x"], "operationId": [..., None], "leaseId": [..., "x"], "operationSeq": [..., 0, 2, 1.0], "scopeKey": [..., "", "x" * 201, "a\u0000"], "state": [..., "x"], "pid": [..., 0, "1"],
                        "creationTicks": [..., "0", "", "1" * 21, 5], "jobName": [..., "", "x" * 512, "x" * 513, "a\u0000", 5], "remainingLeaseMs": [..., None, -1, "x"], "proof": [..., "x", [], {}, {**PROOF, "kernelEmpty": 1}, {**PROOF, "more": 5}]}.items():
        for value in values:
            row = {**item("a", 1, "orphaned", 5, "6"), key: value}
            if value is ...:
                del row[key]
            out += [inventory([row], 1), clear]
    out += [inventory([item("a", 1, jobname=KEY)], 1), inventory([], 0, extra={"kept": 1}), ("!sql", "INSERT INTO executor_inventory SELECT 99,executor_instance_id,root_id,1,'a',0,'s',0,'{bad',1 FROM executor_instances"), inventory([], 0)]
    return Journal().executor(), out


@case
def inventory_settles_claims():
    j = Journal().executor(witness=3)
    j.claim("ret", seq=1, pid=5, ticks="6", jobname=job("ret", 5)).retire("ret", "dispatching").claim("run", seq=2, pid=7, ticks="8", jobname=job("run", 7)).claim("na", seq=3, state="dispatching").retire("na", "prepared")
    j.claim("old", seq=4, state="retired", desired="retire", outcome="executor-inventory-retired-v1", jobname=job("old")).claim("un", seq=5, state="unresolved", op="acknowledged").claim("prep", state="prepared", executor=None)
    j.claim("legacy", state="retired", desired="retire", op="rejected", outcome="legacy-unverified-predispatch-v2", executor=None)
    rows = [item("ret", 1, "retired", 5, "6"), item("run", 2, "running", 7, "8"), item("na", 3, "not-admitted"), item("old", 4, "retired"), item("un", 5), item("orphan", 6, "retired"), item("loose", 7), item("refused", 8, "not-admitted")]
    return j, [inventory(rows, 8), ask("projection"), inventory(rows, 8), inventory(rows[1:], 8), ask("projection"), inventory(rows, 7), inventory([*rows, item("later", 9, "retired", scope="scope-loose")], 9), ask("projection"), OPEN]


def world(seed):
    """A journal, and inventory rows that mostly agree with it."""
    r = random.Random(seed)
    j = Journal().executor(witness=r.randint(0, 3), epoch=r.choice([EPOCH, EPOCH, 2]))
    truth, seq = [], 0
    refusals = ["executor-not-admitted-v1", "supervisor-not-attempted-v1", "executor-inventory-not-admitted-v1"]
    for i in range(r.randint(1, 7)):
        name, seq = f"c{i}", seq + 1
        state = r.choice(["prepared", "dispatching", "running", "running", "exit_observed", "retiring", "retired", "retired", "reconciling", "unresolved"])
        ran = r.random() < .6
        pid, ticks = (r.choice([5, 6, 7, 8]), r.choice(["11", "12"])) if ran else (None, None)
        executor = "exec" if r.random() < .85 else None
        op = "rejected" if state == "retired" and r.random() < .4 else None
        known = r.choice([*refusals, None] if op else ["executor-inventory-retired-v1", None, None]) if state == "retired" else None
        number = seq if state != "prepared" and r.random() < .95 else None
        if known in refusals:
            pid = ticks = None
        scope = "shared" if state == "retired" and r.random() < .5 else f"s{i}"
        j.claim(name, scope=scope, state=state, op=op, outcome=known, desired="retire" if state in ("retired", "retiring") else "run", seq=number, executor=executor, pid=pid, ticks=ticks, jobname=job(name, pid) if pid and r.random() < .8 else None)
        if state in ("retired", "retiring") and r.random() < .7:
            j.retire(name, "completed" if state == "retired" else r.choice(["prepared", "dispatching", "ambiguous"]), r.choice(["executor-retirement-proof-v1", None]), scope=scope)
        lease = f"lease-{name}"
        if state in ("running", "reconciling") and r.random() < .3:
            seq += 1
            moved = r.choice(["completed", "ambiguous", "failed", "dispatching"])
            j.op(f"re{i}", name, state=moved, seq=seq, lease=f"new-{i}", incarnation=2, scope=scope)
            lease = r.choice([lease, f"new-{i}"]) if moved != "failed" else lease
        if number and executor and known != "supervisor-not-attempted-v1":
            told = "not-admitted" if op or (not pid and r.random() < .4) else "retired" if state == "retired" or r.random() < .4 else r.choice(["running", "orphaned", "exited", "retiring", "unresolved"])
            shown = (None, None) if told == "not-admitted" else (pid, ticks) if pid else ((9, "99") if told == "orphaned" else (None, None))
            truth.append(item(name, number, told, *shown, scope=scope, lease=lease))
    for i in range(r.randint(0, 2)):
        seq += 1
        truth.append(item(f"x{i}", seq, r.choice(["retired", "retired", "running", "not-admitted"]), scope=r.choice([f"x{i}", "s0"])))
    return r, j, truth, seq


def spoil(r, rows):
    rows = [dict(x) for x in rows]
    if not rows:
        return rows
    one, other, kind = r.choice(rows), r.choice(rows), r.randint(0, 9)
    if kind == 0:
        rows.remove(one)
    elif kind == 1:
        one["scopeKey"] = r.choice(["s0", "s1", "moved"])
    elif kind == 2:
        one["leaseId"] = r.choice([uid("new-0"), uid("lease-c0"), uid("nobody"), other["leaseId"]])
    elif kind == 3:
        one["pid"], one["creationTicks"] = r.choice([(5, "11"), (6, None), (6, "13"), (None, "11")])
    elif kind == 4:
        one["jobName"] = r.choice([None, "x", other["jobName"]])
    elif kind == 5:
        one["state"], one["proof"] = r.choice([("retired", PROOF), ("retired", None), ("running", None), ("not-admitted", None), ("exited", PROOF)])
    elif kind == 6:
        one["operationSeq"] = other["operationSeq"]
    elif kind == 7:
        rows.append(dict(other))
    elif kind == 8:
        one["operationId"] = other["operationId"]
    else:
        one["executionGenerationId"] = r.choice([other["executionGenerationId"], uid("nobody")])
    return rows


def ended(r, rows):
    return [dict(x, state="retired", proof=PROOF) if x["state"] != "not-admitted" and r.random() < .5 else x for x in rows]


def random_inventory(seed):
    r, j, truth, witness = world(seed)
    out = []
    for _ in range(r.randint(2, 5)):
        rows = truth if r.random() < .45 else spoil(r, truth)
        rows = spoil(r, rows) if r.random() < .3 else rows
        rows = list(ended(r, rows) if r.random() < .3 else rows)
        if r.random() < .3:
            r.shuffle(rows)
        out.append(inventory(rows, witness if r.random() < .9 else max(0, witness - 1)))
    return j, out + [ask("projection"), OPEN]


for _seed in range(160):
    CASES[f"inventory_random_{_seed}"] = lambda seed=_seed: random_inventory(seed)


# --- Paged inventories

def binding(witness, count, name="snap", **more):
    return {"snapshotId": uid(name), "rootId": ROOT, "executorStoreId": STORE, "migrationId": uid("migration"), "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorInstanceId": EXEC, "incarnation": 2, "revision": 0,
            "recordCount": count, "highestAdmittedOperationSeq": witness, "highestAcceptedEpoch": EPOCH, **more}


def paged(row, **more):
    return {**row, "exitCode": None, "finalFromByte": None, "finalToByte": None, "outputDisposition": "unknown", **more}


def pages(b, rows, base=0, size=2, finish=True):
    """All requests of one snapshot. `base` is the number of requests before these."""
    rows = sorted((r if "outputDisposition" in r else paged(r) for r in rows), key=lambda x: x["operationSeq"])
    out, last = [act("beginInventoryV6", binding=b)], 0
    chunks = [rows[i:i + size] for i in range(0, len(rows), size)]
    for i, chunk in enumerate(chunks):
        out.append(act("stageInventoryPageV6", binding=b, page={"ordinal": i, "afterSeq": last, "items": chunk}))
        last = chunk[-1]["operationSeq"]
    out.append(act("prepareInventoryV6", binding=b, end={"pageCount": len(chunks), "lastSeq": last}))
    if finish:
        receipt = {"$": [base + len(out) - 1, "receipt"]}
        out += [act("fenceInventoryV6", binding=b, receipt=receipt), act("activateInventoryV6", binding=b, receipt=receipt)]
    return out


def random_pages(seed):
    r, j, truth, witness = world(seed)
    out = []
    for i in range(r.randint(1, 3)):
        rows = truth if r.random() < .7 else spoil(r, truth)
        rows = ended(r, rows) if r.random() < .5 else rows
        rows = [paged(x, **r.choice([{}, {}, {"outputDisposition": "acknowledged"}, {"outputDisposition": "gap"}, {"outputDisposition": "pending", "finalFromByte": r.randint(0, 3), "finalToByte": r.randint(3, 4)}])) for x in rows]
        out += pages(binding(witness, len(rows), f"snap{i}"), rows, len(out), r.randint(1, 4)) + [ask("projection")]
    return j, out + [OPEN]


for _seed in range(200, 380):
    CASES[f"paged_random_{_seed}"] = lambda seed=_seed: random_pages(seed)


@case
def paged_flow():
    j = Journal().executor(witness=1).claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5)).claim("b", seq=2, state="dispatching").claim("c", seq=3)
    rows = [paged(item("a", 1, "retired", 5, "6")), paged(item("b", 2, "not-admitted")), paged(item("c", 3), outputDisposition="pending", finalFromByte=0, finalToByte=9), paged(item("d", 4)), paged(item("e", 5, "retired"), exitCode=PIDMAX)]
    b = binding(5, 5)
    begin, one, two, three, prepare = pages(b, rows, finish=False)
    launch = act("admitLaunch", operationId=uid("n"), scopeKey="n", requestDigest=D1, executorInstanceId=EXEC, openedIncarnation=2)
    head = [begin, launch, one, one, two, one, three, three, prepare]
    use = lambda action, receipt={"$": [len(head) - 1, "receipt"]}: act(action, binding=b, receipt=receipt)
    return j, head + [prepare, use("activateInventoryV6"), use("fenceInventoryV6"), use("fenceInventoryV6"), prepare, use("activateInventoryV6"), use("activateInventoryV6"),
                      use("activateInventoryV6", {"receiptId": "x", "digest": "y", "claimRevision": 0}), use("activateInventoryV6", None), use("abandonInventoryV6"), begin, launch, ask("projection"), OPEN]


@case
def paged_requests():
    b = binding(3, 3)
    out = [act("stageInventoryPageV6", binding=b), act("beginInventoryV6"), act("beginInventoryV6", binding=[])]
    for key, values in {"snapshotId": [..., 5, "x", uid("snap").upper()], "rootId": [..., uid("x")], "executorStoreId": [uid("x"), "x"], "migrationId": ["x"], "rootEpoch": [0, 2, "3"], "authorityInstanceId": [uid("x")], "executorInstanceId": [uid("x")],
                        "incarnation": [0, 1, MAX + 1], "revision": [-1, None], "recordCount": [-1, 1.0], "highestAdmittedOperationSeq": [-1, 0], "highestAcceptedEpoch": [4, 2, -1], "extra": [1]}.items():
        # Another snapshot, since some of these are valid and would take the id.
        other = {**b, "snapshotId": uid("other")}
        out += [act("beginInventoryV6", binding={k: v for k, v in other.items() if k != key} if value is ... else {**other, key: value}) for value in values]
    out += [act("beginInventoryV6", binding=x) for x in (b, b, {**b, "recordCount": 4}, {**b, "snapshotId": uid("s2"), "migrationId": uid("m2")})]
    rows = [paged(item("a", 1)), paged(item("b", 2))]
    page = {"ordinal": 0, "afterSeq": 0, "items": rows}
    stage = lambda **more: act("stageInventoryPageV6", binding=b, page={**page, **more})
    prepare = lambda *end: act("prepareInventoryV6", binding=b, **({"end": {"pageCount": end[0], "lastSeq": end[1]}} if end else {}))
    out += [act("stageInventoryPageV6", binding=b), stage(x=1), stage(ordinal=-1), stage(ordinal=1), stage(afterSeq=1), stage(items=[]), stage(items=None), stage(items=rows * 65), stage(items=rows[::-1]), stage(items=[rows[0], rows[0]]),
            stage(items=[paged(item("a", 1), outputDisposition="x" * 262144)]), stage(items=[paged(item("a", 1, jobname=KEY))]), stage(items=[item("a", 1)]), stage(items=[rows[0], paged(item("a", 2))]), stage(items=[paged(item("a", 4))])]
    tail = lambda a, z, how="pending": {"outputDisposition": how, "finalFromByte": a, "finalToByte": z}
    out += [stage(items=[{**rows[0], **more}]) for more in (
        {"outputDisposition": None}, {"outputDisposition": "x"}, {"outputDisposition": "pending"}, {"finalFromByte": 1}, tail(1, 2, "unknown"), tail(1, None), tail(3, 2), tail(-1, 2), tail(1, "2"), {"exitCode": -1}, {"exitCode": PIDMAX + 1}, {"exitCode": "1"},
        {"proof": PROOF}, {"proof": {}}, {"proof": {**PROOF, "x": 1}}, {"proof": 5}, {"state": "retired", "proof": None}, {"state": "retired", "proof": {**PROOF, "kernelEmpty": False}}, {"state": "x"})]
    c, d = paged(item("c", 3)), paged(item("d", 3))
    out += [prepare(0, 0), stage(), stage(), stage(items=rows[:1]), stage(ordinal=1, afterSeq=2, items=[c, d]), stage(ordinal=1, afterSeq=2, items=[c]), stage(ordinal=2, afterSeq=3, items=[paged(item("d", 3))]), prepare(), prepare(1, 3), prepare(2, 2),
            act("fenceInventoryV6", binding=b, receipt={"receiptId": None, "digest": None, "claimRevision": 0}), act("fenceInventoryV6", binding=b), prepare(2, 3)]
    receipt = {"$": [len(out) - 1, "receipt"]}
    return Journal().executor(), out + [
        stage(ordinal=2, afterSeq=3), act("fenceInventoryV6", binding=b, receipt={"receiptId": "x", "digest": "y", "claimRevision": 0}), act("fenceInventoryV6", binding=b, receipt=receipt), ("!sql", "UPDATE inventory_v6_rows SET body=replace(body,'unknown','gap')"),
        act("activateInventoryV6", binding=b, receipt=receipt), act("abandonInventoryV6", binding=b), act("beginInventoryV6", binding=b), prepare(2, 3), act("fenceInventoryV6", binding=b, receipt=receipt), stage()]


@case
def paged_replaces_stale_attempts():
    j = Journal().executor()
    for i, (phase, more) in enumerate([("staging", {}), ("prepared", {}), ("fenced", {}), ("active", {}), ("abandoned", {}), ("staging", {"migrationId": uid("m2")}), ("staging", {"rootEpoch": EPOCH}), ("staging", {"rootEpoch": 9}), ("staging", {"authorityInstanceId": AUTHORITY}),
                                       ("staging", {"rootEpoch": "2"}), ("staging", {}), ("staging", {})]):
        b = {**binding(0, 0, f"old{i}", rootEpoch=2, authorityInstanceId=uid("a2")), **more}
        j.add("inventory_v6_receipts", snapshot_id=uid(f"old{i}"), binding=json.dumps(b), root_id=ROOT, store_id=STORE, claim_revision=0, phase=phase)
        j.add("inventory_v6_rows", snapshot_id=uid(f"old{i}"), seq=1, operation_id="o", generation_id="g", lease_id="l", scope_key="s", body="{}").add("inventory_v6_pages", snapshot_id=uid(f"old{i}"), ordinal=0, after_seq=0, digest="d")
    j.add("inventory_v6_quarantine", scope_key="s", generation_id="g", snapshot_id=uid("old10")).add("inventory_v6_rejected", snapshot_id=uid("old11"), seq=1)
    b = binding(0, 0)
    begin = act("beginInventoryV6", binding=b)
    return j, [begin, begin, ("!sql", "UPDATE execution_sequence SET highest_assigned=1"), act("prepareInventoryV6", binding=b, end={"pageCount": 0, "lastSeq": 0}), begin, act("abandonInventoryV6", binding=b)]


@case
def paged_agrees_with_history():
    """Each older source of evidence against rows that omit, move or contradict it."""
    old = item("h", 1, "running", 5, "6")
    waits = lambda a, z: {"outputDisposition": "pending", "finalFromByte": a, "finalToByte": z}
    says = lambda s: {"outputDisposition": s}
    changes = [({}, None), ({}, {}), ({}, {"scopeKey": "moved"}), ({}, {"leaseId": uid("x")}), (says("gap"), says("gap")), (says("gap"), {}), (says("acknowledged"), says("gap")), (waits(2, 9), {}), (waits(2, 9), says("acknowledged")),
               (waits(2, 9), waits(1, 9)), (waits(2, 9), waits(3, 8)), (waits(2, 9), waits(3, 9)), ({"state": "retired", "proof": PROOF}, {})]
    clear = ("DELETE FROM executor_inventory; DELETE FROM executor_contradiction_scopes; DELETE FROM executor_contradictions; DROP TRIGGER inventory_v6_evidence_no_delete; DELETE FROM inventory_v6_evidence; "
             "CREATE TRIGGER inventory_v6_evidence_no_delete BEFORE DELETE ON inventory_v6_evidence BEGIN SELECT RAISE(ABORT,'immutable inventory evidence'); END;")
    out = []
    for i, (source, (before, after)) in enumerate((s, c) for s in range(3) for c in changes):
        body = json.dumps({"rootId": ROOT, "executorStoreId": STORE, "items": [{**old, **before}]})
        sql = [f"INSERT INTO executor_inventory VALUES(1,'{EXEC}','{ROOT}',3,'a',0,'{STORE}',0,'{body}',1);", f"INSERT INTO executor_contradictions VALUES(1,'{EXEC}',3,0,'r','{body}',1);",
               f"INSERT INTO inventory_v6_evidence VALUES('{ROOT}','{STORE}',1,'o','g','l','d','{json.dumps({**old, **before})}');"][source]
        out.append(("!sql", clear + sql))
        rows = [] if after is None else [{**paged(old), **after}]
        out += pages(binding(1, len(rows), f"h{i}"), rows, len(out), finish=False)
    out += [("!sql", clear + f"INSERT INTO inventory_v6_evidence VALUES('{ROOT}','{STORE}',1,'o','g','l','d','{{bad');"), *pages(binding(1, 1, "bad"), [paged(old)], len(out) + 1, finish=False)]
    return Journal().executor(), out


@case
def paged_never_attempted():
    j = Journal().executor(witness=1).claim("a", seq=1, state="retired", desired="retire", op="rejected", outcome="supervisor-not-attempted-v1").retire("a", "completed").claim("w", seq=2, executor=None, kind="wslexec-v2", distro="U")
    out = []
    for name, witness, rows, more in (("p1", 2, [], {}), ("p2", 2, [], {}), ("p3", 1, [], {}), ("p4", 2, [item("w", 2)], {}), ("p5", 2, [], {"highestAcceptedEpoch": 2})):
        out += pages(binding(witness, len(rows), name, **more), rows, len(out))
    out += [("!sql", f"INSERT INTO executor_inventory VALUES(1,'{EXEC}','{ROOT}',3,'a',0,'{STORE}',5,'{{\"items\":[],\"provenRejectedOperationSeqs\":[2]}}',1)"), *pages(binding(2, 0, "p6"), [], finish=False)]
    return j, out


@case
def paged_adoption_rows():
    row = item("a", 1, "orphaned", 5, "6")
    j = Journal().executor(witness=1).claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5)).op("ra", "a", state="ambiguous", seq=2, lease="l2", incarnation=2)
    out = []
    for i, more in enumerate(({}, {"leaseId": uid("l2")}, {"leaseId": uid("x")}, {"pid": 6}, None)):
        given = [] if more is None else [{**row, **more}]
        out += pages(binding(2, len(given), f"p{i}"), given, len(out), finish=False)
    out.append(("!sql", "UPDATE execution_claims SET os_pid=NULL,os_creation_time=NULL,job_name=NULL"))
    out += pages(binding(2, 1, "p8"), [row], len(out), finish=False)
    out.append(("!sql", f"UPDATE execution_operations SET state='failed' WHERE operation_id='{uid('ra')}'"))
    return j, out + pages(binding(2, 1, "p9"), [row], len(out))


@case
def paged_overlaps():
    j = Journal().executor(witness=1).claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5)).claim("b", seq=2, state="retired", desired="retire", outcome="executor-inventory-retired-v1", scope="s")
    a, b = item("a", 1, "running", 5, "6"), item("b", 2, "retired", scope="s")
    out = []
    for i, rows in enumerate([[a, b, item("x", 3, pid=5, ticks="6")], [a, b, item("x", 3, pid=5, ticks="7"), item("y", 4, pid=5, ticks="7", scope="y")], [a, b, item("x", 3, scope="t"), item("y", 4, scope="t")], [a, item("b", 2, "running", scope="s")],
                              [a, item("c", 2)], [a, b, item("x", 3, "retired", scope="scope-a"), item("y", 4, "retired", scope="t"), item("z", 5, scope="t")], [a, b, item("z", 3, lease="lease-b")]]):
        out += pages(binding(max(x["operationSeq"] for x in rows), len(rows), f"p{i}"), rows, len(out))
    return j, out + [ask("projection")]


@case
def paged_damage():
    """States that only a damaged journal or a rolled back executor has."""
    j = Journal().executor(witness=1).claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5)).op("ra", "a", state="completed", seq=2, lease="l2", incarnation=2)
    a = item("a", 1, "running", 5, "6")
    out = pages(binding(2, 1, "p0"), [a])
    out.append(("!sql", "UPDATE executor_instances SET highest_admitted_operation_seq=0"))
    out += pages(binding(1, 1, "p1"), [a], len(out), finish=False) + pages(binding(2, 1, "p2"), [{**a, "operationSeq": 2}], finish=False) + pages(binding(2, 0, "p3"), [a], finish=False)
    out.append(("!sql", "DROP TRIGGER inventory_v6_evidence_no_delete; DELETE FROM inventory_v6_evidence; UPDATE execution_operations SET operation_seq=9 WHERE kind='re-adopt'; DELETE FROM inventory_v6_receipts WHERE phase='staging' AND 0"))
    out += pages(binding(2, 1, "p4"), [{**a, "operationSeq": 2}], finish=False)
    out.append(("!sql", "PRAGMA foreign_keys=OFF; DELETE FROM execution_claims"))
    out += pages(binding(1, 1, "p5"), [a], finish=False) + [inventory([a], 1), OPEN]
    out.append(("!sql", f"DELETE FROM execution_operations; UPDATE execution_sequence SET highest_assigned=0"))
    return j, out + pages(binding(1, 1, "p6"), [a], finish=False)


@case
def paged_damaged_claims():
    """An unclaimed launch row, and a claim without its launch."""
    a = item("a", 1, "running", 5, "6")
    j = Journal().executor(witness=1).claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5))
    return j, [("!sql", "PRAGMA foreign_keys=OFF; DELETE FROM execution_claims"), *pages(binding(1, 1, "p0"), [a], finish=False), ("!sql", f"DELETE FROM execution_operations; INSERT INTO execution_claims(execution_generation_id,root_id,scope_kind,scope_key,launch_digest,launch_schema_version,state,desired_state,created_at,updated_at) VALUES('{uid('a')}','{ROOT}','controlled-windows-terminal','s','{D1}',1,'running','run',1,1)"),
               inventory([a], 1), *pages(binding(1, 1, "p1"), [a], finish=False)]


@case
def paged_numbers_of_other_operations():
    """A launch that names the number of a later re-adoption of the same generation."""
    j = Journal().executor(witness=2).claim("a", seq=1, pid=5, ticks="6", jobname=job("a", 5)).op("ra", "a", seq=2, lease="l2", incarnation=2)
    return j, [*pages(binding(2, 1, "p0"), [{**item("a", 1, "running", 5, "6"), "operationSeq": 2}], finish=False), ask("projection")]


@case
def paged_damaged_counters():
    j, a, b = Journal().executor(witness=2), item("a", 1), item("b", 2)
    first, second, third, _ = pages(binding(2, 2, "p0"), [a, b], size=1, finish=False)
    out = [first, second]
    for column, value in (("row_count", 2**63 - 1), ("row_count", 2**63 - 2), ("row_count", -5), ("next_page", -2**63), ("next_page", 2**63 - 1), ("last_seq", 2**63 - 1)):
        out += [("!sql", f"UPDATE inventory_v6_receipts SET row_count=1,next_page=1,last_seq=1; UPDATE inventory_v6_receipts SET {column}={value}"), third, second]
    return j, out


@case
def journal_without_wal():
    return Journal(wal=False).executor().claim("g", seq=1), [ask("projection"), act("reserveEpoch", highestAcceptedEpoch=1), OPEN]


@case
def inventory_non_executor_launch():
    j = Journal().executor().claim("w", seq=1, executor=None).claim("o", seq=2, executor=None, state="retired", desired="retire", op="rejected")
    return j, [inventory([item("w", 1)], 1), inventory([item("o", 2)], 2), inventory([], 2), ask("projection")]


# --- Neighbours: rows that share a scope, a process or a lease with others

def neighbours(seed, scopes="ST", more="STUV", loose=.15):
    """Orphans with processes, scopes that several launches used, and limits from older evidence."""
    r = random.Random(seed)
    j = Journal().executor()
    rows, seq, busy, known = [], 0, set(), []
    process = lambda: (6, None) if r.random() < loose else r.choice([(None, None), (5, "11"), (5, "12"), (6, "11"), (7, "11"), (8, "11")])
    ends = [("completed", "executor-inventory-retired-v1", None), ("completed", None, "executor-retirement-proof-v1"), ("completed", None, None), ("completed", "other", "other"), ("rejected", "legacy-unverified-predispatch-v2", None), ("rejected", "executor-not-admitted-v1", None), ("ambiguous", None, "executor-retirement-proof-v1")]
    for i in range(r.randint(1, 4)):
        name, scope = f"c{i}", r.choice(scopes)
        seq += 1
        pid, ticks = process()
        if scope in busy or r.random() < .5:
            op, outcome, proof = r.choices(ends, [4, 4, 2, 2, 1, 4, 2])[0]
            pid, ticks = (None, None) if op == "rejected" else (pid, ticks)
            j.claim(name, scope=scope, state="retired", desired="retire", op=op, outcome=outcome, seq=seq, pid=pid, ticks=ticks, jobname=job(name, pid) if pid and r.random() < .7 else None)
            if proof or r.random() < .3:
                j.retire(name, r.choice(["completed", "completed", "ambiguous"]), proof, scope=scope)
            told = "retired" if op != "rejected" or r.random() < .1 else "not-admitted"
        else:
            busy.add(scope)
            state = r.choice(["running", "reconciling", "unresolved", "dispatching", "retiring"])
            j.claim(name, scope=scope, state=state, seq=seq, pid=pid, ticks=ticks, jobname=job(name, pid) if pid and r.random() < .7 else None)
            told = r.choice(["retired", "retired", "running", "unresolved", *(["not-admitted"] if not pid else [])])
        rows.append(item(name, seq, told, *((None, None) if told == "not-admitted" else (pid, ticks)), scope=scope))
        known.append((scope, name))
    for i in range(r.randint(0, 3)):
        seq += 1
        told = r.choice(["retired", "retired", "retired", "running", "not-admitted"])
        rows.append(item(f"x{i}", seq, told, *((None, None) if told == "not-admitted" else process()), scope=r.choice(more)))
        known.append((rows[-1]["scopeKey"], f"x{i}"))
    if r.random() < .5:
        marks = r.sample(known, r.randint(1, len(known)))
        body = {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorStoreId": STORE, "highestAcceptedEpoch": EPOCH, "highestAdmittedOperationSeq": seq, "items": [x for x in rows if (x["scopeKey"], next(n for s, n in known if uid(n) == x["executionGenerationId"])) in marks], "reasons": ["Executor inventory contradicts previously witnessed rows"]}
        j.contradiction(body, reason=body["reasons"][0], scopes=marks, constraints=[m for m in marks if r.random() < .8])
    return r, j, rows, seq, known


def changed(r, rows):
    """Later facts about the same rows: some ended, and one may differ."""
    rows = [dict(x, state="retired", proof=PROOF) if x["state"] in ("running", "unresolved") and r.random() < .5 else dict(x) for x in rows]
    if r.random() < .3:
        one = r.choice(rows)
        one.update(r.choice([{"state": "running", "proof": None}, {"state": "unresolved", "proof": None}, {"pid": 5, "creationTicks": "11", "jobName": None}, {"scopeKey": "S"}, {"proof": {**PROOF, "kernelEmpty": False}}, {"jobName": None}, {"leaseId": rows[0]["leaseId"]}]))
    return rows


def admitted(name, scope):
    return act("admitLaunch", operationId=uid(name), scopeKey=scope, requestDigest=D1, executorInstanceId=EXEC, openedIncarnation=2)


def random_neighbours(seed):
    r, j, rows, seq, _ = neighbours(seed)
    out, launches = [inventory(rows, seq)], []
    witness = lambda: {"$witness": [seq, list(launches)]}
    for i in range(r.randint(1, 3)):
        if r.random() < .6:
            # A later launch may take the scope of a row that ended.
            at, scope, pid = len(out), r.choice("STUV"), r.choice([None, 5, 9])
            out.append(admitted(f"n{i}", scope))
            if r.random() < .4:
                out.append(inventory(rows, witness()))
            launches.append(at)
            new = item(f"n{i}", 0, r.choice(["running", "retired"]), pid, "11" if pid else None, scope=scope)
            rows = [*rows, {**new, "$if": at, "leaseId": {"$": [at, "receipt", "leaseId"]}, "operationSeq": {"$": [at, "receipt", "operationSeq"]}}]
        rows = changed(r, rows)
        out.append(inventory(rows, witness()))
    return j, out + [ask("projection"), OPEN]


def random_neighbour_pages(seed):
    r, j, rows, seq, known = neighbours(seed, "STUVW", "STUVWXYZ", .03)
    body = json.dumps({**binding(seq, 0, "before"), "revision": 0})
    j.add("inventory_v6_receipts", snapshot_id=uid("before"), binding=body, root_id=ROOT, store_id=STORE, claim_revision=0, phase="abandoned")
    for scope, name in r.sample(known, r.randint(0, len(known))):
        j.add("inventory_v6_quarantine", scope_key=scope, generation_id=uid(name), snapshot_id=uid("before"))
    if r.random() < .5:
        j.inventory([], ident=70)
        for scope, name in r.sample(known, r.randint(0, len(known))):
            j.add("executor_quarantined_scopes", scope_key=scope, execution_generation_id=uid(name), inventory_id=70, created_at=3)
    out = [ask("projection")]
    for i in range(r.randint(1, 3)):
        out += pages(binding(seq, len(rows), f"snap{i}"), rows, len(out), r.randint(1, 4)) + [ask("projection")]
        rows = changed(r, rows)
    return j, out + [OPEN]


for _seed in range(400, 640):
    CASES[f"inventory_neighbours_{_seed}"] = lambda seed=_seed: random_neighbours(seed)
for _seed in range(700, 860):
    CASES[f"paged_neighbours_{_seed}"] = lambda seed=_seed: random_neighbour_pages(seed)


@case
def orphans_with_processes():
    """An ended row without a claim is proven alone, but not beside another row of its process."""
    done = lambda name, seq, pid, ticks, scope, **more: item(name, seq, "retired", pid, ticks, scope=scope, **more)
    alone, out = [done("a", 1, 5, "6", "A"), done("b", 2, 6, "6", "B"), done("c", 3, 5, "7", "C")], []
    twins = [*alone, done("d", 4, 5, "6", "D"), done("e", 5, 6, None, "E")]
    out = [inventory(alone, 3), ask("projection"), inventory(twins, 5), ask("projection"), admitted("n", "A")]
    later = [*twins, {**item("n", 6, "running", 9, "9", scope="A"), "leaseId": {"$": [4, "receipt", "leaseId"]}}]
    return Journal().executor(), [*out, inventory(later, 6), ask("projection"), inventory([*later[:-1], {**later[-1], "pid": 5, "creationTicks": "6", "jobName": job("n", 5)}], 6), inventory(later, 6), ask("projection")]


@case
def evidence_that_lost_members():
    """Damage to accepted evidence never counts as a proof."""
    row = item("a", 1, "retired", 5, "6")
    j = Journal().executor().inventory([row], 1, orphans=[1], ident=1)
    out = []
    for path in ("$.items", "$.provenRetiredOrphanOperationSeqs", "$.rootId", "$.items[0].proof", "$.items[0].state", "$.items[0].pid", "$.items[0].operationSeq"):
        out += [("!sql", f"UPDATE executor_inventory SET evidence=json_remove(evidence,'{path}') WHERE id=1"), inventory([row], 1), inventory([{**row, "scopeKey": "moved"}], 1), ask("projection"), OPEN,
                ("!sql", f"DELETE FROM executor_quarantined_scopes; DELETE FROM executor_contradiction_scopes; DELETE FROM executor_rejected_constraints; DELETE FROM executor_contradictions; DELETE FROM executor_inventory WHERE id>1; UPDATE executor_inventory SET evidence='{json.dumps(evidence_of([row]))}'")]
    return j, out


def evidence_of(rows):
    return {"rootId": ROOT, "rootEpoch": EPOCH, "authorityInstanceId": AUTHORITY, "executorInstanceId": EXEC, "executorStoreId": STORE, "highestAcceptedEpoch": EPOCH, "highestAdmittedOperationSeq": len(rows), "provenRejectedOperationSeqs": [], "provenRetiredOrphanOperationSeqs": [1], "items": rows}


@case
def first_epoch():
    first = lambda **more: ("execution_custody_commit", {"authority": {**AUTH, "rootEpoch": 1}, "action": "reserveEpoch", "highestAcceptedEpoch": 0, **more})
    return Journal(epoch=1), [first(), first(), ("execution_custody_commit", {"authority": {**AUTH, "rootEpoch": 0}, "action": "reserveEpoch", "highestAcceptedEpoch": 0}), ask("projection")]


def lease_history(one, two):
    """Which leases of a launch count as later ones, by the state of the operations that gave them."""
    def run():
        out = []
        j = Journal().executor(witness=0).claim("h", seq=1, state="reconciling", pid=5, ticks="6", jobname=job("h", 5), lease=uid("l1"), oplease=uid("l0"))
        j.op("r1", "h", state=one, seq=2, lease="l1", incarnation=2).op("r2", "h", state=two, seq=3, lease="l2", incarnation=2)
        for old, new in itertools.product(("l0", "l1", "l2", "no"), repeat=2):
            out += [("!sql", "DELETE FROM executor_quarantined_scopes; DELETE FROM executor_inventory; DELETE FROM executor_contradiction_scopes; DELETE FROM executor_rejected_constraints; DELETE FROM executor_contradictions")]
            out += [inventory([item("h", 1, "running", 5, "6", lease=lease)], 3) for lease in (old, new)]
        return j, out
    return run


def lease_pages(one, two):
    """The same for paged inventories, with one launch."""
    def run():
        j = Journal().executor(witness=0).claim("h", seq=1, state="reconciling", pid=5, ticks="6", jobname=job("h", 5), lease=uid("l1"), oplease=uid("l0"))
        j.op("r1", "h", state=one, seq=2, lease="l1", incarnation=2).op("r2", "h", state=two, seq=3, lease="l2", incarnation=2)
        out = []
        for k, (old, new) in enumerate(itertools.product(("l0", "l1", "l2", "no"), repeat=2)):
            out.append(("!sql", "DROP TRIGGER IF EXISTS inventory_v6_evidence_no_delete; DELETE FROM inventory_v6_evidence; DELETE FROM inventory_v6_quarantine; DELETE FROM execution_epochs WHERE 0"))
            for lease in (old, new):
                out += pages(binding(3, 1, f"p{k}{lease}{len(out)}"), [item("h", 1, "running", 5, "6", lease=lease)], len(out))
        return j, out
    return run


for _one in ("prepared", "dispatching", "acknowledged", "ambiguous", "completed", "failed"):
    for _two in ("dispatching", "completed", "failed"):
        CASES[f"paged_leases_{_one}_{_two}"] = lease_pages(_one, _two)
        CASES[f"inventory_leases_{_one}_{_two}"] = lease_history(_one, _two)


@case
def sizes_of_pages():
    """A page may have 262144 bytes as canonical JSON."""
    out = []
    for k, target in enumerate((262143, 262144, 262145)):
        rows = [paged(item(f"i{i}", i + 1, scope=f"{i:03}" + "s" * 197, jobname="j" * 512)) for i in range(128)]
        page = {"ordinal": 0, "afterSeq": 0, "items": rows}
        size = lambda: len(json.dumps(page, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode())
        # A control character takes six bytes, and é takes two.
        wide, rest = divmod(target - size(), 5)
        for row in rows:
            row["jobName"] = "\x01" * min(wide, 500) + "j" * (512 - min(wide, 500))
            wide -= min(wide, 500)
        rows[-1]["jobName"] = "é" * rest + rows[-1]["jobName"][rest:]
        assert size() == target
        b = binding(128, 128, f"big{k}")
        out += [act("beginInventoryV6", binding=b), act("stageInventoryPageV6", binding=b, page=page)]
    return Journal().executor(), out


@case
def refusals_of_started_launches():
    """One trace of a process is enough to know that a launch started."""
    j, out = Journal().executor(witness=0), []
    for i, more in enumerate(({}, {"pid": 5}, {"ticks": "6"}, {"jobname": "pgid"}, {"pid": 5, "ticks": "6"}, {"ticks": "6", "jobname": "x"})):
        for k, action in enumerate(("recordExecutorNotAdmitted", "recordSupervisorNotAttempted")):
            name, seq = f"s{i}{k}", i * 2 + k + 1
            j.claim(name, state="retiring", desired="retire", op="dispatching", seq=seq, **more).retire(name, "dispatching")
            out += [act(action, **outcome(name, evidence={"executorInstanceId": EXEC, "leaseId": uid(f"lease-{name}"), "operationSeq": seq, **PROOF})), ask("claim", executionGenerationId=uid(name))]
    return j, out


@case
def operations_of_other_scopes():
    """A damaged operation that names another scope than its claim settles nothing."""
    j = Journal().executor(witness=0).claim("g", seq=1, state="retiring", desired="retire").retire("g").claim("h", seq=2)
    actions = [act(a, operationId=uid(n), proof=PROOF, evidence=PROOF) for a in ("dispatchRetirement", "completeRetirement", "markRetirementAmbiguous", "completeLaunch", "markLaunchAmbiguous", "observeScopeExit", "markOwnerLost") for n in "gh"]
    out = []
    for sql in ("UPDATE execution_operations SET scope_key='other' WHERE kind='launch'", "UPDATE execution_operations SET scope_key='other'", "UPDATE execution_operations SET scope_key='scope-g'"):
        out += [("!sql", sql), *actions, ask("projection")]
    return j, out


@case
def adoptions_in_every_claim_state():
    out, j = [], Journal().executor(witness=0)
    n = 0
    for claim in ("reconciling", "retiring", "running", "unresolved", "exit_observed", "retired"):
        for desired in ("run", "retire"):
            for state, action in (("ambiguous", "resolveAmbiguousReAdoption"), ("dispatching", "completeReAdoption")):
                name, n = f"q{n}", n + 1
                j.claim(name, state=claim, desired=desired, seq=n, pid=200 + n, ticks="34", jobname=job(name, 200 + n)).op(f"a{name}", name, state=state, seq=100 + n, lease="f" + name, incarnation=2)
                proof = adopted(executionGenerationId=uid(name), leaseId=uid("f" + name), pid=200 + n, jobName=job(name, 200 + n), operationSeq=100 + n)
                out += [act(action, **{**DISPATCH, "operationId": uid(f"a{name}")}, evidence=proof), ask("claim", executionGenerationId=uid(name))]
    return j, out


def older_constraints(version):
    """Limits of rejected rows exist since version 4, and each version checks them when it opens."""
    def run():
        rows = [item("a", 1), item("o", 2, "retired")]
        out = []
        for k, constraints in enumerate(([], [("scope-a", "a")], [("scope-a", "a"), ("scope-o", "o")], [("other", "a")], [("scope-a", "nobody")])):
            j = Journal(version).executor(witness=2).claim("a", seq=1).contradiction(rejected_body(rows, reasons=["Executor inventory contradicts previously witnessed rows"]), reason="Executor inventory contradicts previously witnessed rows", scopes=[("scope-a", "a"), ("scope-o", "o")], constraints=constraints)
            out.append(j)
        return out
    return run


for _version in (4, 5, 6, 7):
    for _k in range(5):
        CASES[f"open_constraints_{_version}_{_k}"] = lambda v=_version, k=_k: (older_constraints(v)()[k], [OPEN, ("execution_custody_read", {"authority": {"$": [0]}, "query": "projection"})])


@case
def leases_that_moved_to_another_launch():
    """The first launch gave up a lease that another one holds now. Old evidence about that lease keeps the new holder open."""
    j = Journal().executor(witness=1).claim("x", seq=1, lease=uid("two"), oplease=uid("one")).op("r", "x", state="completed", seq=2, lease="two", incarnation=2).claim("c", seq=3, lease=uid("one"))
    j.inventory([item("x", 1, lease="one")], 1)
    rows = [item("x", 1, lease="two"), item("c", 3, "retired", lease="one")]
    return j, [inventory(rows, 3), ask("projection"), ask("claim", executionGenerationId=uid("c"))]


@case
def two_live_launches_of_one_scope():
    """A damaged journal without its index can hold them. The end of one is no proof for the other."""
    j = Journal().executor().sql("DROP INDEX execution_claims_live_scope").claim("a", seq=1, scope="S").claim("b", seq=2, scope="S")
    return j, [inventory([item("a", 1, "retired", scope="S"), item("b", 2, "retired", scope="S")], 2)]


@case
def two_launch_operations_of_one_claim():
    """A damaged journal without its index can hold them. An ended row with the number or the id of the older one is no free orphan."""
    j = Journal().executor().sql("DROP INDEX execution_operations_launch").claim("a", seq=1).op("again", "a", kind="launch", state="completed", seq=2, lease="lease-a", ident=uid("again"))
    now = {**item("a", 2), "operationId": uid("again")}
    return j, [inventory([item("x", 1, "retired"), now], 2), ask("projection")]


@case
def pages_beside_later_operations():
    """Only operations up to the witness have to be in the inventory."""
    j = Journal().executor().claim("a", seq=1).claim("later", seq=2).claim("none", state="prepared")
    return j, [*pages(binding(1, 1, "p0"), [item("a", 1)]), ask("projection")]


def overlap(name, prepare, rows):
    CASES[f"pages_overlap_{name}"] = lambda: (prepare(Journal().executor(witness=0).claim("a", seq=1)), pages(binding(max(x["operationSeq"] for x in rows), len(rows), "p"), rows))


# An operation of launch a has the id of the row x, or its lease, or its number.
overlap("id", lambda j: j.op("r", "a", state="completed", seq=2, lease="l2", incarnation=2, ident=uid("x")), [item("a", 1), item("x", 3)])
overlap("lease", lambda j: j.op("r", "a", state="completed", seq=2, lease="l2", incarnation=2), [item("a", 1), item("x", 3, lease="l2")])
overlap("number", lambda j: j, [item("x", 1)])
overlap("nothing", lambda j: j.op("r", "a", state="completed", seq=2, lease="l2", incarnation=2), [item("a", 1), item("x", 3)])


def migrated(name, row, who, prepare=lambda j: j):
    """Version 4 decides which limits of a rejected inventory still count. `who` is the name behind the row."""
    def run():
        j = Journal(3).executor(witness=9).claim("a", seq=1, pid=9, ticks="9", jobname=job("a", 9))
        return prepare(j).contradiction(rejected_body([row]), scopes=[(row["scopeKey"], who)]), [OPEN]
    CASES[f"migrated_{name}"] = run


migrated("number_of_a_claim", item("z", 1), "z")
migrated("id_of_a_claim", {**item("z", 4), "operationId": uid("a")}, "z")
migrated("free_row", item("z", 4), "z")

ENDED = item("o", 5, "retired", 5, "7")
ATTESTED = lambda row, path=None: lambda j: j.inventory([row], 5, orphans=[5], ident=1).sql(f"UPDATE executor_inventory SET evidence=json_remove(evidence,'{path}')" if path else "SELECT 1").inventory([row], 5, ident=2)
migrated("proof_without_items", ENDED, "o", ATTESTED(ENDED, "$.items"))
for _name, _change in (("same", {}), ("no_pid", {"pid": None}), ("no_ticks", {"creationTicks": None}), ("no_job", {"jobName": None}), ("other_pid", {"pid": 6}), ("other_ticks", {"creationTicks": "8"}), ("other_job", {"jobName": "x"}), ("nothing", {"pid": None, "creationTicks": None, "jobName": None})):
    migrated(f"proof_{_name}", {**ENDED, **_change}, "o", ATTESTED(ENDED))


@case
def operations_of_another_root():
    """A claim that names a root other than the journal's settles nothing."""
    j = Journal().executor().claim("g", seq=1, state="retiring", desired="retire").retire("g").claim("h", seq=2)
    actions = [act(a, operationId=uid(n), proof=PROOF, evidence=PROOF) for a in ("dispatchRetirement", "completeRetirement", "markRetirementAmbiguous", "completeLaunch", "markLaunchAmbiguous", "observeScopeExit", "markOwnerLost") for n in ("g", "h", "nobody")]
    out = []
    for sql in (f"UPDATE execution_claims SET root_id='{uid('elsewhere')}'", f"UPDATE execution_claims SET root_id='{ROOT}'; UPDATE execution_operations SET scope_key='other'", "UPDATE execution_operations SET scope_key=(SELECT scope_key FROM execution_claims c WHERE c.execution_generation_id=execution_operations.execution_generation_id)"):
        out += [("!sql", "PRAGMA foreign_keys=OFF; " + sql), *actions]
    return j, out


@case
def wsl_rows_that_refuse_a_change():
    """A scope counts as changed only when its row was."""
    j = Journal().claim("g", state="running", executor=None, kind="wslexec-v2", distro="Ubuntu", seq=1)
    ask_ = act("wslInventory", rootId=ROOT, distro="Ubuntu", daemonInstanceId="daemon", items=[wsl_item("g")])
    return j, [("!sql", "CREATE TRIGGER stop BEFORE UPDATE ON execution_claims BEGIN SELECT RAISE(IGNORE); END"), ask_, ("!sql", "DROP TRIGGER stop"), ask_]


# Windows has no pipes in folders, and links need a privilege there.
POSIX_ONLY = {"open_path_forms", "open_refuses_dangling_link", "open_refuses_link_to_journal", "open_refuses_pipe"}


def run(rust, blood, folder):
    """Every case in both server modes: {case: requests compared}. Raises when anything differs."""
    if os.name == "nt":
        # A start takes long there, and these are almost 4,000 of them. The other systems run both modes.
        return hostdb_run.run(__name__, COMPARE, rust, blood, folder, modes=("--batch",), skip=POSIX_ONLY)
    return hostdb_run.run(__name__, COMPARE, rust, blood, folder)


# --- The unit tests of the Rust writer. A managed session has no storage op, so Blood tests cover it.

_c = "writer/custody"
RUST_TESTS = {
    f"{_c}.rs::zero_process_group_is_only_valid_without_a_pid": ["job_names"],
    f"{_c}.rs::upgrades_each_revision_and_preserves_root_authority": [f"open_version_{v}" for v in range(8)],
    f"{_c}.rs::refuses_redirected_journals": ["open_parameters", "open_refuses_dangling_link", "open_refuses_link_to_journal"],
    f"{_c}.rs::recovery_reads_are_authority_fenced_and_match_latest_binding": ["reads", "authority_checks"],
    f"{_c}/evidence.rs::returns_null_for_missing_operation_and_exact_not_admitted_evidence": ["reads"],
    f"{_c}/evidence.rs::legacy_unverified_retirement_is_reported_as_quarantined_without_outcome": ["reads"],
    f"{_c}/projection.rs::projection_tracks_active_quarantined_and_global_state": ["reads_with_global_contradiction", "blood:a managed session answers which scopes are clear"],
    f"{_c}/projection.rs::commit_returns_receipt_and_projection_from_the_same_mutation": ["wsl_claims"],
    f"{_c}/provision.rs::credentials_are_immutable_and_epoch_fences_old_controllers": ["provisioning", "epoch_reservation"],
    f"{_c}/inventory_v6.rs::fresh_authority_retires_only_unreferenced_older_staging": ["paged_replaces_stale_attempts"],
    f"{_c}/inventory_v6.rs::pages_are_ordered_idempotent_and_fenced_before_activation": ["paged_flow", "paged_requests"],
    f"{_c}/inventory_v6.rs::claim_changes_invalidate_prepared_receipt_and_missing_proof_is_rejected": ["paged_requests", "paged_replaces_stale_attempts"],
    f"{_c}/inventory_v6.rs::migrated_launch_and_readoption_require_current_activated_receipt": ["paged_flow"],
    f"{_c}/managed_session.rs::orphan_retirement_requires_exact_active_evidence_and_preserves_quarantine": ["blood:an orphan retires only with exact active evidence"],
    f"{_c}/managed_session.rs::managed_scope_clearance_requires_no_live_or_unproven_claims": ["blood:a managed session answers which scopes are clear"],
    f"{_c}/managed_session.rs::managed_start_commits_identity_and_launch_together": ["blood:identity and start of a launch commit together"],
    f"{_c}/managed_session.rs::managed_retirement_index_tracks_mutations_and_rollbacks": ["blood:the retirement index follows changes and rollbacks"],
    f"{_c}/managed_session.rs::managed_session_preserves_authority_and_public_commit": ["blood:a managed session keeps the authority rules"],
    f"{_c}/managed_session.rs::managed_session_refuses_replaced_file": ["blood:a managed session refuses a replaced file on macOS", "blood:a managed session refuses a replaced file on Linux"],
    # rest-1, fixed in both writers.
    f"{_c}/managed_session.rs::managed_session_accepts_repeated_inventories": ["blood:a managed session accepts repeated inventories"],
}

# One change of the Blood source that each of these cases noticed.
MUTATIONS = {
    "adoption_flow": "adoption.blood: a branch is gone: if !one_of(entry.operation, ['dispatching', 'acknowledged']) || entry.claim != 'reconcilin",
    "adoption_requests": "adoption.blood: a branch is gone: if !valid { fail hostdb.failed('Re-adoption does not match the reconciling claim') }",
    "adoption_resolution": "adoption.blood: == became != in: entry.operation == 'ambiguous' && (entry.claim == 'reconciling' || (entry.claim == 'retiri",
    "adoption_resolution_while_retiring": "adoption.blood: == became != in: entry.operation == 'ambiguous' && (entry.claim == 'reconciling' || (entry.claim == 'retiri",
    "evidence_accepted_negative": 'validation.blood: || became && in: || !is_canonical(one.store) || highest < 0 || highest > std.num.min(one.epoch, MAX_SAFE) |',
    "evidence_claim_process": "validation.blood: =? became <>? in: JOIN execution_operations o USING(execution_generation_id) WHERE o.kind='launch' AND c.sco",
    "executor_epochs": "executors.blood: =? became <>? in: let _ = db.run(r#'UPDATE executor_instances SET root_epoch=?1,highest_accepted_epoch=?1,up",
    "executor_registration": "executors.blood: || became && in: || (old_ticks is .Some(_) && peek(old_ticks) != peek(x.ticks)) { return .Some('Executor in",
    "executor_registration_first": "executors.blood: =? became <>? in: if key is .Some(_) { let _ = db.run('DELETE FROM executor_provisions WHERE executor_instan",
    "inventory_random_0": 'inventory_checks.blood: && became || in: if matched is .Some(k) { if is_lease_kept(inventory, generation_of(old), old, items[k]) &&',
    "inventory_random_11": "inventory_checks.blood: ! became  in: if !is_blank(claim, 'executorInstanceId') && !is_blank(item, 'jobName')",
    "inventory_random_13": "inventory_checks.blood: == became != in: equal(item, launch, 'operationId') && sequence_of(item) == sequence_of(launch) && (equal(i",
    "inventory_random_27": "inventory_checks.blood: || became && in: || !equal_as(item, 'operationId', item, 'executionGenerationId') || !is_job_of(root, gener",
    "inventory_random_28": "inventory_accept.blood: && became || in: for key in ['pid', 'creationTicks', 'jobName'] { if !is_blank(old, key) && !equal(old, ite",
    "inventory_random_3": 'claims.blood: AND became OR in: AND c.root_epoch IS NOT NULL AND c.scope_key=?2 AND c.lease_id=?3 AND c.os_pid IS ?4 AND c',
    "inventory_random_83": 'inventory.blood: || became && in: if !is_launch && (sequence_of(operation) == 0 || sequence_of(operation) > witness) { conti',
    "inventory_random_9": "inventory_checks.blood: || became && in: if !is_blank(item, 'pid') || !is_blank(item, 'creationTicks') || !is_blank(item, 'proof')",
    "inventory_requests": "inventory_input.blood: a branch is gone: if !one_of(state, ['starting', 'running', 'orphaned', 'exited', 'retiring', 'retired', 'un",
    "inventory_settles_claims": "inventory_history.blood: && became || in: for key in ['pid', 'creationTicks', 'jobName'] { if !is_blank(claim, key) && !equal(claim,",
    "launch_identity": "launch.blood: IN ('prepared', became IN ('x', in: WHERE execution_generation_id=?5 AND executor_instance_id=?6 AND lease_id=?7 AND state NOT",
    "launches": 'launch.blood: AND became OR in: AND o.request_digest=?4 AND c.launch_digest=?4 AND c.executor_kind IS ?5 AND c.wsl_distro ',
    "open_new": 'fields.blood: >= became > in: let hex = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)',
    "open_parameters": 'files.blood: && became || in: pub fn is_same_file(a: std.sys.Stat, b: std.sys.Stat) -> bool { a.dev == b.dev && a.inode ',
    "open_quarantines_conflicts": "quarantine.blood: == became != in: if parts.0 == '0' { return pid is .None }",
    "open_refuses_authority_epoch": "validation.blood: AND became OR in: WHERE a.id=1 AND a.root_epoch=(SELECT MAX(root_epoch) FROM execution_epochs)'#, [])? { fai",
    "open_version_3_constraints": "rejected.blood: ! became  in: if !all_equal(row, item, ['executionGenerationId', 'operationId', 'operationSeq', 'scopeKe",
    "outcome_identity": "outcome.blood: a branch is gone: if !evidence.is_true('launchEffectsFenced') { fail hostdb.failed('Launch effects must be f",
    "outcomes": "outcome.blood: ! became  in: if !one_of(launch.state, ['dispatching', 'acknowledged', 'ambiguous', 'rejected']) || laun",
    "paged_adoption_rows": "paged_checks.blood: AND became OR in: AND b.kind='re-adopt' AND b.state IN ('dispatching','acknowledged','ambiguous','completed'",
    "paged_damaged_claims": 'paged_checks.blood: true became false in: true',
    "paged_flow": "paged.blood: =? became <>? in: if !holds(db, 'SELECT EXISTS(SELECT 1 FROM inventory_v6_migrations WHERE root_id=?1)', [.T",
    "paged_never_attempted": "paged_checks.blood: a branch is gone: if rows.text(4)? != 'rejected' || !is_same(rows.text_opt(5)?, NOT_ATTEMPTED) || !is_proven",
    "paged_overlaps": 'paged_checks.blood: OR became AND in: UNION SELECT execution_generation_id FROM execution_operations WHERE operation_seq=?2 OR o',
    "paged_random_206": "paged_publish.blood: ! became  in: if !historical && !item.is_text('state', 'not-admitted') { quarantine_item(db, scope, gene",
    "paged_random_258": "paged_checks.blood: || became && in: if held.int_at('pid') != rows.int_opt(9)? || held.str_at('creationTicks') != peek(ticks) |",
    "paged_replaces_stale_attempts": "paged.blood: =? became <>? in: WHERE r.root_id=?1 AND r.store_id=?2 AND r.phase IN ('staging','prepared','fenced')",
    "paged_requests": "paged.blood: a branch is gone: if !b.is_text('executorStoreId', rows.text(0)?) || !b.is_text('migrationId', rows.text(1)?",
    "provisioning": "provision.blood: && became || in: endpoint == pipe || (endpoint.starts_with('/') && endpoint.ends_with('.sock') && endpoint.",
    "reads": "evidence.blood: || became && in: if bound && (is_blank(row, 'operationSeq') || is_blank(row, 'claimLeaseId') || is_blank(ro",
    "retirements": "retirement.blood: =? became <>? in: let _ = db.run('UPDATE execution_operations SET outcome=?1 WHERE operation_id=?2', [.Text(",
    "wsl_adoption": "wsl_adoption.blood: || became && in: if !one_of(state, ['reconciling', 'dispatching']) || lease is .None || is_quarantined(db, ",
    "wsl_inventory": "wsl_inventory.blood: =? became <>? in: let _ = db.run_cached(r#'UPDATE execution_operations SET state='completed',outcome='wslexe",
    "wsl_inventory_requests": 'wsl_inventory.blood: || became && in: if daemon.is_empty() || hostdb.js_len(daemon) > 256 { fail hostdb.failed(BAD_SOURCE) }',
}
