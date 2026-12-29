"""Requests for hostdb-writer/schedules, and the unit tests of the Rust writer that they stand for."""
import functools
import itertools
from pathlib import Path
import sqlite3
import threading
import time

import hostdb_run
from hostdb_fixtures import AT, BIG, BINDING, Cases, NEWER, dump_json, empty, item, project, store, thread
from hostdb_run import Talk
from hostdb_writes_lab import WRONG, compare as COMPARE, variants
from lab import require

LATER, LAST = "2026-02-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z"
UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
CASES = case = Cases()


def base(more=None):
    def fill(insert, db):
        project(insert, "p1")
        project(insert, "p2", sort_order=1)
        for id, row in (("t1", {}), ("t2", {"project_id": "p2", "worktree_path": "/w", "agent_instance_id": "i", "presentation_mode": "gui"}), ("t3", {})):
            thread(insert, id, **row)
        if more:
            more(insert, db)
    return store(fill)


@functools.cache
def unguarded():
    """Drop the triggers of threads and projects, so that damaged rows can exist. The writer checks them when it starts."""
    db = sqlite3.connect(":memory:")
    db.deserialize(empty())
    names = [name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('threads','projects')")]
    db.close()
    return "!sql", "; ".join(f'DROP TRIGGER "{name}"' for name in names)


def without(v, key):
    return {k: x for k, x in v.items() if k != key}


# --- Schedules

TASK = {"id": "s", "name": "Ünï 😀", "prompt": "Run", "agentKind": "codex", "config": {"model": "m", "n": 1.0}, "recurrence": {"kind": "interval", "everyMinutes": 60}, "enabled": True, "projectId": "p1", "nextRunAt": AT,
        "lastRunAt": AT, "lastCompletedAt": AT, "lastStatus": "never", "lastResult": "r", "lastError": "e", "createdAt": AT, "updatedAt": AT, "automation": {"version": 1, "x": 1e-7}, "iterationCount": 3, "repositories": [{"id": "r"}]}
SCHEDULES = ("read_schedules", {})
RUNS = ("read_automations_snapshot", {"filter": "all", "limit": 100})


def task(**more):
    return {**TASK, **more}


def put(**more):
    return "upsert_schedule", {"task": task(**more)}


@case
def schedule_fields():
    out = [*variants("upsert_schedule", {"task": TASK}), ("upsert_schedule", TASK), ("upsert_schedule", {**TASK, "task": None}), SCHEDULES]
    for key in TASK:
        out += [("upsert_schedule", {"task": without(TASK, key)}), SCHEDULES, ("upsert_schedule", {"task": without(task(id="fresh"), key)})]
        for bad in (*WRONG, 0, 1, -3, 1.0, BIG, 2**64 - 1, [1.5], {"a": None}, False):
            out += [put(**{key: bad}), SCHEDULES, ("read_schedule_timer", {})]
    return base(), out


@case
def reviewed_schedules():
    def reviewed(expected, **more):
        return "upsert_schedule_reviewed", {"task": task(**more), "expectedConfig": expected}
    raw = dump_json(TASK["config"])
    out = variants("upsert_schedule_reviewed", {"task": TASK, "expectedConfig": None}) + [("upsert_schedule_reviewed", {**TASK, "expectedConfig": None})]
    out += [reviewed(None), reviewed(raw), reviewed('{"model":"m","n":1}'), reviewed('{"model":"m","n":1.0}'), reviewed(raw, name="again"), reviewed("{}"), reviewed(None, id="new"), reviewed(None, id="new"), reviewed("", id="none"), SCHEDULES]
    out += [("!sql", "UPDATE scheduled_tasks SET config='unsupported'"), reviewed(raw), reviewed(None), reviewed("unsupported"), ("!sql", "DELETE FROM scheduled_tasks"), reviewed(raw), reviewed(None), SCHEDULES]
    out += [("!sql", "UPDATE scheduled_tasks SET config=X'ff'"), reviewed(None), put(), ("!sql", "UPDATE scheduled_tasks SET config=5"), reviewed("5"), reviewed("{}", prompt=None)]
    return base(), out


@case
def newer_selections():
    def more(insert, db):
        for id, config in (("f", {"selectionBinding": NEWER}), ("k", {"selectionBinding": BINDING}), ("n", {"selectionBinding": None})):
            insert("scheduled_tasks", id=id, name="n", prompt="p", agent_kind="a", config=dump_json(config), recurrence="{}", created_at=AT, updated_at=AT)
        insert("scheduled_tasks", id="bad", name="n", prompt="p", agent_kind="a", config="{broken", recurrence="{}", created_at=AT, updated_at=AT)
        for n, config in ((1, dump_json({"selectionBinding": NEWER})), (2, dump_json({"selectionBinding": BINDING})), (3, "{broken"), (0, dump_json({"selectionBinding": NEWER})), (4, None)):
            insert("pr_watches", project_id="p1", pr_number=n, head_branch="h", config=config)
    out = [put(id=id) for id in "fkn"] + [put(id="bad"), ("upsert_schedule_reviewed", {"task": task(id="f"), "expectedConfig": dump_json({"selectionBinding": NEWER})})]
    out += [("upsert_schedule_reviewed", {"task": task(id="k", config={"selectionBinding": NEWER}), "expectedConfig": dump_json(TASK["config"])}), put(id="k")]
    out += [("upsert_pr_watch", {"watch": {**WATCH, "prNumber": n}}) for n in (0, 1, 2, 3, 4)] + [("upsert_pr_watch", {"watch": without(WATCH, "prNumber")}), WATCHES, ("read_schedule_timer", {})]
    return base(more), out


@case
def schedule_ids():
    def more(insert, db):
        db.execute("PRAGMA foreign_keys=OFF")
        for id in (f"sched_{UUID}", f"sched_{UUID[:-1]}b", UUID[:-1] + "b", "sched_short", f"SCHED_{UUID}", f"sched_{UUID}x", "sched_😀aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"):
            insert("scheduled_tasks", id=id, name="n", prompt="p", agent_kind="a", config="{}", recurrence="{}", created_at=AT, updated_at=AT)
            insert("scheduled_task_runs", id="r-" + id, schedule_id=id, thread_id="t1", started_at=AT, status="failed")
    # Two schedules would get one id, so nothing changes until one is gone.
    return base(more), [("normalize_schedule_ids", {}), SCHEDULES, ("!sql", f"DELETE FROM scheduled_tasks WHERE id='{UUID[:-1]}b'"), ("normalize_schedule_ids", None), SCHEDULES, ("normalize_schedule_ids", {}), RUNS]


@case
def schedule_patches():
    fields = ("iterationCount", "enabled", "nextRunAt", "lastRunAt", "lastCompletedAt", "lastStatus", "lastResult", "lastError")
    patch = lambda changes, **more: ("patch_schedule_runtime", {"id": "s", "patch": {"updatedAt": LATER, **changes}, **more})
    out = [put(), put(id="other"), *variants("patch_schedule_runtime", {"id": "s", "patch": {"updatedAt": LATER}}), ("patch_schedule_runtime", {"id": "s", "updatedAt": LAST, "lastError": "flat"}),
           ("patch_schedule_runtime", {"scheduleId": "s", "patch": {"updatedAt": AT, "lastStatus": "running"}}), ("patch_schedule_runtime", {"id": 5, "scheduleId": "s", "patch": {"updatedAt": AT}}), patch({}, id="none"), patch({}, id=None)]
    for field in fields:
        for value in (*WRONG, 0, 1, -1, 1.0, "x", BIG, 2**64 - 1, [1.0, "a"], {"b": 1e21}, False):
            out += [patch({field: value}), ("read_schedule_timer", {})]
    out += [patch({"updatedAt": bad}) for bad in WRONG] + [patch({"name": "kept", "config": {}}), patch({f: "all" for f in fields[2:]}), SCHEDULES]
    return base(), out


@case
def guarded_patches():
    def guarded(expected, changes=None, **more):
        return "patch_schedule_runtime", {"id": "s", "expected": expected, "patch": {"updatedAt": AT, **(changes or {})}, **more}
    good = {"nextRunAt": AT, "enabled": True, "updatedAt": AT}
    out = [put(), guarded(good), guarded(good, {"lastError": "x"}), guarded({**good, "enabled": False}, {"lastError": "no"}), guarded({**good, "nextRunAt": LATER}, {"lastError": "no"}), guarded({**good, "updatedAt": LATER}, {"lastError": "no"}), guarded(good, id="none")]
    out += [guarded(bad, {"lastError": "no"}) for bad in WRONG]
    for key in good:
        out += [guarded(without(good, key), {"lastError": "no"})] + [guarded({**good, key: bad}, {"lastError": "no"}) for bad in (*WRONG, 1, 0)]
    out += [SCHEDULES, guarded(good, {"nextRunAt": None}), guarded(good, {"nextRunAt": LATER}), guarded({**good, "nextRunAt": None}, {"nextRunAt": LATER, "enabled": False}), guarded({**good, "nextRunAt": LATER}), guarded({**good, "nextRunAt": LATER, "enabled": False}, {"updatedAt": LATER}), SCHEDULES]
    out += [("!sql", "CREATE TRIGGER t BEFORE UPDATE ON scheduled_tasks BEGIN SELECT RAISE(IGNORE); END"), guarded({"nextRunAt": LATER, "enabled": False, "updatedAt": LATER})]
    return base(), out


@case
def timer_changes():
    change = lambda op, params: ("change_schedule_timer", {"op": op, "params": params})
    new = {"task": TASK, "expectedConfig": None}
    out = [*variants("change_schedule_timer", {"op": "upsert_schedule_reviewed", "params": new}), change("upsert_schedule_reviewed", {**new, "expectedConfig": dump_json(TASK["config"])})]
    out += [change("patch_schedule_runtime", {"id": "s", "patch": {"updatedAt": LATER, "nextRunAt": None}}), change("patch_schedule_runtime", {"id": "s", "expected": {"nextRunAt": AT, "enabled": True, "updatedAt": AT}, "patch": {"updatedAt": LAST}}),
            change("patch_schedule_runtime", {"id": "none", "patch": {"updatedAt": LATER}}), change("patch_schedule_runtime", {"scheduleId": "s", "patch": {"updatedAt": LATER}}), change("patch_schedule_runtime", {"id": "s"})]
    out += [change("upsert_schedule", {"task": TASK}), change("delete_schedule", {"id": 5}), change("delete_schedule", {"id": "none"}), change("delete_schedule", {"id": "s"}), change("delete_schedule", {"id": "s"}), change("delete_schedule", None)]
    out += [change("upsert_schedule_reviewed", new), ("!sql", "UPDATE scheduled_tasks SET recurrence='broken'"), change("patch_schedule_runtime", {"id": "s", "patch": {"updatedAt": LAST}}), ("!look", "SELECT updated_at FROM scheduled_tasks")]
    return base(), out


@case
def admissions():
    ask = lambda **more: ("admit_schedule_execution", {"task": {"$": [2, 0]}, **more})
    out = [put(automation=None, repositories=None), ("read_schedule_timer", {}), SCHEDULES, ask(scheduledFor=AT), ask(), ("patch_schedule_runtime", {"id": "s", "patch": {"nextRunAt": LATER, "updatedAt": AT}}), ask(scheduledFor=AT), ask(scheduledFor=LATER),
           ("patch_schedule_runtime", {"id": "s", "patch": {"enabled": False, "nextRunAt": AT, "updatedAt": AT}}), ask(scheduledFor=AT), ask(), ("delete_schedule", {"id": "s"}), ask()]
    return base(), out


# --- Runs

RUN = {"id": "r", "scheduleId": "s", "threadId": "t1", "scheduledFor": AT, "trigger": "manual", "attempt": 2, "iteration": 5, "startedAt": LATER, "completedAt": LAST, "status": "failed", "summary": "Ünï", "error": "e",
       "result": {"outcome": "needs-attention", "unread": True, "archivedAt": None, "stopReason": "runtime-error", "changedFiles": ["a"], "n": 1.0}, "automationSnapshot": {"version": 1, "y": 2.0}}


def ran(id, **more):
    return "insert_schedule_run", {"run": {**RUN, "id": id, **more}}


def run_of(id):
    return "read_schedule_run", {"id": id}


@case
def run_fields():
    out = [put(), *variants("insert_schedule_run", {"run": RUN}), ran("r"), ("insert_schedule_run", {**RUN, "id": "flat"}), ran("lost", scheduleId="none"), ran("none", threadId="")]
    n = itertools.count()
    for key in without(RUN, "id"):
        id = f"w{next(n)}"
        out += [("insert_schedule_run", {"run": without({**RUN, "id": id}, key)}), run_of(id)]
        for bad in (*WRONG, 0, 1, BIG, 2**64 - 1, [1.0], {"unread": 1}, {"unread": True, "archivedAt": 5}, {"unread": False, "archivedAt": "then", "stopReason": "x"}):
            id = f"w{next(n)}"
            out += [ran(id, **{key: bad}), run_of(id)]
    return base(), [*out, RUNS]


@case
def pruning():
    quiet = {"result": None, "status": "succeeded"}
    out = [put(), put(id="other")] + [ran(f"o{i}", scheduleId="other", threadId="t3", **quiet) for i in range(3)]
    out += [ran("waits", status="waiting-for-approval", result=None, startedAt="2020"), ran("runs", status="running", result=None, startedAt="2020"), ran("unread", startedAt="2020"), ran("retries", startedAt="2020", result={"unread": False, "stopReason": "retry-pending"}),
            ran("old", startedAt="2020", threadId="t2", result={"unread": False, "stopReason": "done"})]
    out += [ran(f"q{i:02}", startedAt=str(2021 + i // 3), **quiet) for i in range(24)] + [RUNS]
    # Rows with equal times leave in the order of their insertion.
    out += [ran(f"e{i:02}", startedAt="2030", threadId=f"x{i}", **quiet) for i in range(23)] + [("read_schedule_runs", {"scheduleId": "s", "limit": 100}), ("read_schedule_runs", {"scheduleId": "other"})]
    out += [("!sql", "CREATE TRIGGER block BEFORE DELETE ON scheduled_task_runs BEGIN SELECT RAISE(ABORT,'refused'); END"), ran("new", startedAt="2031", threadId="y", **quiet), run_of("new"), ("!sql", "DROP TRIGGER block")]
    out += [("!sql", "UPDATE scheduled_task_runs SET result='broken' WHERE id='e22'"), ran("after", startedAt="2032", threadId="z", **quiet), run_of("after")]
    return base(lambda insert, db: insert("memory_thread_state", thread_id="t2", mode="learn", last_item_position=4, updated_at=AT)), out


@case
def run_updates():
    update = lambda patch, **more: ("update_schedule_run", {"id": "r", "patch": patch, **more})
    out = [put(), ran("r"), ran("other"), *variants("update_schedule_run", {"id": "r", "patch": {"summary": "s"}}), ("update_schedule_run", {"id": "r", "summary": "flat", "error": None}), update({}), update({}, id="none"), update({"error": "x"}, id="none"), update({"startedAt": "no"})]
    for field in ("completedAt", "status", "summary", "error", "attempt", "iteration", "result"):
        for value in (*WRONG, 0, 1, BIG, 2**64 - 1, [1.0], {"unread": True}, {"unread": 1, "archivedAt": {"a": 1.0}}, {"outcome": "x", "unread": False, "archivedAt": "then"}, False):
            out += [update({field: value}), ("!look", "SELECT * FROM scheduled_task_runs WHERE id='r'"), run_of("r")]
    out += [update({"completedAt": LAST, "status": "succeeded", "summary": "s", "error": None, "attempt": 9, "iteration": 8, "result": RUN["result"]}), RUNS]
    out += [("!sql", "CREATE TRIGGER t BEFORE UPDATE ON scheduled_task_runs BEGIN SELECT RAISE(IGNORE); END"), update({"summary": "lost"})]
    return base(), out


@case
def inbox_pages():
    find = lambda op="read_automations_snapshot", **more: (op, {"filter": "all", **more})
    tie = {"startedAt": "2026", "summary": "Ｃａｆｅ́ ﬁle", "result": {"unread": True, "archivedAt": None, "stopReason": "runtime-error", "changedFiles": ["partial"]}}
    out = [put(), *(ran(id, **tie) for id in "abc"), find(filter="unread", search="CAFÉ FILE", limit=1), find("read_schedule_inbox", cursor="2026|c", search="café"), find("read_schedule_inbox", limit=101), ("update_schedule_run_state", {"id": "b", "archived": True, "unread": True, "archivedAt": "today"}), find(filter="archived"), find()]
    return base(), out


@case
def run_states():
    state = lambda id="r", **more: ("update_schedule_run_state", {"id": id, **more})
    out = [put(), ran("r"), ran("plain", result=None), ran("clean", result=None, error=None, status="succeeded"), ran("empty", result=None, error=""), ran("old", result={"unread": True, "changedFiles": ["a", 5], "stopReason": "s"}), ran("active", result={"unread": True}, status="running")]
    out += [*variants("update_schedule_run_state", {"id": "r", "archived": True, "unread": True, "archivedAt": "today"}), state(), state(unread=None), state("none", unread=True)]
    for id in ("r", "plain", "clean", "empty", "old", "active"):
        for more in ({"unread": True}, {"unread": False}, {"archived": True}, {"archived": True, "unread": True, "archivedAt": "today"}, {"archived": True, "archivedAt": 5}, {"archived": False}, {"archived": False, "unread": True}, {"archived": False, "archivedAt": "x"}):
            out += [state(id, **more), run_of(id)]
    broken = """UPDATE scheduled_task_runs SET result='broken' WHERE id='r'; UPDATE scheduled_task_runs SET result=X'ff' WHERE id='plain'; UPDATE scheduled_task_runs SET result='[]' WHERE id='old'; UPDATE scheduled_task_runs SET unread=X'00' WHERE id='active';
        CREATE TRIGGER reject AFTER UPDATE ON scheduled_task_runs WHEN NEW.id='clean' BEGIN UPDATE scheduled_task_runs SET result='bad' WHERE id='clean'; END;
        CREATE TRIGGER ignore BEFORE UPDATE ON scheduled_task_runs WHEN NEW.id='empty' BEGIN SELECT RAISE(IGNORE); END"""
    out += [("!sql", broken)] + [state(id, unread=False) for id in ("r", "plain", "old", "active", "clean", "empty")] + [run_of("clean"), run_of("empty")]
    out += [("!sql", "DROP TRIGGER reject; CREATE TRIGGER gone AFTER UPDATE ON scheduled_task_runs WHEN NEW.id='clean' BEGIN DELETE FROM scheduled_task_runs WHERE id='clean'; END"), state("clean", unread=True), run_of("clean")]
    return base(), out


PHASES = ("retry-pending", "retry-attempt", "retry-cancelled")


@case
def retries():
    move = lambda id, phase: ("transition_schedule_retry", {"id": id, "phase": phase})
    out = [put(), *variants("transition_schedule_retry", {"id": "none", "phase": "retry-pending"})]
    n = itertools.count()
    for path in (p for k in (1, 2, 3) for p in itertools.product(PHASES, repeat=k)):
        id = f"m{next(n)}"
        out += [ran(id)] + [x for phase in path for x in (move(id, phase), run_of(id))]
    for i, (status, result) in enumerate(itertools.product(("failed", "succeeded", "running", "interrupted"), (None, {}, {"unread": True}, {"outcome": "x"}, {"outcome": "x", "stopReason": 5}, {"outcome": "x", "stopReason": "retry-pending"}))):
        out += [ran(f"s{i}", status=status, result=result)] + [x for phase in ("bad", "", "retry-attempt", "retry-pending") for x in (move(f"s{i}", phase), run_of(f"s{i}"))]
    return base(), out


@case
def interruptions():
    out = [put(), put(id="other"), *variants("interrupt_schedule_runs", {"scheduleId": "s", "completedAt": LAST}), ran("runs", status="running", summary="Ünï 😀"), ran("waits", status="waiting-for-approval", summary=None, result=None), ran("failed"),
           ran("retries", result={"outcome": "x", "stopReason": "retry-pending", "archivedAt": "then"}), ran("far", scheduleId="other", status="running"), ("interrupt_schedule_runs", {"scheduleId": "s", "completedAt": LAST}), RUNS,
           ("transition_schedule_retry", {"id": "retries", "phase": "retry-attempt"}), ran("later", status="running"), ("!sql", "UPDATE scheduled_task_runs SET result='broken' WHERE id='failed'"), ("interrupt_schedule_runs", {"scheduleId": "s", "completedAt": LAST}),
           ("!sql", "DELETE FROM scheduled_task_runs WHERE id='failed'; CREATE TRIGGER t BEFORE UPDATE ON scheduled_task_runs WHEN NEW.id='z' BEGIN SELECT RAISE(ABORT,'no'); END"), ran("z", status="running"), ("interrupt_schedule_runs", {"scheduleId": "s", "completedAt": LAST}), RUNS]
    return base(), out


@case
def removals():
    def more(insert, db):
        insert("memory_thread_state", thread_id="t2", mode="learn", last_item_position=4, updated_at=AT)
    forget = ("!sql", "DELETE FROM memory_thread_state WHERE thread_id<>'t2'")
    fill = [ran("a"), ran("b", threadId="t2"), ran("c", threadId=""), ran("d", threadId="t3"), ran("e", scheduleId="other", threadId="kept"), forget]
    out = [put(), put(id="other"), *fill, *variants("delete_schedule_runs", {"scheduleId": "s"}), RUNS, put(), *fill[:-2], forget, ("delete_schedule_runs", {"id": "s"}), ("delete_schedule_runs", {"id": "s", "scheduleId": "none"}), RUNS]
    out += [*fill[:-2], forget, *variants("delete_schedule", {"id": "s"}), SCHEDULES, RUNS, put(), *fill[:-2], forget, ("!sql", "CREATE TRIGGER t BEFORE DELETE ON scheduled_tasks BEGIN SELECT RAISE(ABORT,'no'); END"), ("delete_schedule", {"scheduleId": "s"}),
            ("!sql", "DROP TRIGGER t"), ("delete_schedule", {"scheduleId": "s"}), SCHEDULES, ("delete_schedule", {"id": "s", "scheduleId": "other"}), SCHEDULES]
    return base(more), out


# --- Review watches

WATCH = {"projectId": "p1", "prNumber": 7, "headBranch": "main", "worktreePath": "/w", "watchEnabled": True, "autoMerge": False, "agentKind": "claude", "config": {"model": "m", "n": 1.0}, "lastCommentCursor": "a", "lastReviewCommentCursor": "b",
         "lastReviewCursor": "c", "lastCheckKey": "d", "activeThreadId": "t1", "lastError": "e", "blockedReason": "f", "reviewScope": {"kind": "x", "n": 2.0}}
WATCHES = ("read_review_watches", {})


@case
def watch_fields():
    out = [*variants("upsert_pr_watch", {"watch": WATCH}), ("upsert_pr_watch", WATCH), WATCHES]
    for key in WATCH:
        out += [("upsert_pr_watch", {"watch": without(WATCH, key)}), WATCHES, ("upsert_pr_watch", {"watch": without({**WATCH, "prNumber": 8}, key)}), ("delete_pr_watch", {"projectId": "p1", "prNumber": 8})]
        for bad in (*WRONG, 0, 1, -1, 1.0, BIG, 2**64 - 1, [1.0], False):
            out += [("upsert_pr_watch", {"watch": {**WATCH, key: bad}}), WATCHES]
    return base(), out


@case
def reviewed_watches():
    def save(expected, **more):
        return "upsert_pr_watch_reviewed", {"watch": {**WATCH, "config": None, "reviewScope": None, **more}, "expected": expected}
    legacy = {"config": None, "reviewScope": None}
    out = [*variants("upsert_pr_watch_reviewed", {"watch": WATCH, "expected": legacy}), save(None), save(None), save(legacy), save({"reviewScope": None, "config": None}), save({"config": None}), save({**legacy, "x": 1})]
    for sql in ("UPDATE pr_watches SET config='future'", "UPDATE pr_watches SET config=NULL, review_scope='future'", "DELETE FROM pr_watches"):
        out += [("!sql", sql), save(legacy), WATCHES]
    out += [save(None, config={"a": 1.0}, reviewScope={"b": 1}), save({"config": '{"a":1}', "reviewScope": '{"b":1}'}), save({"config": '{"a":1.0}', "reviewScope": '{"b":1}'}), save(None, prNumber=1.0), save(None, prNumber=None), save(None, projectId=5), save(None, projectId="none"), WATCHES]
    out += [("!sql", "UPDATE pr_watches SET review_scope=X'ff'"), save(legacy)]
    return base(), out


@case
def watch_patches():
    patch = lambda changes, **more: ("patch_pr_watch_runtime", {"projectId": "p1", "prNumber": 7, "patch": changes, **more})
    out = [("upsert_pr_watch", {"watch": WATCH}), ("upsert_pr_watch", {"watch": {**WATCH, "prNumber": 8}}), ("upsert_pr_watch", {"watch": {**WATCH, "projectId": "p2"}}), *variants("patch_pr_watch_runtime", {"projectId": "p1", "prNumber": 7, "patch": {"lastError": "x"}}),
           ("patch_pr_watch_runtime", {"projectId": "p1", "prNumber": 7, "lastError": "flat"}), patch({}), patch({"headBranch": "no"}), patch({"lastError": "no"}, prNumber=9)]
    for field in ("worktreePath", "lastCheckKey", "activeThreadId", "lastError", "blockedReason"):
        out += [x for value in (*WRONG, 0, BIG, 2**64 - 1, [1.0], {"a": 1.0}, False) for x in (patch({field: value}), WATCHES)]
    return base(), out


@case
def watch_removals_and_receipts():
    change = lambda op, params: ("change_review_watch", {"op": op, "params": params})
    key = {"projectId": "p1", "prNumber": 7}
    out = [("upsert_pr_watch", {"watch": WATCH}), ("upsert_pr_watch", {"watch": {**WATCH, "prNumber": 8}}), ("upsert_pr_watch", {"watch": {**WATCH, "projectId": "p2"}}), *variants("delete_pr_watch", key), WATCHES]
    new = {"watch": WATCH, "expected": None}
    out += [*variants("change_review_watch", {"op": "upsert_pr_watch_reviewed", "params": new}), change("patch_pr_watch_runtime", {**key, "patch": {"lastError": None}}), change("patch_pr_watch_runtime", key), change("patch_pr_watch_runtime", {**key, "patch": 5}),
            change("patch_pr_watch_runtime", {**key, "prNumber": 99, "patch": {"lastError": "x"}}), change("upsert_pr_watch", new), change("delete_pr_watch", {**key, "prNumber": 1.0}), change("delete_pr_watch", key), change("delete_pr_watch", key), change("upsert_pr_watch_reviewed", new), WATCHES]
    return base(), out


# --- Receipts of remote commands

def receipt(insert, id, state, **row):
    insert("remote_command_receipts", **{"command_id": id, "route": "send", "state": state, "response": '{"n":1.0}', "created_at": 5, "updated_at": 5} | row)


CLAIMS = ("claim_remote_command", "claim_remote_command_v2")
TABLE = ("!look", "SELECT * FROM remote_command_receipts ORDER BY rowid")


@case
def claims():
    good = {"commandId": "c", "route": "send", "principalId": "alice", "requestDigest": "d", "now": 1000}
    out = [x for op in CLAIMS for x in variants(op, {**good, "commandId": op})] + [(CLAIMS[0], without({**good, "commandId": "clock"}, "now")), (CLAIMS[0], {**good, "commandId": "new", "reviewToken": "x"}), TABLE]
    return base(), out


@case
def receipt_states():
    """Every stored state against every kind of caller."""
    states = ("in_progress", "completed", "failed", "uncertain", "retryable", "odd")
    owners = ((None, None), ("alice", "d"), ("alice", None), (None, "d"))
    ids = list(itertools.product(range(len(states)), range(len(owners)), range(9)))
    asks = [{}, {"principalId": "alice"}, {"principalId": "alice", "requestDigest": "d"}, {"principalId": "bob", "requestDigest": "d"}, {"principalId": "alice", "requestDigest": "e"}, {"requestDigest": "d"}, {"principalId": "alice", "requestDigest": "d", "route": "x"},
            {"principalId": "alice", "requestDigest": "d", "reviewToken": "stale"}, {"reviewCompleted": True, "principalId": "alice", "requestDigest": "d"}]

    def more(insert, db):
        for s, o, a in ids:
            receipt(insert, f"{s}-{o}-{a}", states[s], principal_id=owners[o][0], request_digest=owners[o][1])
    return base(more), [(CLAIMS[0], {"commandId": f"{s}-{o}-{a}", "route": "send", "now": 9, **asks[a]}) for s, o, a in ids] + [TABLE]


@case
def reviews():
    answers = ('{"n":1.0,"a":"Ünï 😀"}', "broken", None, '"retry"', "[1]")

    def more(insert, db):
        for i, response in enumerate(answers):
            for owner in ("alice", None):
                for k in range(9):
                    receipt(insert, f"{i}{owner}{k}", "completed", response=response, principal_id=owner, request_digest=owner and "d")
    out = []
    for i, owner in itertools.product(range(len(answers)), ("alice", None)):
        for k, verdict in enumerate(({}, {"isCompletedResponseRetryable": True}, {"isLegacyCompletedResponseReplayable": True}, {"isCompletedResponseRetryable": True, "isLegacyCompletedResponseReplayable": True}, {"isCompletedResponseRetryable": 1}, {"isLegacyCompletedResponseReplayable": "true"})):
            ask = {"commandId": f"{i}{owner}{k}", "route": "send", "principalId": "alice", "requestDigest": "d", "now": 9}
            token = {"$": [len(out), "token"]}
            out += [(CLAIMS[0], {**ask, "reviewCompleted": True}), (CLAIMS[0], {**ask, "reviewCompleted": True, "reviewToken": "stale", **verdict}), (CLAIMS[0], {**ask, "reviewToken": token, **verdict}), (CLAIMS[0], {**ask, "reviewCompleted": 1, **verdict}),
                    (CLAIMS[0], {**ask, "reviewCompleted": True, "reviewToken": token, **verdict}), (CLAIMS[0], {**ask, "reviewCompleted": True, "reviewToken": token, **verdict}), (CLAIMS[0], {**ask, "principalId": None, "reviewCompleted": True})]
    first = {"commandId": "0alice7", "route": "send", "principalId": "alice", "requestDigest": "d", "reviewCompleted": True}
    n = len(out)
    out += [(CLAIMS[0], first), ("complete_remote_command", {"commandId": "0alice7", "response": "finished"}), (CLAIMS[0], {**first, "reviewToken": {"$": [n, "token"]}, "isCompletedResponseRetryable": True}), (CLAIMS[0], without(first, "reviewCompleted")), TABLE]
    return base(more), out


@case
def settled_commands():
    ops = ("complete_remote_command", "fail_remote_command", "mark_remote_command_uncertain", "reset_remote_command")
    states = ("in_progress", "completed", "failed", "uncertain", "retryable")

    def more(insert, db):
        for state in states:
            for op in ops:
                receipt(insert, state + op, state)
    out = [(op, {"commandId": state + op, "now": 9}) for op in ops for state in states] + [TABLE]
    for op in ops:
        out += [x for bad in variants(op, {"commandId": "failed" + op, "now": 7}) for x in (bad, TABLE)] + [(op, {"commandId": "none"})]
    out += [("complete_remote_command", {"commandId": "failed" + ops[0], "now": 1, "response": r}) for r in (*WRONG, {"a": 1.0, "b": 1e21, "c": "Ünï"}, [1.0])] + [TABLE]
    return base(more), out


@case
def checkpoint_receipts():
    answers = ('{"outcome":"completed","replayed":false}', '{"outcome":"completed"}', '{"outcome":"failed","replayed":false}', "broken", '"x"', "[]", '{"outcome":5,"replayed":null}')

    def more(insert, db):
        for i, response in enumerate(answers):
            receipt(insert, f"checkpoint-revert:k{i}", "completed", response=response)
            receipt(insert, f"plain{i}", "completed", response=response, principal_id="u", request_digest="d")
        for state in ("in_progress", "failed", "uncertain", "retryable"):
            receipt(insert, f"checkpoint-revert:{state}", state)
        for i in range(3):
            item(insert, "t1", f"i{i}", i, type="user_message" if i == 0 else "assistant_message")
    target = lambda key, item="i0", thread="t1": {"operationKey": key, "threadId": thread, "checkpointItemId": item}
    ask = lambda command, t, **more: ("claim_remote_checkpoint_revert", {"commandId": command, "route": "send", "principalId": "u", "requestDigest": "d", "now": 9, "checkpointTarget": t, **more})
    out = variants("claim_remote_checkpoint_revert", {"commandId": "checkpoint-revert:new", "route": "send", "principalId": "u", "requestDigest": "d", "now": 9, "checkpointTarget": target("new")})
    out += [ask("checkpoint-revert:x", without(target("x"), key)) for key in target("x")] + [ask("checkpoint-revert:x", {**target("x"), key: 5}) for key in target("x")]
    for i in range(len(answers)):
        out += [ask(f"checkpoint-revert:k{i}", target("other")), ask(f"checkpoint-revert:k{i}", target(f"k{i}")), ask(f"checkpoint-revert:k{i}", target(f"k{i}")), ask(f"plain{i}", target("other")), ask(f"plain{i}", target("other"), reviewCompleted=True, reviewToken="x")]
    out += [ask(f"checkpoint-revert:{s}", target(s)) for s in ("in_progress", "failed", "uncertain", "retryable", "fresh")]
    out += [("claim_checkpoint_revert_operation", {**target("k0"), "now": 3}), ask("checkpoint-revert:k0", target("k0", "i1")), ask("checkpoint-revert:k0", target("k0", thread="t2")), ask("checkpoint-revert:k0", target("k0"))]
    out += [("!sql", """UPDATE remote_command_receipts SET state='completed',response='{"outcome":"failed"}' WHERE command_id='checkpoint-revert:k0'"""), ask("checkpoint-revert:k0", target("k0", "i1")), ask("checkpoint-revert:k0", target("k0")), ask("checkpoint-revert:k0", target("k0")), TABLE]
    # The journal of the revert itself.
    begin = {"operationKey": "b", "threadId": "t1", "checkpointItemId": "i0", "now": 4}
    out += [("begin_checkpoint_revert", begin), ("advance_checkpoint_revert", {**begin, "event": {"kind": "unsupported"}}), ("advance_checkpoint_revert", {**begin, "event": {"kind": "providerCompleted"}}), ("advance_checkpoint_revert", {**begin, "event": {"kind": "filesCompleted"}}),
            ("finish_checkpoint_revert", {"operationKey": "b", "threadId": "t1", "itemId": "i0", "now": 5}), ("read_checkpoint_revert", {"operationKey": "b"}), ("begin_checkpoint_revert", begin), ("update_checkpoint_revert_phases", {"operationKey": "k0", "update": {"outcome": "completed"}, "now": 5}), ("read_checkpoint_revert", {"operationKey": "k0"})]
    return base(more), out


@case
def legacy_retry():
    old, new = {"commandId": "c", "route": "send", "now": 1}, {"commandId": "c", "route": "send", "principalId": "alice", "requestDigest": "d", "now": 2}
    return base(), [(CLAIMS[0], old), ("reset_remote_command", old), (CLAIMS[1], new), (CLAIMS[1], new), TABLE]


def history(insert, db):
    item(insert, "t1", "cut", 0, type="user_message")
    item(insert, "t1", "reply", 1)
    insert("thread_completed_turns", thread_id="t1", idx=0, started_at=AT, ended_at=LATER, anchor_item_id="reply")


@case
def checkpoint_finish():
    begin = lambda key, item: ("begin_checkpoint_revert", {"operationKey": key, "threadId": "t1", "checkpointItemId": item, "now": 1})
    finish = lambda item: ("finish_checkpoint_revert", {"operationKey": "key", "threadId": "t1", "itemId": item, "now": 2})
    update = lambda **more: ("update_checkpoint_revert_phases", {"operationKey": "key", "update": more, "now": 3})
    sql = lambda text: ("!sql", text)
    out = [begin("key", "missing"), begin("key", "cut"), begin("key", "missing"), finish("other"), finish("cut"), update(providerPhase="unknown"), update(removedAnchors=[42]), update(providerPhase="completed", filesPhase="completed"), sql("UPDATE threads SET status='working', interrupted_turn='error'"), finish("cut"),
           sql("UPDATE threads SET status='idle'; CREATE TRIGGER refuse BEFORE UPDATE OF truncate_phase ON checkpoint_revert_operations BEGIN SELECT RAISE(ABORT,'settlement rejected'); END"), finish("cut"), begin("key", "cut"), sql("DROP TRIGGER refuse"), finish("cut"),
           sql("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state) VALUES('t1','new',1,'assistant_message','completed')"), finish("cut"), begin("key", "cut"), begin("next", "new"), sql("DELETE FROM thread_runtime_items WHERE item_id='new'"), begin("next", "new"), begin("next", "new"),
           sql("UPDATE checkpoint_revert_operations SET removed_anchors_json='[1]' WHERE operation_key='key'"), begin("key", "cut"), finish("cut")]
    return base(history), out


@case
def checkpoint_plan():
    begin = lambda key, item="cut": ("begin_checkpoint_revert", {"operationKey": key, "threadId": "t1", "checkpointItemId": item, "now": 1})
    record = lambda key, kind: ("advance_checkpoint_revert", {"operationKey": key, "threadId": "t1", "checkpointItemId": "cut", "event": {"kind": kind, "anchor": {"version": 1, "data": "a"}}, "now": 2})
    rel, abs = lambda *k: [record("rel", x) for x in k], lambda *k: [record("abs", x) for x in k]
    out = [begin("zero", "reply"), begin("rel"), *rel("filesCompleted", "providerCompleted", "unsupported", "rollbackRefused", "unsupported"), begin("rel"), *rel("unsupported"), begin("abs"), *abs("anchored", "anchored", "providerFailed", "filesFailed", "filesCompleted"), begin("abs"),
           *abs("providerCompleted", "providerFailed", "filesCompleted"), begin("abs"), *abs("filesFailed")]
    return base(history), out


# --- Sessions and workspace grants

@case
def fork_contexts():
    good = {"threadId": "t1", "content": "Ünï", "version": 1}
    again = ("!sql", "DELETE FROM thread_fork_contexts")
    out = [x for v in variants("create_thread_fork_context", good) for x in (v, ("!look", "SELECT * FROM thread_fork_contexts"), again)]
    out += [("create_thread_fork_context", {**good, "content": {"a": 1.0, "b": 1e21}}), ("create_thread_fork_context", good), ("create_thread_fork_context", {**good, "threadId": "none"}), ("create_thread_fork_context", {**good, "threadId": "t2", "version": 2}), ("create_thread_fork_context", without({**good, "threadId": "t2"}, "version")),
            *variants("acknowledge_thread_fork_initial_instructions", {"threadId": "t1"}), ("acknowledge_thread_fork_initial_instructions", {"threadId": "none"})]
    return base(), out


READS = ("read_transfer_source", "read_saved_session", "read_workspace_launch")


@case
def session_reads():
    changes = ["UPDATE threads SET config=" + repr(dump_json({"model": "m", "selectionBinding": b, "executionEnvironment": {"kind": "x", "n": 1.0}})) for b in (BINDING, NEWER, None, 5)]
    changes += ["UPDATE threads SET workspace_grants_initialized=1, additional_directories='[\"/a\"]', workspace_grant_revision=4", "UPDATE projects SET location_kind='wsl',location_distro='U',location_linux_path='/l',location_unc_path='u'",
                "UPDATE threads SET additional_directories='not json'", "UPDATE threads SET config='broken'", "UPDATE threads SET config='{}'"]
    changes += [f"UPDATE threads SET workspace_owner_incarnation={v}" for v in ("'short'", "'" + "A" * 32 + "'", "'" + "g" * 32 + "'", "'" + "é" * 16 + "'", "'" + "0" * 31 + "/'", "'" + "a" * 33 + "'", "X'ff'", "'" + "0f" * 16 + "'")]
    changes += ["UPDATE threads SET workspace_grants_initialized=2", "UPDATE threads SET workspace_grants_initialized=0", "UPDATE threads SET additional_directories=X'ff'", "UPDATE threads SET additional_directories='[]'", "UPDATE projects SET disabled=1"]
    ask = [(op, {"id": id}) for op in READS for id in ("t1", "t2")]
    out = [x for op in READS for x in variants(op, {"id": "t1"})] + [(op, {"id": "none"}) for op in READS] + ask
    out.append(unguarded())
    out += [x for sql in changes for x in (("!sql", "PRAGMA ignore_check_constraints=ON; " + sql), *ask)]
    return base(), out


def owner_of(id="t1"):
    return {"$sql": f"""SELECT json_array(t.id, t.created_at, t.project_id, p.created_at, p.location_kind, p.location_path, p.location_distro, p.location_linux_path, p.location_unc_path, t.worktree_path, t.agent_kind, t.agent_instance_id,
        t.presentation_mode, json_extract(t.config, '$.executionEnvironment'), t.workspace_owner_incarnation, t.workspace_grant_revision) FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id='{id}'"""}


OPERATIONS = ("!look", "SELECT operation_token,expected_revision,candidate_json,state FROM thread_workspace_grant_operations")
MARK, COMMIT, SETTLE = "mark_thread_workspace_grant_dispatched", "commit_thread_workspace_grants", "settle_thread_workspace_grant_failure"


def begin(token, revision=0, candidate=("/a",), thread="t1", **more):
    return "begin_thread_workspace_grant_operation", {"threadId": thread, "operationToken": token, "expectedRevision": revision, "owner": owner_of(thread), "candidate": list(candidate) if isinstance(candidate, tuple) else candidate, **more}


def step(op, token, thread="t1", **more):
    return op, {"threadId": thread, "operationToken": token, **more}


def settle(token, state="failed", **more):
    return step(SETTLE, token, state=state, **more)


@case
def grant_requests():
    out = [*variants(*begin("a")), begin("a"), begin("a", 1), begin("a", owner="x"), begin("a", candidate=("/b",)), settle("a"), begin("a"), begin("n", candidate=[1.0, {"a": 1e21}]), begin("n", candidate=[1, {"a": 1e21}]), begin("m"), settle("n")]
    for t in ("A.z_9:-", "x" * 128, "x" * 129, "", "a b", "é", "a/b", "a\n", "[", "@", "`", "{", "é" * 100):
        out += [begin(t), settle(t)]
    out += [begin("o1", owner="é" * 32768), begin("o2", owner="é" * 32769), begin("o3", owner="x" * 32769), begin("o4", owner="[]"), begin("o5", threadId="t2"), begin("o6", threadId="none"), begin("o7", 1), begin("o8", -1), begin("o9", BIG), begin("p1", candidate=["x" * 33000]), begin("t2", thread="t2")]
    return base(), [*out, OPERATIONS, ("read_workspace_launch", {"id": "t1"}), ("read_workspace_launch", {"id": "t2"})]


@case
def grant_steps():
    paths = list(itertools.product(range(4), repeat=4))

    def more(insert, db):
        for n in range(len(paths)):
            thread(insert, f"k{n}")
    out = [x for op in (MARK, COMMIT) for x in variants(*step(op, "none"))] + variants(*settle("none"))
    moves = [(MARK, {}), (COMMIT, {}), (SETTLE, {"state": "failed"}), (SETTLE, {"state": "ambiguous"})]
    for n, path in enumerate(paths):
        at = {"thread": f"k{n}"}
        out += [begin("o", candidate=(f"/{n}",), **at)] + [step(moves[i][0], "o", **at, **moves[i][1]) for i in path] + [begin("o", candidate=(f"/{n}",), **at)]
    out += [begin("bad")] + [settle("bad", bad) for bad in (*WRONG, "pending", "committed", "dispatched")]
    return base(more), [*out, *((op, {"id": f"k{n}"}) for op in READS for n in (0, 16, 20, 30)), OPERATIONS]


@case
def grant_conflicts():
    now = {"$sql": "SELECT workspace_grant_revision FROM threads WHERE id='t1'"}
    sql = lambda text: ("!sql", text)
    out = [begin("a"), begin("b", candidate=("/b",)), step(MARK, "a"), step(COMMIT, "a"), begin("b", candidate=("/b",)), begin("b", now, ("/b",)), unguarded(), sql("UPDATE threads SET worktree_path='/moved' WHERE id='t1'"), step(MARK, "b"), settle("b")]
    out += [begin("c", now), sql("UPDATE threads SET workspace_grant_revision=7 WHERE id='t1'"), step(MARK, "c"), settle("c"), begin("d", now), step(MARK, "d"), sql("UPDATE projects SET location_path='/moved'"), step(COMMIT, "d"), settle("d", "ambiguous"), begin("e", now), settle("d")]
    out += [begin("e", now), step(MARK, "e"), sql("CREATE TRIGGER t BEFORE UPDATE ON threads BEGIN SELECT RAISE(IGNORE); END"), step(COMMIT, "e"), OPERATIONS]
    out += [sql("DROP TRIGGER t; CREATE TRIGGER t BEFORE UPDATE OF state ON thread_workspace_grant_operations BEGIN SELECT RAISE(ABORT,'no'); END"), step(COMMIT, "e"), settle("e"), ("!look", "SELECT additional_directories,workspace_grant_revision FROM threads")]
    out += [sql("DROP TRIGGER t; PRAGMA ignore_check_constraints=ON; UPDATE thread_workspace_grant_operations SET owner_json=X'ff' WHERE operation_token='e'"), begin("e", now), step(COMMIT, "e"), settle("e")]
    return base(), out


# --- Search index

@case
def search_index():
    def more(insert, db):
        for i in range(40):
            item(insert, "t1", f"i{i}", i, type="user_message" if i % 3 == 0 else "assistant_message", payload=dump_json({"content": [{"kind": "text", "text": ("  " if i == 9 else f"Word{i} Ünï")}]}), streams=dump_json({"assistant_text": " \n" if i == 10 else f"reply {i}"}))
        item(insert, "t2", "open", 0, state="running", streams='{"assistant_text":"open"}')
    look = [("!look", "SELECT * FROM conversation_search_documents ORDER BY id"), ("!look", "SELECT thread_id,item_id,revision FROM conversation_search_pending ORDER BY rowid")]
    turn = ("index_pending_conversations", {})
    out = [("!sql", "CREATE TRIGGER refuse BEFORE INSERT ON conversation_search_documents WHEN (SELECT count(*) FROM conversation_search_documents)>3 BEGIN SELECT RAISE(ABORT,'index failure'); END"), turn, *look, ("!sql", "DROP TRIGGER refuse"), turn, *look, ("index_pending_conversations", None), *look, turn]
    out += [("!sql", """UPDATE thread_runtime_items SET streams='{"assistant_text":"replacement"}' WHERE item_id='i1'; DELETE FROM thread_runtime_items WHERE item_id='i3'"""), turn, *look]
    out += [("!sql", "UPDATE thread_runtime_items SET streams='{}' WHERE item_id='i1'; DROP TRIGGER search_runtime_item_key_move"), turn, *look]
    for value in ("''", "'3'", "'99.new'", "X'ff'", "5"):
        out += [("!sql", f"UPDATE conversation_search_meta SET generation={value}"), turn, turn, *look]
    return base(more), [*out, ("!sql", "DELETE FROM conversation_search_meta"), turn]


# --- Token use

TOKENS = {"input": 100, "output": 20, "cacheRead": 5, "cacheWrite": 3}
COST = {"amount": 1.5, "currency": "USD"}
USAGE = {"counterKind": "cumulative", "counter": 128, "scopeId": "s1", "epoch": 1, "fresh": True, "sampleId": "x", "occurredAt": 1767225600000, "tokens": TOKENS, "cost": COST, "model": "claude-sonnet-4-5"}


def used(**more):
    return "record_usage_token_sample", {"threadId": "t1", "usage": {**USAGE, **more}}


@case
def usage_events():
    event = {"ts": 2000, "kind": "turn", "provider": "claude", "model": "m", "mode": "gui", "fast": True, "effort": "high", "name": "n", "value": 2, "costDetails": {"a": 1.0}}
    out = [*variants("append_usage_events", {"events": [event]}), ("append_usage_events", {"events": [5, None, "x", [], {}, event]})]
    out += [("append_usage_events", {"events": [{**event, key: bad}]}) for key in event for bad in (*WRONG, 0, -1, 1.0, BIG, 2**64 - 1, [1.0], False)] + [("append_usage_events", {"events": [without(event, key) for key in event]})]
    out += [("!sql", "CREATE TRIGGER t BEFORE INSERT ON usage_events WHEN NEW.kind='bad' BEGIN SELECT RAISE(ABORT,'no'); END"), ("append_usage_events", {"events": [event, {**event, "kind": "bad"}]})]
    return base(), out


@case
def usage_fields():
    out = [*variants("record_usage_token_sample", {"threadId": "t1", "usage": USAGE}), ("record_usage_token_sample", {**USAGE, "threadId": "t2", "scopeId": "flat"}), ("record_usage_token_sample", {"threadId": "none", "usage": {}}), ("record_usage_token_sample", {"threadId": "t1", "now": 77, "usage": without({**USAGE, "scopeId": "now"}, "occurredAt")}),
           ("record_usage_token_sample", {"threadId": "t1", "usage": without({**USAGE, "scopeId": "clock"}, "occurredAt")})]
    for kind in ("cumulative", "call"):
        for n, key in enumerate(USAGE):
            out.append(("record_usage_token_sample", {"threadId": "t1", "usage": without({**USAGE, "counterKind": kind, "scopeId": f"{key}{kind}", "sampleId": f"{key}{kind}"}, key)}))
            for i, bad in enumerate((*WRONG, 0, -1, 1.0, BIG, {"input": 1}, {**TOKENS, "input": -1}, {**TOKENS, "cacheWrite1h": 2}, {**COST, "currency": "usd"}, {**COST, "currency": "EURO"}, {"amount": -1, "currency": "EUR"}, {"amount": 0, "currency": "EUR"}, {"agentKind": "codex"}, {"agentKind": 5, "crewRoleId": "r"})):
                out.append(used(**{"counterKind": kind, "scopeId": f"{key}{kind}{i}", "sampleId": f"{key}{kind}{i}", key: bad}))
    out += [used(scopeId=f"h{i}", helper=h) for i, h in enumerate((None, 5, {}, {"agentKind": "codex"}, {"agentKind": "codex", "crewRoleId": "r"}, {"crewRoleId": 5}))]
    return base(), out


@case
def usage_totals():
    more = {**TOKENS, "input": 150}
    out = [used(), used(), used(counter=100), used(counter=178, tokens=more, cost={"amount": 2.0, "currency": "USD"}), used(counter=200, tokens=more), used(counter=210, cost={"amount": 9, "currency": "EUR"}), used(counter=220, cost={"amount": 1, "currency": "EUR"}), used(epoch=2, fresh=False), used(epoch=2, counter=150)]
    out += [used(counterKind="call", sampleId="c", counter=n, tokens=t) for n, t in ((10, None), (10, None), (128, TOKENS), (178, more), (5, None), (300, None))] + [used(counterKind="call", sampleId="zero", counter=0), used(counterKind="call", sampleId="free", counter=0, cost=None), used(counterKind="call", sampleId="neg", counter=-5)]
    out += [("record_usage_token_sample", {"threadId": "t1", "usage": {**without(USAGE, "model"), "scopeId": f"m{i}", **h}}) for i, h in enumerate(({}, {"helper": {}}, {"model": "unknown"}))]
    for i, raw in enumerate(('{"version":2}', "broken", "[]", '{"version":1,"tokens":{}}', '{"version":1,"observed":null}', None)):
        out += [("!sql", f"UPDATE usage_token_ledger SET cost_details={repr(raw) if raw else 'NULL'} WHERE epoch=1"), used(counter=1000 + i)]
    out += [unguarded(), ("!sql", "UPDATE threads SET config='broken'"), ("record_usage_token_sample", {"threadId": "t1", "usage": {**without(USAGE, "model"), "scopeId": "b"}}), ("!sql", "UPDATE threads SET config=X'ff'"), used(scopeId="blob"), ("!sql", "UPDATE threads SET config='{\"model\":5}'"), used(scopeId="five", model=5)]
    out += [("!sql", "CREATE TRIGGER t BEFORE INSERT ON usage_events BEGIN SELECT RAISE(ABORT,'no'); END"), used(scopeId="rolled back")]
    return base(), out


# --- Random orders

@case.seeded(range(12))
def schedules_random(r):
    out = [put(), put(id="s2")]
    times = [AT, LATER, LAST]
    results = [None, RUN["result"], {"unread": False, "stopReason": "retry-pending", "outcome": "x"}, {"unread": False, "outcome": "x", "archivedAt": "then"}]
    for i in range(140):
        id, s = f"r{r.randint(0, 45)}", r.choice(["s", "s", "s2"])
        out.append(r.choice([
            lambda: ran(id, scheduleId=s, threadId=r.choice(["", "t1", "t2", f"x{i}"]), status=r.choice(["failed", "succeeded", "running"]), startedAt=r.choice(times), result=r.choice(results)),
            lambda: ran(id, scheduleId=s, threadId="t1", status="succeeded", startedAt=r.choice(times), result=None),
            lambda: ("update_schedule_run", {"id": id, "patch": {k: v for k, v in (("status", "failed"), ("error", None), ("result", r.choice(results)), ("attempt", i)) if r.random() < .5}}),
            lambda: ("update_schedule_run_state", {"id": id, **{k: v for k, v in (("archived", r.random() < .5), ("unread", r.random() < .5), ("archivedAt", "x")) if r.random() < .7}}),
            lambda: ("transition_schedule_retry", {"id": id, "phase": r.choice(PHASES)}),
            lambda: ("patch_schedule_runtime", {"id": s, "patch": {"updatedAt": r.choice(times), "nextRunAt": r.choice(times)}, "expected": {"nextRunAt": r.choice(times), "enabled": True, "updatedAt": r.choice(times)}}),
            lambda: ("interrupt_schedule_runs", {"scheduleId": s, "completedAt": LAST}) if r.random() < .2 else run_of(id),
            lambda: ("delete_schedule_runs", {"scheduleId": s}) if r.random() < .1 else run_of(id),
        ])())
    return base(), [*out, RUNS, SCHEDULES]


@case.seeded(range(12))
def receipts_random(r):
    out = []
    for i in range(150):
        id = {"commandId": f"c{r.randint(0, 5)}", "now": i}
        ask = {**id, "route": r.choice(["a", "a", "a", "b"]), **r.choice([{}, {"principalId": "u", "requestDigest": "d"}, {"principalId": "u", "requestDigest": "d"}, {"principalId": "v", "requestDigest": "d"}])}
        reviewed = [k for k, x in enumerate(out) if x[0] == CLAIMS[1]]
        out.append(r.choice([
            lambda: (CLAIMS[0], ask), lambda: (CLAIMS[1], {**ask, "reviewCompleted": True}),
            lambda: (CLAIMS[0], {**out[k := r.choice(reviewed)][1], "now": i, "reviewToken": {"$": [k, "token"]}, "isCompletedResponseRetryable": r.random() < .5, "isLegacyCompletedResponseReplayable": r.random() < .5}) if reviewed else (CLAIMS[0], ask),
            lambda: ("complete_remote_command", {**id, "response": {"n": i}}), lambda: ("complete_remote_command", {**id, "response": {"n": i}}),
            lambda: ("fail_remote_command", id), lambda: ("mark_remote_command_uncertain", id), lambda: ("reset_remote_command", id)])())
    return base(), [*out, TABLE]


@case.seeded(range(10))
def usage_random(r):
    out = []
    for i in range(80):
        tokens = {k: r.randint(0, 400) for k in TOKENS} | ({"cacheWrite1h": r.randint(0, 50)} if r.random() < .3 else {})
        out.append(("record_usage_token_sample", {"threadId": r.choice(["t1", "t2"]), "usage": {"counterKind": r.choice(["cumulative", "call"]), "counter": sum(tokens[k] for k in TOKENS) if r.random() < .7 else r.randint(0, 2000), "scopeId": r.choice("ab"), "epoch": r.randint(0, 2), "fresh": r.random() < .5,
                    "sampleId": f"s{r.randint(0, 25)}", "occurredAt": r.choice([1600000000000, 1767225600000, 1790000000000]), "model": r.choice(["claude-sonnet-4-5", "claude-opus-4-5", "gpt-5", "none", None]), "tokens": tokens if r.random() < .8 else None,
                    "cost": {"amount": r.randint(0, 900) / 100, "currency": r.choice(["USD", "USD", "EUR"])} if r.random() < .6 else None, "helper": {"agentKind": r.choice(["codex", "claude"]), "crewRoleId": "r"} if r.random() < .2 else None}}))
    return base(), out


def claim_beside_a_writer(binary, path):
    """A claim that arrives while another connection writes gets its answer after that one ends."""
    path.write_bytes(empty())
    with Talk(binary, ["--serve", "--database", str(path)]) as talk:
        talk.ask(b'{"id":0,"op":"ping"}\n')
        other = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
        other.execute("BEGIN IMMEDIATE")
        end = threading.Timer(0.3, lambda: (other.execute("COMMIT"), other.close()))
        started = time.monotonic()
        end.start()
        reply = talk.ask(dump_json({"id": 1, "op": CLAIMS[0], "params": {"commandId": "c", "route": "r", "principalId": "p", "requestDigest": "d", "now": 1000}}).encode() + b"\n")
        waited = time.monotonic() - started >= 0.25
        end.join()
        return reply, waited, talk.close()


def run(rust, blood, folder):
    """Every case in both server modes: {case: requests compared}. Raises when anything differs."""
    counts = hostdb_run.run(__name__, COMPARE, rust, blood, folder)
    left, right = (claim_beside_a_writer(binary, Path(folder) / f"claim-{name}.db") for name, binary in (("rust", rust), ("blood", blood)))
    require(left == right and left[1] and b'"claimed"' in left[0], f"a claim beside a writer: rust {left} blood {right}")
    return {**counts, "claim_beside_a_writer": 2}


_w = "writer/"
RUST_TESTS = {
    f"{_w}cluster4.rs::watch_save_checks_existence_selection_and_scope_in_one_transaction": ["reviewed_watches"],
    f"{_w}cluster4.rs::scheduled_admission_and_runtime_patch_reject_changed_schedule": ["admissions", "guarded_patches"],
    f"{_w}cluster4.rs::schedule_run_and_pr_watch_round_trip": ["schedule_fields", "schedule_patches", "watch_fields"],
    f"{_w}cluster4/runs.rs::snapshot_pages_ties_searches_unicode_and_counts_the_whole_inbox": ["run_states", "inbox_pages"],
    f"{_w}cluster4/runs.rs::unread_changes_do_not_overwrite_corrupt_rows_or_acknowledge_failed_readback": ["run_states"],
    f"{_w}cluster4/runs.rs::retry_updates_preserve_details_and_reject_stale_completion": ["retries", "interruptions"],
    f"{_w}cluster4/runs.rs::changed_config_or_deleted_schedule_cannot_be_replaced_by_a_stale_review": ["reviewed_schedules"],
    f"{_w}cluster4/runs.rs::prune_refusal_rolls_back_the_run_insert": ["pruning"],
    f"{_w}cluster5.rs::search_rebuild_is_atomic_and_ignores_stale_revisions": ["search_index", "blood:the search index ignores a stale revision"],
    f"{_w}cluster5.rs::legacy_retry_has_one_winner_and_stays_unbound": ["legacy_retry", "receipt_states"],
    f"{_w}cluster5.rs::stale_review_cannot_release_a_different_remote_receipt": ["reviews"],
    f"{_w}cluster5.rs::checkpoint_finish_rolls_back_or_replays_the_exact_cut": ["checkpoint_finish"],
    f"{_w}cluster5.rs::checkpoint_plan_resumes_only_safe_effects": ["checkpoint_plan"],
    f"{_w}cluster5.rs::checkpoint_remote_replay_validates_legacy_target_before_retry": ["checkpoint_receipts"],
    f"{_w}cluster5.rs::checkpoint_claim_and_remote_receipt_round_trip": ["checkpoint_receipts", "claims"],
    f"{_w}cluster5.rs::claim_remote_command_waits_for_concurrent_wal_writer_via_begin_immediate": ["run:claim_beside_a_writer", "blood:a claim needs the write lock before it reads"],
    f"{_w}cluster6.rs::cumulative_and_per_call_samples": ["usage_totals", "usage_events"],
}

# One change of the Blood source that each of these cases noticed.
MUTATIONS = {
    "checkpoint_receipts": "receipts.blood: a branch is gone: if !hostdb.writes.is_revert_target(conn, command, params.copy_at('checkpointTarget'))? { r",
    "claims": 'receipts.blood: a branch is gone: if !r.next()? { return .None }',
    "grant_conflicts": "grants.blood: != became == in: if state != 'ambiguous' && state != 'failed' { fail hostdb.failed('Invalid workspace grant",
    "grant_requests": 'grants.blood: a branch is gone: if existing.owner != owner || existing.revision != revision || existing.candidate != candi',
    "grant_steps": 'grants.blood: || became && in: if existing.owner != owner || existing.revision != revision || existing.candidate != candi',
    "guarded_patches": "schedules.blood: ! became  in: if !expected.has('nextRunAt') { fail hostdb.failed('expected.nextRunAt is required') }",
    "interruptions": "runs.blood: IN ('running', became IN ('x', in: WHERE schedule_id = ? AND (status IN ('running', 'waiting-for-approval') OR json_extract(r",
    "newer_selections": "schedules.blood: =? became <>? in: let actual = conn.find_text('SELECT config FROM scheduled_tasks WHERE id=?', [.Text(id)])?",
    "pruning": "runs.blood: DESC became ASC in: ORDER BY started_at DESC, rowid DESC LIMIT ?)'#, [.Text(schedule), .Text(schedule), .Int(M",
    "receipt_states": 'receipts.blood: || became && in: if bound && (!hostdb.writes.same_text(principal, found.principal) || digest is .None || !h',
    "retries": "runs.blood: IN ('running', became IN ('x', in: AND status NOT IN ('running', 'waiting-for-approval')",
    "reviewed_schedules": "schedules.blood: && became || in: if !given.is_str() && !(params.has('expectedConfig') && given.is_null()) { fail hostdb.fai",
    "reviewed_watches": "watches.blood: a branch is gone: if !actual.same(input.copy_at('expected')) { fail hostdb.failed('PR watch selection or rev",
    "reviews": "receipts.blood: a branch is gone: if seen != token { return stands('conflict') }",
    "run_fields": "runs.blood: AND became OR in: WHERE schedule_id = ?1 AND thread_id IS NOT NULL AND thread_id != ''",
    "run_states": 'runs.blood: a branch is gone: if run.is_null() { return .Null }',
    "run_updates": 'runs.blood: a branch is gone: if change.sets.is_empty() { return .Null }',
    "schedule_patches": "fields.blood: || became && in: let nested = [if v.is_array() || v.is_object() { v.script() } else { '' } for v in given]",
    "schedules_random_6": "runs.blood: false became true in: result = hostdb.reads.record([('outcome', .string('unknown')), ('summary', run.copy_at('su",
    "search_index": "search_index.blood: AND became OR in: let _ = conn.run_cached('DELETE FROM conversation_search_pending WHERE thread_id = ? AND i",
    "session_reads": "sessions.blood: a branch is gone: if !valid { fail hostdb.failed('Invalid workspace grant owner metadata') }",
    "settled_commands": "receipts.blood: AND became OR in: settle_command(conn, params, 'state = 'uncertain'', ' AND state IN ('in_progress', 'uncert",
    "usage_events": 'usage.blood: a branch is gone: if !e.is_object() { continue }',
    "usage_fields": "usage.blood: a branch is gone: if !usage.is_object() { fail hostdb.failed('usage must be an object') }",
    "watch_fields": "watches.blood: AND became OR in: let _ = conn.run('DELETE FROM pr_watches WHERE project_id = ? AND pr_number = ?', [.Text(p",
    "watch_patches": 'watches.blood: a branch is gone: if change.sets.is_empty() { return .Null }',
}
