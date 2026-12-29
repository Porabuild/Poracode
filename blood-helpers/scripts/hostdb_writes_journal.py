"""Cases for terminals, recovery, maintenance, notes, reverts, experiments, the catalog mirror and repositories."""
import json
import random

from hostdb_fixtures import AT, BIG, Cases, LATER, OLD, PAIR, SAFE, SVG, item, project, store, thread
from hostdb_writes_lab import WRONG, variants

CUSTODY = "Execution custody is unresolved. Retirement is not confirmed and recovery is blocked."
CASES = case = Cases()


def fixture(more=None, projects=("p1", "p2"), threads=("t1", "t2")):
    def fill(insert, db):
        for i, id in enumerate(projects):
            project(insert, id, sort_order=i)
        for i, id in enumerate(threads):
            thread(insert, id, sort_order=i)
        if more:
            more(insert, db)
    return store(fill)


# --- Terminals.

def out_(data, length, thread="t1", **more):
    return ("append_thread_terminal_output_v2", {"threadId": thread, "data": data, "outputLength": length, **more})


def units(s):
    return len(s.encode("utf-16-le")) // 2


COMMIT = {"executionGenerationId": "e1", "streamGenerationId": "s1", "scopeKey": "t1", "rootId": "r", "highWaterByte": 10, "committedAt": AT}
CHUNKS = ("!look", "SELECT s.*,(SELECT group_concat(seq||':'||chars) FROM thread_terminal_scrollback_chunks) FROM thread_terminal_scrollback s")
TERMINAL_READS = [("read_terminal_baseline", {"threadId": "t1"}), ("read_terminal_recovery", {"threadId": "t1", "executionGenerationId": "e1"})]


@case
def terminal_parameters():
    out = variants("append_thread_terminal_output_v2", {"threadId": "t1", "data": "hello", "outputLength": 5, "columnChanges": [{"fromCursor": 0, "columns": 80}], "streamCommit": COMMIT})
    for key in COMMIT:
        out += [out_("x", 6 + i, streamCommit={**COMMIT, key: bad}) for i, bad in enumerate((*WRONG, -1, SAFE, SAFE + 1, BIG))]
        out.append(out_("x", 6, streamCommit={k: v for k, v in COMMIT.items() if k != key}))
    out += [out_("x", n) for n in (-5, 0, SAFE, BIG, -BIG - 1, 1.0)] + [out_("x", 1, "none"), out_("x", 1, "none", streamCommit=COMMIT)]
    return fixture(), [*out, *TERMINAL_READS]


@case
def terminal_ledger():
    at = lambda **m: {**COMMIT, **m}
    commits = [at(), at(), at(highWaterByte=15), at(highWaterByte=14), at(scopeKey="z"), at(rootId="z"), at(streamGenerationId="s2", highWaterByte=3), at(executionGenerationId="e2"), {k: v for k, v in at(highWaterByte=20, streamGenerationId="s2").items() if k != "committedAt"}]
    out = []
    for i, commit in enumerate(commits):
        out += [out_("x", i + 1, streamCommit=commit), TERMINAL_READS[1]]
    clear = ("clear_thread_terminal_scrollback_v2", {"threadId": "t1"})
    # The ledger goes last. When it cannot go, the output stays as well.
    out += [("!sql", "CREATE TRIGGER no BEFORE DELETE ON thread_terminal_stream_ledger BEGIN SELECT RAISE(ABORT,'ledger refused'); END"), clear, CHUNKS, ("!sql", "DROP TRIGGER no")]
    return fixture(), [*out, *variants(*clear), *TERMINAL_READS]


@case
def terminal_growth():
    """Chunks of 8192 units, a window of 200000, and pairs at every edge."""
    r = random.Random(9)
    out, length = [], 0
    for n in range(70):
        data = r.choice(["a", "é" + PAIR, "x" * 8191 + PAIR, "z" * 20_000, PAIR * 5000, "q" * 8192, "w" * 60_001])
        length += units(data) + (r.choice([0, 0, 0, 0, 0, 0, 7, -3]))
        changes = [{"fromCursor": length - r.randint(0, units(data) + 50), "columns": r.choice([20, 80, 400, 19, 401, None, "x"])} for _ in range(r.randint(0, 3))]
        out.append(out_(data, length, **({"columnChanges": changes} if changes else {})))
        if n % 6 == 0:
            out += [("mark_thread_terminal_generation", {"threadId": "t1", "boundary": {"fromCursor": length, "generation": f"g{n}", **({"count": 2} if n % 4 else {})}}), *TERMINAL_READS]
    return fixture(), [*out, *TERMINAL_READS]


@case
def terminal_window():
    big = "a" * 199_999 + PAIR + "b"
    out = [out_("x" * 10, 10), out_(big, 10 + units(big)), *TERMINAL_READS, CHUNKS, out_("y" * 200_000, 400_012), CHUNKS, *TERMINAL_READS, out_("k" * 199_999, 600_011), CHUNKS, out_("m", 600_012), *TERMINAL_READS, out_("n" * 250_000, 9), *TERMINAL_READS]
    return fixture(), out


@case
def terminal_boundaries():
    mark = lambda b, t="t1": ("mark_thread_terminal_generation", {"threadId": t, "boundary": b})
    out = variants("mark_thread_terminal_generation", {"threadId": "t1", "boundary": {"fromCursor": 0, "generation": "a"}})
    out += [mark(b) for b in ({"fromCursor": 0, "generation": "b", "count": 200}, {"fromCursor": 0, "generation": "c", "count": 200}, {"fromCursor": 5, "generation": "d"}, {"fromCursor": 5, "count": BIG}, {"fromCursor": "x"}, 5, None, {"fromCursor": 6, "generation": "e"})] + [mark({}, "none"), mark({"fromCursor": 0, "generation": "x"}, "t2")]
    out += [out_("x", 1), mark({"fromCursor": 1, "generation": "z"})] + [mark({"fromCursor": 2 + i, "generation": f"n{i}"}) for i in range(260)] + [CHUNKS, out_("y", 2), *TERMINAL_READS, out_("y" * 200_000, 200_100), *TERMINAL_READS]
    return fixture(), out


@case
def terminal_columns():
    """More changes than are kept, and more spans than are remembered."""
    many = [{"fromCursor": i, "columns": 20 + i % 300} for i in range(2100)]
    out = [out_("x" * 3000, 3000, columnChanges=many), *TERMINAL_READS, out_("y" * 10, 3010), *TERMINAL_READS, out_("y" * 10, 3020, columnChanges=[{"fromCursor": 3015, "columns": None}, {"fromCursor": 3012, "columns": 90}]), *TERMINAL_READS]
    out += [out_("z", 3021, columnChanges=bad) for bad in ([5], [{}], [{"fromCursor": -1, "columns": 80}], [{"fromCursor": 1.5}], [{"fromCursor": SAFE + 1}], "x")]
    return fixture(), [*out, *TERMINAL_READS]


@case
def old_terminals():
    """Rows from before the chunks, and damaged rows."""
    def more(insert, db):
        whole = lambda n: json.dumps({"toCursor": n, "changes": [{"fromCursor": 0, "columns": 80}, {"fromCursor": 2, "columns": None}]})
        rows = [("plain", "old " + PAIR, 6, {}), ("wide", "a" * 210_000, 210_000, {"column_changes": whole(210_000)}), ("negative", "x", -1, {}), ("short", "abc", 2, {}), ("columns", "abcdef", 6, {"column_changes": whole(6), "generation_boundaries": '[{"fromCursor":1,"generation":"g"},{"fromCursor":9,"generation":"h"}]'})]
        rows += [(f"bad{i}", "abcdef", 6, {"column_changes": c, "generation_boundaries": b}) for i, (c, b) in enumerate((("{x", "{x"), ("[]", "{}"), ('{"toCursor":5,"changes":[]}', '[{"fromCursor":3,"generation":"a"},{"fromCursor":2,"generation":"b"}]'), ('{"toCursor":6,"changes":[5]}', "[5]"),
                 ('{"toCursor":6,"changes":[{"fromCursor":7}]}', '[{"fromCursor":1,"generation":""}]'), ('{"toCursor":6,"changes":[{"fromCursor":2},{"fromCursor":1}]}', '[{"fromCursor":1,"generation":"a","count":0}]'), ('{"toCursor":6,"changes":[{"fromCursor":1,"columns":5}]}', '[{"fromCursor":1,"generation":"a","count":null}]'), ('{"toCursor":6,"changes":[{"fromCursor":1,"columns":"x"}]}', "null")))]
        for t, text, n, extra in rows:
            thread(insert, t)
            insert("thread_terminal_scrollback", thread_id=t, transcript=text, output_length=n, **extra)
    names = ["plain", "wide", "negative", "short", "columns", *(f"bad{i}" for i in range(8)), "t1", "none"]
    reads = [(op, {"threadId": t, "executionGenerationId": "e1"}) for t in names for op in ("read_terminal_baseline", "read_terminal_recovery")]
    grow = [out_("new" + PAIR, n, t) for t, n in (("plain", 11), ("wide", 210_005), ("negative", 5), ("short", 7), ("columns", 11), *((f"bad{i}", 11) for i in range(8)))]
    return fixture(more), [*variants("read_terminal_baseline", {"threadId": "t1"}), *variants("read_terminal_recovery", {"threadId": "t1", "executionGenerationId": "e1"}), *reads, *grow, *reads]


@case
def damaged_terminals():
    breaks = ["DELETE FROM thread_terminal_scrollback_chunks WHERE seq=0", "UPDATE thread_terminal_scrollback SET next_seq=9", "UPDATE thread_terminal_scrollback SET stored_chars=5", "UPDATE thread_terminal_scrollback SET stored_chars=-1", "UPDATE thread_terminal_scrollback SET stored_chars=300000", "UPDATE thread_terminal_scrollback SET output_length=3",
              "UPDATE thread_terminal_scrollback SET output_length=9007199254740992", "UPDATE thread_terminal_scrollback_chunks SET seq=seq+5", "DELETE FROM thread_terminal_scrollback_chunks", "UPDATE thread_terminal_scrollback SET next_seq=0,stored_chars=0", "PRAGMA ignore_check_constraints=ON; UPDATE thread_terminal_scrollback_chunks SET chars=70000 WHERE seq=0",
              "PRAGMA ignore_check_constraints=ON; UPDATE thread_terminal_scrollback_chunks SET data='text' WHERE seq=0", "PRAGMA ignore_check_constraints=ON; UPDATE thread_terminal_scrollback_chunks SET chars=8 WHERE seq=1", "PRAGMA ignore_check_constraints=ON; UPDATE thread_terminal_scrollback_chunks SET seq=-1 WHERE seq=0",
              "PRAGMA ignore_check_constraints=ON; UPDATE thread_terminal_scrollback_chunks SET chars=0,data=x'' WHERE seq=1", "UPDATE thread_terminal_stream_ledger SET scope_key='other'", "UPDATE thread_terminal_stream_ledger SET root_id=''", "UPDATE thread_terminal_stream_ledger SET committed_high_water_byte=9007199254740993"]
    out = []
    for sql in breaks:
        out += [("clear_thread_terminal_scrollback_v2", {"threadId": "t1"}), out_("a" * 9000, 9000, streamCommit=COMMIT), ("!sql", sql), *TERMINAL_READS, out_("b", 9001)]
    return fixture(), out


@case
def failed_terminal_read():
    """A thread that cannot be read is not a missing thread."""
    return fixture(), [("!sql", "ALTER TABLE threads RENAME COLUMN id TO gone"), out_("hello", 5), ("mark_thread_terminal_generation", {"threadId": "t1", "boundary": {"fromCursor": 0, "generation": "g"}}), CHUNKS]


@case
def terminal_places():
    """Where a recovered terminal runs, and what a custody error hides."""
    def more(insert, db):
        project(insert, "win", location_kind="windows", location_path="C:\\x")
        project(insert, "wsl", location_kind="wsl", location_path=None, location_distro="U", location_linux_path="/l", location_unc_path="\\\\u")
        project(insert, "bare", location_path=None)
        project(insert, "half", location_kind="wsl", location_path=None, location_distro="U", location_linux_path="/l")
        project(insert, "nodistro", location_kind="wsl", location_path=None, location_linux_path="/l", location_unc_path="u")
        project(insert, "odd", location_kind="other")
        for p in ("p1", "win", "wsl", "bare", "half", "nodistro", "odd"):
            for i, tree in enumerate((None, "", "//w/a b/")):
                thread(insert, f"{p}{i}", project_id=p, worktree_path=tree)
        for i, row in enumerate(({"presentation_mode": "gui"}, {"config": '{"mode":"x","selectionBinding":{"version":9}}'}, {"session_ref": '{"providerSessionId":"a"}'}, {"session_ref": "null"}, {"session_ref": ""}, {"session_ref": "{x"}, {"status": "error", "error_message": CUSTODY}, {"status": "error", "error_message": CUSTODY, "active_turn_started_at": AT},
                                 {"status": "error", "error_message": CUSTODY, "interrupted_turn": "restart"}, {"status": "error", "error_message": "x"}, {"can_resume_with_config": 1, "agent_kind": "codex"})):
            thread(insert, f"s{i}", **row)
        thread(insert, "ww", project_id="win", config='{"executionEnvironment":{"kind":"wsl"}}')
    names = [f"{p}{i}" for p in ("p1", "win", "wsl", "bare", "half", "nodistro", "odd") for i in range(3)] + [f"s{i}" for i in range(11)] + ["ww"]
    return fixture(more), [("read_terminal_recovery", {"threadId": t, "executionGenerationId": "e"}) for t in names]


# --- Recovery and the evidence of lost history.

@case
def recovery():
    def more(insert, db):
        rows = [("working", None, None), ("launching", "stopped", None), ("needs_reply", None, None), ("idle", "error", None), ("finished", "restart", None), ("inactive", "restart", None), ("inactive", None, None), ("error", None, "x"), ("error", None, CUSTODY), ("error", None, CUSTODY), ("needs_approval", None, None)]
        for i, (status, turn, error) in enumerate(rows):
            thread(insert, f"r{i}", status=status, interrupted_turn=turn, error_message=error, attention="x", active_turn_started_at=AT if i % 3 else None, sort_order=i % 4)
            item(insert, f"r{i}", "q", 0, type="pending_request", state="started")
    base = {"pendingStopThreadIds": ["r0"], "custodyBlockedThreadIds": ["r2", "r8"], "onlyThreadIds": ["r0", "r1", "r9"], "admittedStates": [{"id": "r3", "agentKind": "claude", "status": "working", "canResumeWithConfig": True}, {"id": "r4", "agentKind": "codex", "status": "idle", "canResumeWithConfig": True}]}
    out = variants("mark_live_threads_inactive", base) + [("mark_live_threads_inactive", {**base, "more": 1}), ("mark_live_threads_inactive", [[], [], None, []]), ("mark_live_threads_inactive", [[], []]), ("mark_live_threads_inactive", [[], [], None, [], 5])]
    out += [("mark_live_threads_inactive", {**base, "admittedStates": [bad]}) for bad in (5, {}, {**base["admittedStates"][0], "status": "zz"}, {**base["admittedStates"][0], "canResumeWithConfig": 1}, {**base["admittedStates"][0], "x": 1}, ["r3", "claude", "idle", False], ["r3", "claude"])]
    return fixture(more), [("mark_live_threads_inactive", base), ("read_threads", {}), *out, ("read_threads", {}), ("mark_live_threads_inactive", {"pendingStopThreadIds": [], "custodyBlockedThreadIds": []}), ("read_threads", {})]


@case
def failed_recovery():
    """A generation is reset as a whole or not at all."""
    def more(insert, db):
        for t, turn in (("live", None), ("private", "stopped"), ("other", None)):
            thread(insert, t, status="working", active_turn_started_at=AT, interrupted_turn=turn)
    state = ("!look", "SELECT id,status,interrupted_turn,can_resume_with_config,error_message FROM threads ORDER BY id")
    ask = {"pendingStopThreadIds": [], "custodyBlockedThreadIds": ["private"], "admittedStates": [{"id": "live", "agentKind": "claude", "status": "working", "canResumeWithConfig": True}, {"id": "other", "agentKind": "codex", "status": "working", "canResumeWithConfig": True}]}
    say = lambda **m: ("mark_live_threads_inactive", {**ask, **m})
    return fixture(more), [("!sql", "CREATE TRIGGER no BEFORE UPDATE ON threads WHEN NEW.status='error' BEGIN SELECT RAISE(ABORT,'blocked refused'); END"), say(), state, say(onlyThreadIds=[False], custodyBlockedThreadIds=[]), state, ("!sql", "DROP TRIGGER no"), say(), state, say(custodyBlockedThreadIds=[], admittedStates=[], onlyThreadIds=["private"]), state]


@case
def projected_recovery():
    source, _ = recovery()
    ask = lambda **m: ("mark_live_threads_inactive", {"projection": "reset", "blocked": [], "pending": {}, **m})
    wish = {"r0": {"stoppedBy": "claude"}, "r1": {"stoppedBy": "codex", "status": "idle"}, "r2": {"status": "working", "canResumeWithConfig": True}, "r3": {"agentKind": "codex", "status": "idle"}, "r8": {"agentKind": "claude", "status": "idle"}, "none": {}}
    out = [ask(projection="custody", scopes=["r8", "r2", "r8", "none", "r0"], blocked=["r2"], pending=wish), ask(projection="custody", blocked=["r9"], pending=wish), ask(blocked=["r2", "r5"], pending=wish), ask(), ask(scopes=[])]
    out += variants("mark_live_threads_inactive", {"projection": "custody", "scopes": ["r1"], "blocked": ["r1"], "pending": {"r1": {"status": "idle"}}})
    out += [ask(projection=p) for p in ("zz", {"reset": None}, {"reset": 1}, {"a": 1, "b": 2}, {})] + [ask(pending={"r0": bad}) for bad in (5, None, [], {"status": 5}, {"x": 1}, {"status": "zz"})] + [ask(more=1), ask(projection="custody", blocked=["r1"], pending={"r1": {"status": "zz"}})]
    return source, [*out, ("read_threads", {})]


GAP = {"threadId": "t1", "episodeId": "aaaabbbb-1111-4444-8888-111111111111", "currentEpoch": 7, "reason": "age", "refusedEvents": 2, "refusedBytes": 10, "extraEvents": 4, "extraBytes": 22, "now": 77}


def gaps(insert, db):
    db.execute("INSERT OR REPLACE INTO runtime_persistence_epoch(id,epoch,armed,armed_at) VALUES(1,7,1,5)")
    for t in ("t1", "t2"):
        for epoch in (5, 7):
            insert("thread_runtime_epoch_touches", thread_id=t, epoch=epoch, touched_at=40)
        insert("thread_runtime_gaps", thread_id=t, episode_id=GAP["episodeId"].upper(), refused_events=2, refused_bytes=10, reason="age", epoch=7, created_at=70)
    insert("thread_runtime_gap_notices", thread_id="t1", acknowledged_token="gap2:s5", source="suspect", reason="age", refused_events=1, refused_bytes=8, acknowledged_count=1, first_acknowledged_at=50, last_acknowledged_at=50)


@case
def acknowledged_gaps():
    changed = lambda **m: ("acknowledge_runtime_gap", {**GAP, **m})
    out = [changed(currentEpoch=6), changed(refusedEvents=0), changed(refusedBytes=0), changed(episodeId=GAP["episodeId"][:-1] + "2"), *variants("acknowledge_runtime_gap", GAP)]
    plain = GAP["episodeId"].replace("-", "")
    out += [changed(episodeId=e) for e in (plain, "{" + GAP["episodeId"] + "}", "urn:uuid:" + GAP["episodeId"], GAP["episodeId"].upper(), plain[:-1], "{" + plain + "}", GAP["episodeId"][:-1] + "g", GAP["episodeId"].replace("-", "_"), "é" * 18)]
    out += [changed(**{k: n}) for k in ("currentEpoch", "refusedEvents", "refusedBytes", "extraEvents", "extraBytes", "now") for n in (-1, SAFE + 1, 2**64 - 1)] + [changed(threadId="t2", extraEvents=SAFE), changed(threadId="t2"), changed(threadId="t2", more=1), ("acknowledge_runtime_gap", list(GAP.values()))]
    out += [("!sql", "INSERT INTO thread_runtime_gaps(thread_id,episode_id,refused_events,refused_bytes,reason,epoch,created_at) VALUES('t1','" + GAP["episodeId"] + "',2,10,'age',7,70); CREATE TRIGGER deny BEFORE UPDATE ON thread_runtime_gap_notices BEGIN SELECT RAISE(ABORT,'refused'); END"), changed()]
    return fixture(gaps), out


# --- Grants, imports, purges.

@case
def cross_host_grants():
    ref = lambda n: {"reference": n, "sourceHostId": "h", "sourceThreadId": "s"}
    grant = {"action": "grant", "receivingThreadId": "t1", "grantId": "g1", "sourceItemId": "i", "createdAt": AT, "references": [ref("remote:1"), ref("t2"), ref("remote:1")]}
    act = lambda action, **m: ("cross_host_grants", {"action": action, "receivingThreadId": "t1", "reference": "remote:1", "grantId": "g1", **m})
    out = [act("read"), *variants("cross_host_grants", grant), act("read"), act("activate"), act("read"), ("cross_host_grants", {**grant, "grantId": "g2"}), act("revoke", grantId="g2"), act("revoke"), ("cross_host_grants", {**grant, "grantId": "g3"}), act("retire"), ("cross_host_grants", {**grant, "grantId": "g4"}), act("reset"), act("read"), act("zz"), act("read", reference="none")]
    out += [("cross_host_grants", {**grant, "grantId": "g5", "references": bad}) for bad in ([ref("a"), 5], [ref("a"), {"reference": "x"}], [{**ref("b"), "sourceHostId": 5}])] + [("cross_host_grants", {**grant, "receivingThreadId": "none"})]
    out += variants("cross_host_grants", {"action": "activate", "receivingThreadId": "t1", "grantId": "g1"}) + variants("cross_host_grants", {"action": "read", "receivingThreadId": "t1", "reference": "g1"})
    return fixture(), out


def imported(id, path, session="s", agent="claude", at=AT):
    return {"id": id, "projectId": "p1", "title": "T", "agentKind": agent, "config": {"importedFrom": {"path": path, "importedAt": at}}, "sessionRef": {"providerSessionId": session}, "status": "idle", "attention": "none", "createdAt": at, "updatedAt": at}


@case
def session_imports():
    save = lambda t: ("catalog_save_thread", {"kind": "import", "expected": None, "thread": t, "sortOrder": 5})
    look = lambda **m: ("inspect_session_import", {"projectId": "p1", "threadId": "x", "path": "/s", "agentKind": "claude", "providerSessionId": "s", **m})
    out = [save(imported("a", "/s"))]
    owner = {"$": [0, "owner"]}
    settle = lambda action, id="a", owner=owner: ("settle_session_import", {"threadId": id, "action": action, "owner": owner})
    out += [look(), look(path="/other"), look(path="/other", providerSessionId="z"), look(threadId="a"), look(projectId="none"), look(threadId=None), *variants("inspect_session_import", look()[1]), save(imported("b", "/s")), save(imported("b", "/z")), save(imported("b", "/z", "q", agent="codex"))]
    second = {"$": [len(out) - 1, "owner"]}
    out += [settle("abort", owner="wrong"), settle("zz"), settle("complete"), settle("complete"), settle("abort", "b", second), settle("abort", "b", second), *variants("settle_session_import", {"threadId": "a", "action": "abort", "owner": "x"})]
    third = len(out)
    out += [save(imported("c", "/c", "c")), ("!sql", "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state) VALUES('c','own',0,'user_message','completed')"), settle("abort", "c", {"$": [third, "owner"]})]
    for key in ("createdAt", "agentKind", "sessionRef", "config"):
        out += [save({**imported("d", "/d", "d"), key: bad}) for bad in (*WRONG, {"importedFrom": {"path": "/d", "importedAt": LATER}}, {"providerSessionId": 5})]
    out += [("!sql", "UPDATE threads SET session_ref='{bad'"), look(), ("!sql", "CREATE TRIGGER no BEFORE INSERT ON app_state WHEN NEW.key LIKE 'host-session%' BEGIN SELECT RAISE(ABORT,'no marker'); END"), save(imported("e", "/e", "e"))]
    return fixture(), [*out, ("read_threads", {})]


def experiments_doc(*records, version=1):
    return json.dumps({"state": {"experiments": {r["id"]: r for r in records}}, "version": version})


def record(id="x", threads=("t1", "t2"), project="p1", **more):
    return {"id": id, "projectId": project, "title": "E", "candidates": [{"threadId": t, "agentKind": "claude", "worktreeBranch": f"b-{t}", "worktreeOwnerToken": "o"} for t in threads], **more}


def put_doc(text):
    return ("set_state", {"key": "poracode-experiments-v1", "value": text})


@case
def housekeeping():
    def more(insert, db):
        db.execute("INSERT OR REPLACE INTO runtime_persistence_epoch(id,epoch,armed,armed_at) VALUES(1,7,1,5)")
        for i in range(8):
            thread(insert, f"d{i}", done=1, done_at=[OLD, None, LATER][i % 3], updated_at=OLD if i < 5 else LATER, starred=int(i == 3), archived=int(i == 4), archived_at=OLD if i == 4 else None)
    now = {"now": LATER, "cutoff": AT, "currentEpoch": 7, "revision": {"$": [1, "revision"]}}
    out = [put_doc(experiments_doc(record(threads=("d0", "t2")))), ("inspect_thread_housekeeping", {}), ("inspect_thread_housekeeping", {"threadId": "d4", "cutoff": AT}), ("inspect_thread_housekeeping", {"threadId": "d4", "cutoff": OLD}), ("inspect_thread_housekeeping", {"threadId": "d0", "cutoff": AT}), *variants("inspect_thread_housekeeping", {"threadId": "d4", "cutoff": AT})]
    purge = lambda id, **m: ("delete_thread", {"threadId": id, "housekeeping": {"currentEpoch": 7, "cutoff": AT, "revision": {"$": [1, "revision"]}, "identity": {"$": [2, "identity"]}, **m}})
    out += [purge("d4", currentEpoch=6), purge("d4", currentEpoch=None), purge("d4", revision="x"), purge("d4", identity="x"), purge("d4", cutoff=OLD), purge("d4", cutoff=5), purge("d0"), purge("d1"), purge("d4"), purge("d4")]
    out += [("archive_done_threads", {**now, "currentEpoch": 6}), ("archive_done_threads", {**now, "revision": "x"}), *variants("archive_done_threads", now), ("archive_done_threads", now)]
    out += [x for raw in ("{bad", "[]", '{"version":2}', '{"version":1}', '{"version":1,"state":{"experiments":5}}', experiments_doc(record(threads=("a",))), experiments_doc(record(threads=("a", "a"))), experiments_doc({**record(), "id": "y", "projectId": 5}), experiments_doc()) for x in (put_doc(raw), ("inspect_thread_housekeeping", {}), ("experiment_snapshot", {}))]
    return fixture(more), [*out, ("read_threads", {})]


@case
def reclaimed_space():
    def more(insert, db):
        for i in range(600):
            insert("runtime_inline_image_blobs", blob_hash=f"{i:064x}", encoding="data_url", header="h", mime="image/png", raw_bytes=bytes(9000), inline_utf8_bytes=12000)
        item(insert, "t1", "i", 0)
        for i in (3, 500):
            insert("thread_runtime_item_image_refs", thread_id="t1", item_id="i", path_json=f'["{i}"]', blob_hash=f"{i:064x}")
    return fixture(more), [("reclaim_database_space", None)] * 4


# --- Profile and notes.

@case
def device_profile():
    ask = {"label": "Mac " + PAIR, "platform": "darwin", "now": 100, "candidateId": "dev1", "active": True, "identity": {"name": "N", "n": 1.0}}
    say = lambda **m: ("profile_snapshot", {**ask, **m})
    out = [say(candidateId=""), *variants("profile_snapshot", ask), say(now=50), ("!look", "SELECT value FROM app_state WHERE key='profile.devices'"), say(active=False, label="L2"), {**ask} and say(identity=None), ("profile_snapshot", {k: v for k, v in ask.items() if k != "identity"})]
    known = {"dev1": {"label": "A", "platform": "p", "lastActiveAt": 5, "zz": 1.0}, "b": {"label": "B", "platform": "p", "lastActiveAt": 9}, "c": {"label": "C", "platform": "p", "lastActiveAt": 9}, "d": {"label": 5}, "e": 7, "f": {"label": "F", "platform": "p", "lastActiveAt": 700}}
    look = ("!look", "SELECT * FROM app_state WHERE key LIKE 'profile%'")
    out.append(look)
    states = [json.dumps(known), "{bad", "[]", json.dumps({**known, "dev1": 5}), "{}"]
    for raw in states:
        out += [("set_state", {"key": "profile.devices", "value": raw}), say(active=False), look, say(), look]
    out += [("set_state", {"key": "profile.identity", "value": "{bad"}), ("profile_snapshot", {"label": "L", "platform": "p", "now": 1}), ("set_state", {"key": "profile.deviceId", "value": ""}), say(candidateId="dev2")]
    return fixture(), out


NOTES = {"projectId": "p1", "doc": {"type": "doc", "n": 1.0}, "todos": [{"id": "a"}], "updatedAt": LATER}


@case
def project_notes():
    def more(insert, db):
        insert("project_notes", project_id="p2", doc="{bad", todos="5", updated_at=AT, revision="r")
    read = ("read_project_notes", {"projectId": "p1"})
    out = [*variants("set_project_notes", {"notes": NOTES}), *variants("set_project_notes", NOTES), read]
    revision = {"$": [len(out) - 1, "revision"]}
    cas = lambda base, **m: ("compare_and_set_project_notes", {"projectId": "p1", "baseRevision": base, "replacement": {"doc": None, "todos": [1.0]}, "updatedAt": AT, "revision": "r1", **m})
    out += [cas(None), cas("x"), cas(5), cas(revision), cas(revision), ("set_project_notes", {"notes": NOTES}), ("set_project_notes", {"notes": {**NOTES, "doc": None, "todos": [1]}}), ("set_project_notes", {"notes": {"projectId": "p1", "todos": [1.0], "updatedAt": "z"}}), read]
    out += variants("compare_and_set_project_notes", cas("x")[1]) + [("set_project_notes", {**NOTES, "projectId": "p2"}), ("compare_and_set_project_notes", {"projectId": "p2", "baseRevision": "x", "replacement": {}}), ("set_project_notes", {**NOTES, "projectId": "none"}), cas(None, projectId="none")]
    out += [("!sql", "DELETE FROM project_notes"), ("compare_and_set_project_notes", {"projectId": "p1", "baseRevision": None, "replacement": {"doc": 5}, "updatedAt": 5}, ["revision", "updatedAt"]), ("!sql", "DELETE FROM project_notes"), cas(None), ("!sql", "CREATE TRIGGER no AFTER UPDATE ON project_notes BEGIN DELETE FROM project_notes; END"), cas({"$": [len(out) + 3, "notes", "revision"]}), read]
    return fixture(more), out


@case
def unreadable_notes():
    """Notes that cannot be read are not absent, and a deleted project gets none."""
    def more(insert, db):
        insert("project_notes", project_id="p1", doc=b"\x00\xff", updated_at=AT, revision="r")
    cas = lambda **m: ("compare_and_set_project_notes", {"projectId": "p1", "baseRevision": None, "replacement": {"doc": 1}, "updatedAt": AT, "revision": "n", **m})
    stored = ("!look", "SELECT * FROM project_notes")
    return fixture(more), [cas(), ("set_project_notes", NOTES), stored, ("!sql", "DELETE FROM project_notes; DELETE FROM projects WHERE id='p1'"), cas(), ("set_project_notes", NOTES), stored]


# --- Runs of other agents.

@case
def delegated_runs():
    def more(insert, db):
        db.execute("INSERT OR REPLACE INTO runtime_persistence_epoch(id,epoch,armed,armed_at) VALUES(1,7,1,5)")
        rows = [{"isCrossagent": True, "status": "running"}, {"isCrossagent": True, "crossagentStatus": "running"}, {"isCrossagent": True, "crossagentStatus": "done"}, {"isCrossagent": True, "serverId": "m"}, {"isSubAgent": True, "status": "success"}, {"isSubAgent": True, "status": "running", "subAgentStatus": "paused"}, {"name": "Workflow"},
                {"name": "mcp__a__b", "isSubAgent": True}, {"args": {"agentType": "x"}, "result": "kept"}, {"name": "Bash"}, {"isSubAgent": True, "status": "running", "image": SVG}]
        for t in ("t1", "t2"):
            for i, payload in enumerate(rows):
                item(insert, t, f"c{i}", i, type="tool_call", state="completed" if t == "t2" else "started", payload=json.dumps(payload))
            for i, raw in enumerate((None, "{bad", "[1]", '{"isSubAgent":true,"status":"run\\u006eing"}')):
                item(insert, t, f"r{i}", 20 + i, type="tool_call", state="completed" if t == "t2" else "started", payload=raw)
    ev = lambda kind, t, i, **m: {"type": f"item.{kind}", "threadId": t, "itemId": i, **m}
    pending = [ev("started", "t9", "n", itemType="tool_call", payload={"isSubAgent": True}), ev("started", "t9", "m", itemType="tool_call"), ev("updated", "t9", "m", payload={"name": "Workflow"}), ev("updated", "t9", "zz", payload={"isSubAgent": True}), ev("updated", "t1", "c9", payload={"isSubAgent": True}), ev("updated", "t1", "c0", payload={"status": "success"}),
               ev("started", "t1", "c1", itemType="tool_call", payload=5), ev("completed", "t1", "c5"), ev("started", "t1", "q", itemType="other", payload={"isSubAgent": True}), ev("updated", "t1", "c4", payload={"status": None})]
    out = [("capture_delegated_runs", {"includeLegacyCompleted": legacy, "pending": p}) for legacy in (True, False) for p in ([], pending, pending[::-1])] + variants("capture_delegated_runs", {"includeLegacyCompleted": True, "pending": []})
    out += [("capture_delegated_runs", {"includeLegacyCompleted": True, "pending": [bad]}) for bad in (5, {}, {"threadId": "t"}, ev("started", 5, "x"))]
    settle = {"threadId": "t1", "message": "Lost " + PAIR, "itemIds": [f"c{i}" for i in range(9)] + ["c0", "r0", "r1", "r2", "r3", "none"], "currentEpoch": 7}
    # The second call cannot be stored, so the first one still runs.
    out += [("!sql", "CREATE TRIGGER no BEFORE UPDATE ON thread_runtime_items WHEN NEW.item_id='c1' BEGIN SELECT RAISE(ABORT,'late'); END"), ("settle_delegated_runs", {**settle, "itemIds": ["c0", "c1"]}),
            ("!look", "SELECT item_id,state,payload FROM thread_runtime_items WHERE thread_id='t1' ORDER BY position"), ("!sql", "DROP TRIGGER no")]
    out += [("settle_delegated_runs", {**settle, "currentEpoch": e}) for e in (None, 6, "x")] + [("settle_delegated_runs", {**settle, "itemIds": ["c0", 5]}), *variants("settle_delegated_runs", settle, keys=["threadId", "message", "itemIds"]), ("settle_delegated_runs", {k: v for k, v in settle.items() if k != "currentEpoch"})]
    out += [("settle_delegated_runs", {**settle, "threadId": "t2", "itemIds": ["c10", "c5", "c6", "r3"]}), ("!sql", "UPDATE thread_runtime_items SET state='started' WHERE thread_id='t1'; UPDATE runtime_persistence_epoch SET armed=0"), ("settle_delegated_runs", {**settle, "currentEpoch": None, "itemIds": ["c1", "c10"]}), ("read_thread_runtime_items", {"threadId": "t1"}), ("read_thread_runtime_items", {"threadId": "t2"})]
    return fixture(more), out


# --- Snapshots and forks.

SNAPSHOT = {"threadId": "t1", "currentEpoch": 7, "gap": {"episodeId": GAP["episodeId"].upper(), "refusedEvents": 2, "refusedBytes": 10}, "items": [{"id": "a", "type": "assistant_message", "state": "completed", "payload": {"p": SVG}, "streams": {"assistant_text": "text"}}], "turns": [{"startedAt": AT, "endedAt": LATER, "anchorItemId": "a"}], "contextUsage": {"used": 9}}


@case
def snapshots():
    say = lambda **m: ("replace_thread_runtime_snapshot", {**SNAPSHOT, **m})
    out = variants("replace_thread_runtime_snapshot", SNAPSHOT) + [say(threadId="none"), say(threadId="t2", currentEpoch=None, gap=None, contextUsage=None, turns=[])]
    out += [say(gap=bad) for bad in ({}, {"episodeId": 5}, {"episodeId": None}, {"episodeId": None, "refusedEvents": 1}, {"episodeId": "x", "refusedEvents": 1, "refusedBytes": 2})] + [say(turns=[bad]) for bad in ({}, {"startedAt": "a"}, 5)] + [say(items=[bad]) for bad in ({}, {"id": ""}, {"id": "a"}, 5)]
    gap = ("!look", "SELECT thread_id,refused_events FROM thread_runtime_gaps")
    out = [*[x for n in (1, 3) for x in (say(gap={**SNAPSHOT["gap"], "refusedEvents": n}), gap)], *out]
    out += [("!sql", "CREATE TRIGGER no BEFORE DELETE ON thread_context_usage BEGIN SELECT RAISE(ABORT,'blocked reset'); END"), say(contextUsage=None, items=[]), ("read_thread_runtime_items", {"threadId": "t1"})]
    return fixture(gaps), out


@case
def forks():
    def more(insert, db):
        db.execute("UPDATE threads SET presentation_mode='gui',status='idle' WHERE id='t1'")
        insert("memory_thread_state", thread_id="t2", mode="incognito", last_item_position=0, updated_at=AT)
        db.execute("UPDATE threads SET presentation_mode='gui',status='idle' WHERE id='t2'")
        item(insert, "t2", "m", 3, type="user_message", payload='{"content":[{"kind":"text","text":"hi"}]}')
        insert("thread_completed_turns", thread_id="t2", idx=0, started_at="s", ended_at="e", anchor_item_id="m")
    event = {"type": "item.started", "itemId": "a", "itemType": "tool_call", "payload": {"diagram": SVG}}
    ask = {"threadId": "copy", "sourceThreadId": "t1", "copies": [], "currentEpoch": None, "gap": None, "sortOrder": -2, "title": "fork", "createdAt": AT}
    out = [("apply_runtime_event_batches", {"batches": [{"threadId": "t1", "events": [event]}], "origins": [[0, 0, "codex"]]}), ("append_thread_completed_turn", {"threadId": "t1", "startedAt": "s", "endedAt": "e", "anchorItemId": "a"}), ("plan_thread_fork", ask, ["proof"])]
    proof = {"proof": {"$": [2, "proof"]}}
    go = lambda **m: ("fork_thread_snapshot", {**ask, **proof, **m})
    out += [go(proof="x"), go(sortOrder=None), go(copies=5), go(copies=[{"itemId": "a", "index": 0}]), go(gap=5), ("!sql", "CREATE TRIGGER no BEFORE INSERT ON thread_fork_contexts BEGIN SELECT RAISE(ABORT,'blocked fork'); END"), go(), ("!sql", "DROP TRIGGER no"), go(), go(), ("truncate_thread_runtime_after", {"threadId": "copy", "itemId": "a"}), go(threadId="new", sourceThreadId="none")]
    second = len(out)
    other = {**ask, "threadId": "copy2", "sourceThreadId": "t2", "createdAt": ""}
    out += [("plan_thread_fork", other), ("fork_thread_snapshot", {**other, "proof": {"$": [second, "proof"]}}), *variants("fork_thread_snapshot", ask, keys=["threadId", "sourceThreadId"]), ("read_threads", {})]
    return fixture(more), out


# --- Checkpoint reverts.

REVERT = {"operationKey": "k1", "threadId": "t1", "checkpointItemId": "i1", "now": 1000}


def history(insert, db):
    for t in ("t1", "t2"):
        for i, kind in enumerate(("user_message", "assistant_message", "tool_call", "assistant_message", "assistant_message")):
            item(insert, t, f"i{i}", i, type=kind)
    for i in range(3):
        insert("thread_completed_turns", thread_id="t2", idx=i, started_at=str(i), ended_at="e", anchor_item_id=f"i{i + 1}")


def step(kind, key="k1", **m):
    return ("advance_checkpoint_revert", {**REVERT, "operationKey": key, "event": {"kind": kind, **m}})


@case
def revert_claims():
    begin = lambda **m: ("begin_checkpoint_revert", {**REVERT, **m})
    claim = lambda **m: ("claim_checkpoint_revert_operation", {**REVERT, **m})
    out = variants("begin_checkpoint_revert", {**REVERT, "projectLocationJson": "L", "configJson": "C", "explicitProjectLocationJson": "L"}) + variants("claim_checkpoint_revert_operation", {**REVERT, "operationKey": "k2", "explicitProjectLocationJson": None})
    out += [begin(threadId="t2"), begin(checkpointItemId="i2"), begin(explicitProjectLocationJson="Z"), begin(explicitProjectLocationJson=None), begin(explicitProjectLocationJson=5), begin(operationKey="k3", threadId="t2"), begin(operationKey="k4", checkpointItemId="none"), claim(operationKey="k4", checkpointItemId="none"), begin(operationKey="k4", checkpointItemId="none"), begin(operationKey="k5", checkpointItemId="i4")]
    out += [("read_checkpoint_revert", {"operationKey": k}) for k in ("k1", "k2", "k3", "k4", "none")] + variants("read_checkpoint_revert", {"operationKey": "k1"})
    broken = ["provider_phase='zz'", "files_phase='zz'", "truncate_phase='zz'", "outcome='zz'", "removed_anchors_json='{bad'", "removed_anchors_json='[5]'", "removed_anchors_json='[\"a\"]'"]
    for sql in broken:
        out += [("!sql", f"UPDATE checkpoint_revert_operations SET {sql} WHERE operation_key='k1'"), ("read_checkpoint_revert", {"operationKey": "k1"}), begin(), ("!sql", "UPDATE checkpoint_revert_operations SET provider_phase='pending',files_phase='pending',truncate_phase='pending',outcome='failed',removed_anchors_json=NULL WHERE operation_key='k1'")]
    return fixture(history), [*out, begin()]


@case
def revert_steps():
    begin = lambda k, **m: ("begin_checkpoint_revert", {**REVERT, "operationKey": k, **m})
    finish = lambda k, **m: ("finish_checkpoint_revert", {"operationKey": k, "threadId": "t1", "itemId": "i1", "now": 2000, **m})
    anchor = {"anchor": {"version": 1, "data": {"x": 1.0}}}
    kinds = ["anchored", "unsupported", "providerCompleted", "providerFailed", "providerAmbiguous", "rollbackRefused", "filesCompleted", "filesSkipped", "filesFailed"]
    r, out = random.Random(4), []
    paths = [["anchored", "providerCompleted", "filesCompleted"], ["unsupported", "rollbackRefused", "unsupported", "providerCompleted", "filesFailed", "again", "filesSkipped"], ["anchored", "providerFailed", "again", "providerAmbiguous", "filesCompleted"], ["providerFailed", "filesCompleted"], ["anchored", "rollbackRefused", "providerCompleted"], ["providerAmbiguous", "filesSkipped"]]
    for n, path in enumerate([*paths, *([r.choice([*kinds, "again"]) for _ in range(8)] for _ in range(14))]):
        k = f"p{n}"
        out += [begin(k, checkpointItemId="i3" if n % 2 else "i1"), finish(k)]
        for kind in path:
            where = {"checkpointItemId": "i3" if n % 2 else "i1"}
            out.append(begin(k, **where) if kind == "again" else ("advance_checkpoint_revert", {**REVERT, "operationKey": k, **where, "event": {"kind": kind, **(anchor if kind == "anchored" else {})}}))
        out += [("read_checkpoint_revert", {"operationKey": k})] + ([finish(k, itemId="i3")] if n % 2 else [])
    out += [step("anchored", "p0", anchor=a) for a in ({}, {"version": 2, "data": 1}, {"version": 1}, None)] + [("advance_checkpoint_revert", {**REVERT, "event": e}) for e in (*WRONG, {"kind": "zz"}, {"kind": 5}, {"kind": "anchored"}, ["unsupported"], ["anchored", 5], ["anchored"], ["unsupported", 1], ["zz"])] + variants("advance_checkpoint_revert", {**REVERT, "operationKey": "p0", "event": {"kind": "unsupported"}})
    return fixture(history), out


@case
def revert_updates():
    change = {"providerPhase": "completed", "providerAnchorJson": "A", "filesPhase": "completed", "truncatePhase": "completed", "removedAnchors": ["a"], "outcome": "completed"}
    out = [("claim_checkpoint_revert_operation", REVERT), ("claim_checkpoint_revert_operation", {**REVERT, "operationKey": "k2"})]
    for key in change:
        out += [("update_checkpoint_revert_phases", {"operationKey": "k1", "now": 5, "update": {key: bad}}) for bad in (*WRONG, "zz", ["x", 5], ["é"])]
    out += variants("update_checkpoint_revert_phases", {"operationKey": "k2", "now": 5, "update": change}) + [("update_checkpoint_revert_phases", {"operationKey": "k2", "update": {}}), ("read_checkpoint_revert", {"operationKey": "k1"}), ("read_checkpoint_revert", {"operationKey": "k2"})]
    return fixture(history), out


@case
def revert_finishes():
    ready = lambda k, provider="completed", files="completed", truncate="pending", outcome="running": f"INSERT INTO checkpoint_revert_operations VALUES('{k}','t2','i1',1,NULL,NULL,'{provider}','{files}','{truncate}',NULL,'{outcome}',1,1,NULL)"
    states = [("a",), ("b", "ambiguous"), ("c", "failed"), ("d", "completed", "failed"), ("e", "completed", "completed", "noop"), ("f", "completed", "completed", "pending", "failed"), ("g", "completed", "completed", "pending", "completed"), ("h", "pending")]
    finish = lambda k, **m: ("finish_checkpoint_revert", {"operationKey": k, "threadId": "t2", "itemId": "i1", "now": 9, **m})
    out = [("!sql", ";".join(ready(*s) for s in states) + ";UPDATE threads SET status='working',interrupted_turn='restart' WHERE id='t2'"), finish("a"), ("!sql", "UPDATE threads SET status='idle'"), finish("a", itemId="i2"), finish("a", threadId="t1"), finish("none")]
    return fixture(history), [*out, *(finish(s[0]) for s in states), *variants("finish_checkpoint_revert", finish("a")[1]), ("read_completed_turns", {"threadId": "t2"})]


# --- Experiments.

def creation(t, **more):
    return {"threadId": t, "projectId": "p1", "title": f"C {t}", "agentKind": "claude", "agentInstanceId": None, "config": {"model": "m", "n": 1.0}, "presentationMode": "gui", "worktreeBranch": f"b-{t}", "parentThreadId": None, **more}


REVISION = {"$sql": "SELECT coalesce((SELECT value FROM app_state WHERE key='poracode-experiments-v1'),'')"}


class Script:
    """Requests that use the revision and the proof of earlier replies."""

    def __init__(self):
        self.out = []

    def add(self, *requests):
        self.out += requests
        return len(self.out) - 1

    def intent(self, command, phases=("reconcile", "preflight", "apply"), minted=False, **more):
        """`minted`: the proof covers threads of this run, whose identity is random."""
        at = self.add(("experiment_snapshot", {}))
        now = {"$": [at, "revision"]}
        command = {k: now if v == "NOW" else v for k, v in command.items()}
        ask = {"baseline": now, "command": command, "now": LATER, **more}
        for phase in phases:
            extra = {"proof": {"$": [len(self.out) - 1, "proof"]}} if phase == "apply" and "proof" not in more else {}
            self.add(("experiment_intent", {**ask, "phase": phase, **extra}, *([["proof"]] if minted else [])))


@case
def experiment_life():
    def more(insert, db):
        for i in range(4):
            thread(insert, f"o{i}", sort_order=i, group_id="x" if i < 2 else None)
    s = Script()
    first = record("x", ("n1", "n2"))
    create = {"kind": "create", "experimentId": "x", "record": first, "threads": [creation("n1"), creation("n2", presentationMode=None, parentThreadId="t1", agentInstanceId="i")]}
    s.intent(create)
    s.intent(create)
    s.intent({**create, "record": {**first, "title": "other"}})
    rows = [{"threadId": "n1", "worktree": {"path": "/w/1", "branch": "b-n1"}, "groupName": "New"}, {"threadId": "n2", "fail": True}]
    second = {**first, "title": "second"}
    replace = {"kind": "replace", "experimentId": "x", "revision": "NOW", "record": second, "rows": rows}
    s.intent(replace, minted=True)
    s.intent(replace)
    s.intent({**replace, "revision": "old"})
    s.intent({**replace, "record": {**second, "title": "third"}, "revision": "old"})
    s.intent({**replace, "rows": [{"threadId": "n1", "retire": "done"}, {"threadId": "n2", "worktree": None, "groupName": None}]}, minted=True)
    for bad in ([5], [{}], [{"threadId": "t1"}], [{"threadId": "n1"}, {"threadId": "n1"}], [{"threadId": "n1", "worktree": {"path": "/x", "branch": "zz"}}], [{"threadId": "n1", "worktree": 5}]):
        s.intent({**replace, "rows": bad})
    for other in ({"projectId": "p2"}, {"candidates": first["candidates"][:1]}, {"candidates": record("x", ("n1", "n3"))["candidates"]}, {"candidates": record("x", ("n1", "n2", "n3"))["candidates"]}, {"id": "y"}):
        s.intent({**replace, "record": {**second, **other}})
    s.intent({**replace, "experimentId": "none"})
    remove = {"kind": "remove", "experimentId": "x", "revision": "NOW", "candidateDisposition": "release"}
    s.intent({**remove, "revision": "old"})
    s.intent(remove, phases=("preflight",))
    s.add(("!sql", "UPDATE threads SET project_id='p2' WHERE id='n2'"))
    s.intent(remove)
    s.add(("!sql", "UPDATE threads SET project_id='p1' WHERE id='n2'"))
    s.intent(remove)
    s.intent(remove)
    s.intent({**remove, "experimentId": "fresh"})
    s.intent({**create, "experimentId": "x2", "record": record("x2", ("m1", "m2")), "threads": [creation("m1"), creation("m2")]})
    s.add(("!sql", "INSERT INTO checkpoint_revert_operations VALUES('k','m2','i',1,NULL,NULL,'pending','pending','pending',NULL,'running',1,1,NULL)"))
    gone = {**remove, "experimentId": "x2", "candidateDisposition": "delete"}
    s.intent(gone)
    s.add(("!sql", "DELETE FROM checkpoint_revert_operations; DELETE FROM threads WHERE id='m1'"))
    s.intent({**gone, "candidateDisposition": "release"})
    s.intent(gone, minted=True)
    s.add(("read_threads", {}))
    return fixture(more), s.out


@case
def experiment_refusals():
    s = Script()
    base = {"kind": "create", "experimentId": "x", "record": record("x", ("n1", "n2")), "threads": [creation("n1"), creation("n2")]}
    for change in ({"record": record("x", ("n1", "n2"), project="none")}, {"record": record("y")}, {"record": 5}, {"record": record("x", ("a",))}, {"threads": [creation("n1")]}, {"threads": [creation("n1"), creation("n1")]}, {"threads": [creation("n1", projectId="p2"), creation("n2")]}, {"threads": [creation("n1", worktreeBranch="z"), creation("n2")]},
                   {"threads": [creation("n1", agentKind="z"), creation("n2")]}, {"record": record("x", ("t1", "t2")), "threads": [creation("t1"), creation("t2")]}):
        s.intent({**base, **change})
    s.intent(base, phases=("zz", "preflight"))
    s.intent(base, phases=("apply",), proof="wrong")
    s.intent(base, phases=("preflight", "apply"), now=5)
    s.add(*variants("experiment_intent", {"phase": "preflight", "baseline": "x", "command": base}))
    s.add(*(("experiment_intent", {"phase": "preflight", "baseline": "x", "command": {**base, key: bad}}) for key in base for bad in WRONG))
    s.add(*(("experiment_intent", {"phase": "preflight", "baseline": "x", "command": {**base, "threads": [creation("n1", **{key: bad})]}}) for key in creation("n1") for bad in WRONG))
    s.add(*(("experiment_intent", {"phase": "preflight", "baseline": "x", "command": c}) for c in ({"kind": "remove", "experimentId": "x", "revision": "r", "candidateDisposition": d} for d in ("zz", None, {"delete": None}, {"delete": 1}))))
    s.add(("!sql", "INSERT INTO app_state VALUES('poracode-experiments-v1','{bad')"))
    s.intent(base)
    s.add(("!sql", "DELETE FROM app_state; CREATE TRIGGER no BEFORE INSERT ON app_state BEGIN SELECT RAISE(ABORT,'no store'); END"))
    s.intent(base)
    s.add(("read_threads", {}))
    return fixture(), s.out


@case
def experiment_recreated():
    """The proof of a retirement does not cover a row that was made again since then."""
    s = Script()
    s.add(put_doc(experiments_doc(record("e"))), ("experiment_snapshot", {}))
    ask = {"baseline": {"$": [1, "revision"]}, "now": LATER, "command": {"kind": "remove", "experimentId": "e", "revision": {"$": [1, "revision"]}, "candidateDisposition": "delete"}}
    s.add(("experiment_intent", {**ask, "phase": "preflight"}))
    apply = ("experiment_intent", {**ask, "phase": "apply", "proof": {"$": [2, "proof"]}})
    s.add(("!sql", "UPDATE threads SET created_at='recreated' WHERE id='t1'"), apply, ("!look", "SELECT id FROM threads"), ("!sql", f"UPDATE threads SET created_at='{AT}' WHERE id='t1'"), apply)
    return fixture(), s.out


@case
def experiment_projects():
    s = Script()
    doc = json.loads(experiments_doc(record("a"), record("b", ("t3", "t4")), record("c", ("t5", "t6"), project="p2")))
    doc["state"]["experiments"]["d"] = record("z")
    s.add(put_doc(json.dumps(doc)))
    s.intent({"kind": "remove-project", "projectId": "p1", "recordIds": ["b", "c", "d", "none", "b"]})
    s.intent({"kind": "remove-project", "projectId": "p1", "recordIds": []}, phases=("apply",))
    # The proof covers the exact identity of both rows.
    s.intent({"kind": "remove", "experimentId": "a", "revision": "NOW", "candidateDisposition": "delete"}, phases=("preflight",))
    s.intent({"kind": "replace", "experimentId": "a", "revision": "NOW", "record": record("a"), "rows": [{"threadId": "t2", "retire": "done"}]}, phases=("preflight", "apply"))
    s.add(("experiment_snapshot", {"ids": ["a", 5, "none"]}), ("experiment_snapshot", {"ids": []}), ("experiment_snapshot", {"ids": None}), ("experiment_snapshot", None))
    return fixture(), s.out


@case
def experiment_checkouts():
    def more(insert, db):
        thread(insert, "g", group_id="G", worktree_path="/w", worktree_branch="")
        project(insert, "w", location_kind="wsl", location_path=None, location_distro="U", location_linux_path="/l")
    # One project and one thread at most, because Rust lists them in random order.
    doc = {**record("x", ("g", "none"), project="w"), "more": 1}
    doc["candidates"].append({**doc["candidates"][0], "threadId": "t1", "worktreeState": "removed"})
    ask = lambda **m: ("read_experiment_authority", m)
    return fixture(more), [ask(), ask(checkouts=True), put_doc(json.dumps({"version": 1, "state": {"experiments": {"x": doc, "y": 5}}})), ask(checkouts=True), ask(checkouts=True, threadId="g"), ask(threadId="t1"), ask(threadId="none"), ask(checkouts=1), put_doc("{bad"), ask(checkouts=True), ask(), ("read_experiment_authority", None)]


@case
def experiment_size():
    """A store that grew too large can only shrink."""
    s = Script()
    huge = record("big", ("a1", "a2"), note="é" * 8_400_000)
    s.add(put_doc(experiments_doc(huge, record("x", ("b1", "b2"))).replace("\\u00e9", "é")), ("experiment_snapshot", {}), ("experiment_snapshot", {"ids": ["x"]}))
    now = {"$": [2, "revision"]}
    s.add(("experiment_intent", {"phase": "apply", "baseline": now, "now": AT, "command": {"kind": "create", "experimentId": "n", "record": record("n", ("n1", "n2")), "threads": [creation("n1"), creation("n2")]}}), ("experiment_intent", {"phase": "apply", "baseline": now, "now": AT, "command": {"kind": "remove-project", "projectId": "p1", "recordIds": ["x"]}}))
    return fixture(), s.out


# --- The mirror of the renderer.

def row(kind, id, order=0, **more):
    base = {"project": {"id": id, "name": id, "location": {"kind": "posix", "path": f"/repo/{id}"}, "createdAt": AT}, "thread": {"id": id, "projectId": "p1", "title": id, "agentKind": "claude", "config": {"model": "m"}, "status": "idle", "attention": "none", "createdAt": AT, "updatedAt": AT}}[kind]
    return {kind: {**base, **more}, "sortOrder": order}


CHANGES = {"projects": [row("project", "p9", 3)], "threads": [row("thread", "t1", 4, title="new"), row("thread", "n1", 5, projectId="p9")], "deletedProjectIds": ["p2"], "deletedThreadIds": ["t2"], "projectOrder": ["p9", "p1", "none"], "threadOrder": ["n1", "t1"], "viewJson": '{"kind":"draft"}'}


def mirrored(insert, db):
    thread(insert, "q1", project_id="p2")
    thread(insert, "own", project_id="p1")
    insert("main_created_threads", thread_id="own")
    insert("main_created_threads", thread_id="t1")
    insert("project_notes", project_id="p2", updated_at=AT)
    for t in ("t2", "q1"):
        insert("checkpoint_revert_operations", operation_key=t, thread_id=t, checkpoint_item_id="i", num_turns=1, provider_phase="pending", files_phase="pending", truncate_phase="pending", outcome="running", created_at=1, updated_at=1)


@case
def mirrored_changes():
    out = variants("sync_changes", CHANGES)
    out += [("sync_changes", {**CHANGES, "projects": [bad]}) for bad in (5, {}, {"project": {}}, {"project": {}, "sortOrder": 1}, {"project": 5, "sortOrder": 1}, {"project": {"id": "z"}, "sortOrder": 1.5}, {"project": {"id": "z"}, "sortOrder": 2**64 - 1}, [{"id": "z"}, 1], [{"id": "z"}], [{"id": "z"}, 1, 2])]
    out += [("sync_changes", {**CHANGES, "threads": [bad]}) for bad in (5, {"thread": {}, "sortOrder": 1}, row("thread", "zz", projectId="none"), {"thread": {"id": 5}, "sortOrder": 1})]
    return fixture(mirrored), [*out, ("read_threads", {}), ("read_projects", {})]


@case
def mirrored_snapshot():
    whole = lambda projects, threads, view="{}": ("sync_all", {"projects": [row("project", *p)["project"] if isinstance(p, tuple) else p for p in projects], "threads": threads, "viewJson": view})
    t = lambda id, **m: row("thread", id, **m)["thread"]
    out = [whole(["x"], []), whole([{"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/repo/p1"}, "createdAt": AT}, row("project", "p2")["project"]], [t("t1", title="n"), t("q1", projectId="p2"), t("fresh")]), *variants("sync_all", {"projects": [row("project", "p1")["project"]], "threads": [t("t1")], "viewJson": "{bad"}), whole([], [])]
    return fixture(mirrored), [*out, ("read_threads", {}), ("read_projects", {})]


@case
def mirrored_duplicates():
    """The renderer forgot a project of a folder that it still shows."""
    def more(insert, db):
        db.execute("UPDATE projects SET workspace_id='cleared by the renderer' WHERE id='p1'")
        project(insert, "dup", location_path="/repo/p1/", created_at=OLD, icon="old", last_draft_config='{"model":"kept"}', worktree_base_branch="main")
        project(insert, "newer", location_path="//repo//p1", created_at=LATER)
        thread(insert, "d1", project_id="dup")
        thread(insert, "d2", project_id="newer")
        for p in ("p1", "dup"):
            insert("project_notes", project_id=p, doc=json.dumps({"type": "doc", "content": [p]}), todos=json.dumps([{"id": "a", "t": p}]), updated_at=AT)
            insert("project_repositories", project_id=p, repository_id="r", source="added", path=f"/{p}", created_at=AT, updated_at=AT)
        # Each one also has a repository and a checkout of its own, which must survive whichever project stays.
        for p in ("p1", "dup", "newer"):
            insert("project_repositories", project_id=p, repository_id=f"only-{p}", source="added", path=f"/only/{p}", created_at=AT, updated_at=AT)
            insert("worktree_repositories", worktree_path=f"/w/{p}", repository_id="", project_id=p, name="n", location_kind="posix", source_path="/s", checkout_path="/c", branch="b", base_ref="main", created_by_us=1, state="ready", operation_key="op", created_at=AT, updated_at=AT)
        insert("app_state", key="view", value='{"kind":"draft","projectId":"dup"}')
    view = json.dumps({"kind": "thread", "panes": ["draft:p1", "draft:newer#2"], "paneLayout": {"kind": "leaf", "paneId": "draft:p1"}})
    ask = ("sync_all", {"projects": [row("project", "p1", icon=None)["project"]], "threads": [row("thread", "t1")["thread"], row("thread", "x", projectId="newer")["thread"]], "viewJson": view})
    return fixture(more), [ask, ("read_projects", {}), ("read_threads", {}), ("read_state_keys", {"keys": ["view"]}), ("!look", "SELECT project_id,repository_id,path FROM project_repositories ORDER BY 1,2"), ("!look", "SELECT project_id,worktree_path FROM worktree_repositories ORDER BY 1,2"), ask, ("read_threads", {})]


@case
def deletions():
    def more(insert, db):
        mirrored(insert, db)
        item(insert, "t1", "i", 0)
        db.execute("DELETE FROM checkpoint_revert_operations WHERE operation_key='q1'")
        insert("checkpoint_revert_operations", operation_key="zz", thread_id="t2", checkpoint_item_id="i", num_turns=1, provider_phase="pending", files_phase="pending", truncate_phase="pending", outcome="running", created_at=1, updated_at=1)
        thread(insert, "held", project_id="p2")
        db.execute("UPDATE threads SET parent_thread_id='t1' WHERE id='own'")
    out = []
    for op, key, ids in (("delete_thread", "threadId", ("t2", "t1", "none")), ("delete_project", "projectId", ("p1", "p2", "none"))):
        out += [(op + suffix, {key: id}) for id in ids for suffix in ("", "_reviewed")] + variants(op, {key: "none"}) + variants(op + "_reviewed", {key: "none"})
    look = lambda ids, **m: ("read_mutation_admission", {"threadIds": ids, **m})
    looks = [look(["t2", "t1", "q1"]), look([], workspace=True), look(["held"], workspace=True), look(["held"], workspace=1), *variants("read_mutation_admission", {"threadIds": ["t2"], "workspace": True}), look(["a", 5])]
    return fixture(more), [*looks, *out, ("read_threads", {}), ("read_projects", {})]


@case
def captured_memory():
    """What a deleted thread said is kept for the memory, in the same transaction."""
    said = json.dumps({"content": [{"kind": "text", "text": "Always prefer small diffs " + PAIR}]})

    def more(insert, db):
        for t in ("m1", "m2", "m3", "m4", "n1", "n2"):
            thread(insert, t, project_id="p2" if t == "m3" else "p1")
            item(insert, t, "u", 0, type="user_message", payload=said)
            item(insert, t, "a", 1, streams='{"assistant_text":"Done as asked"}')
        insert("memory_thread_state", thread_id="m2", mode="incognito", last_item_position=-1, updated_at=AT)
        insert("app_state", key="poracode-experiments-v1", value=experiments_doc(record("x", ("n1", "n2"))))
    at = {"memorySpoolAt": LATER}
    out = [("delete_thread", {"threadId": "m1", **at}), ("delete_thread", {"threadId": "m2", **at}), ("delete_project_reviewed", {"projectId": "p2", **at}), ("sync_changes", {**CHANGES, "projects": [], "threads": [], "deletedProjectIds": [], "deletedThreadIds": ["m4"], **at})]
    s = Script()
    s.add(*out)
    s.intent({"kind": "remove", "experimentId": "x", "revision": "NOW", "candidateDisposition": "delete"}, **at)
    s.add(("!sql", "CREATE TRIGGER no BEFORE INSERT ON memory_capture_spool BEGIN SELECT RAISE(ABORT,'no memory'); END; INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at) VALUES('late','p1','T','claude','{}','idle','none','a','a'); INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES('late','u',0,'user_message','completed','" + said + "')"),
          ("delete_thread", {"threadId": "late", **at}), ("read_threads", {}))
    return fixture(more), s.out


@case
def catalog_order():
    def more(insert, db):
        for i in range(6):
            project(insert, f"o{i}", sort_order=[1, 2, 2.5, 7, 9, 11][i])
            thread(insert, f"a{i}", project_id="o0", sort_order=[0.25, 1, 2, 3.5, 4, 90][i])
            thread(insert, f"b{i}", project_id="o1", sort_order=5)
            thread(insert, f"c{i}", project_id="o2", sort_order=i // 2)
    pr = lambda id, target, where="before", **m: ("catalog_intent_v2", {"kind": "reorder-project", "projectId": id, "targetProjectId": target, "placement": where, **m})
    th = lambda ids, target, where="before", project="o0", anchor=None, **m: ("catalog_intent_v2", {"kind": "reorder-threads", "projectId": project, "anchorThreadId": anchor or (ids or ["x"])[0], "threadIds": ids, "targetThreadId": target, "placement": where, **m})
    order = [("!sql", "UPDATE projects SET sort_order=1 WHERE id='o1'"), pr("o5", "o0"), pr("o5", "o3", "after")]
    out = [pr("o0", "o4", "after"), pr("o5", "o0"), pr("o1", "o1"), pr("o1", "none"), pr("none", "o1"), pr("o0", "o1", "zz"), pr("o0", "o1", {"after": None}), *order]
    out += [th(["a0"], "a3", "after"), th(["a4", "a1"], "a0"), th(["a0", "a0"], "a1"), th(["a0"], "a1", anchor="a1"), th([], "a1"), th(["a0"], "a1", project="none"), th(["a0", "n1", "b1"], "n2"), th(["a0", "b1"], "b2"), th(["a0"], "b2"), th(["a0"], "a0"), th(["b3", "b1"], "b0", project="o1"), th(["b5"], "b2", "after", project="o1"), th(["c5"], "c0", project="o2"),
            th(["a1"], "b2", "after", scope="catalog"), th(["a1", "b2"], "c0", scope="catalog"), th(["c1"], "a5", "after", project="o2", scope="catalog"), th(["a0"], "a1", scope="zz"), th(["a2"], "a1", scope={"project": None}), th(["a0"], "a1", more=1)]
    out += [("!sql", "UPDATE threads SET sort_order='text' WHERE id='a0'"), th(["a1"], "a0"), ("!sql", "UPDATE threads SET sort_order=1 WHERE id='a0'; CREATE TRIGGER no BEFORE UPDATE OF sort_order ON threads WHEN OLD.id='a5' BEGIN SELECT RAISE(ABORT,'stuck'); END"), th(["a5"], "a1")]
    for kind in ({"kind": "project-workspace", "projectId": "o1", "workspaceId": "w"}, {"kind": "thread-workspace", "threadId": "a1", "workspaceId": "w"}, {"kind": "project-draft", "projectId": "o1", "lastDraftConfig": {"model": "m", "n": 1.0}}, pr("o0", "o1")[1], th(["a0"], "a1")[1]):
        out += variants("catalog_intent_v2", kind)
    return fixture(more), [*out, ("read_threads", {}), ("read_projects", {})]


# --- Worktrees, repositories and pull requests.

@case
def worktree_links():
    def more(insert, db):
        project(insert, "win", location_kind="windows", location_path="C:\\r")
        for i, (path, branch) in enumerate((("/w/a", "a"), ("/w/a/", "old"), ("/moved", "b"), ("/gone", "twice"), ("/main", "m"), ("/w/x", None), (None, "b"), ("/w/a\\", "a"))):
            thread(insert, f"w{i}", worktree_path=path, worktree_branch=branch)
            thread(insert, f"v{i}", project_id="win", worktree_path=path and path.replace("/", "\\").upper(), worktree_branch=branch)
    tree = lambda p, b, main=False: {"path": p, "branch": b, "isMain": main}
    trees = [tree("/w/a", "a"), tree("/w/b", "b"), tree("/one", "twice"), tree("/two", "twice"), tree("/main", "main", True), tree("/det", "detached"), tree("/w/x", ""), tree("/w/a", "second")]
    ask = {"projectId": "p1", "worktrees": trees, "location": {"kind": "posix", "path": "/repo/p1"}}
    out = [("reconcile_worktree_links", {**ask, "location": bad}) for bad in ({"kind": "posix", "path": "/x"}, {}, None, {"kind": "wsl"})] + [("reconcile_worktree_links", {"projectId": p, "worktrees": trees}) for p in ("win", "none")] + variants("reconcile_worktree_links", ask)
    out += [("reconcile_worktree_links", {"projectId": "p1", "worktrees": [bad]}) for bad in (5, {}, {"path": "/a", "branch": "b"}, {**tree("/a", "b"), "x": 1}, ["/w/z", "a", False], ["/w/z", "a"])]
    return fixture(more), [*out, ("read_threads", {})]


@case
def repositories():
    out = variants("add_project_repository", {"projectId": "p1", "repositoryId": "r1", "path": "/r"}) + [("add_project_repository", {"projectId": p, "repositoryId": r, "path": q}) for p, r, q in (("p1", "r1", "/z"), ("p1", "r2", "/r"), ("p1", "r3", "/é"), ("none", "r", "/r"))]
    patch = {"description": "D", "baseBranch": "b", "setupScript": None, "hidden": True, "copyPatterns": ["*.env", "é"]}
    ask = {"projectId": "p1", "repositoryId": "f1", "source": "found", "path": "sub", "patch": patch}
    say = lambda **m: ("patch_project_repository", {**ask, **m})
    read = ("read_project_repositories", {"projectId": "p1"})
    out += [*variants("patch_project_repository", ask), read, say(patch={"description": None}), say(source="added"), say(source="added", repositoryId="r1"), say(source="added", repositoryId="gone"), say(source="zz", repositoryId="n"), say(projectId="none"), say(patch={}), read]
    out += [say(patch={k: bad}) for k in (*patch, "zz") for bad in (*WRONG, ["a", 5])] + [read, *variants("remove_project_repository", {"projectId": "p1", "repositoryId": "r1"}), ("remove_project_repository", {"projectId": "p1", "repositoryId": "f1"})]
    out += [*variants("set_project_repository_selection", {"projectId": "p1", "repositoryIds": ["a", 5, "b"]}), ("set_project_repository_selection", {"projectId": "none", "repositoryIds": []}), read, *variants("read_project_repositories", {"projectId": "p1"})]
    for raw in ("null", "{bad", "5", '["a", 5]', '{"a":1}', " [ \"a\" , null ]"):
        out += [("!sql", f"UPDATE project_repository_selections SET repository_ids_json='{raw}'"), read]
    return fixture(), [*out, ("!sql", "UPDATE project_repository_selections SET repository_ids_json='[]'; UPDATE project_repositories SET copy_patterns_json='{bad'"), read]


WORKTREE = {"worktreePath": "/w", "repositoryId": "", "projectId": "p1", "name": "root", "locationKind": "posix", "locationDistro": None, "sourcePath": "/s", "checkoutPath": "/c", "branch": "b", "baseRef": "main", "baseCommit": None, "createdByUs": True, "state": "creating", "operationKey": "op", "copiedFiles": {"a": 1.0}}
CHECKPOINT = {"threadId": "t1", "checkpointItemId": "i1", "repositoryId": "", "locationKind": "posix", "locationDistro": None, "checkoutPath": "/c", "gitDir": "/g", "headCommit": "h", "snapshotRef": "ref", "snapshotCommit": "s", "capturedAt": AT, "baseItemId": "i0", "changedFiles": [{"p": 1.0}], "safetySnapshotRef": "safe", "restorePhase": "none"}


def saved(op, base):
    out = [(op, {"repositories": bad}) for bad in (*WRONG, [5], [None], [[]], [list(base.values())], [list(base.values())[:-1]], [[*base.values(), 1]], [{**base, "x": 1}])]
    for key in base:
        out += [(op, {"repositories": [{**base, key: bad}]}) for bad in WRONG] + [(op, {"repositories": [{k: v for k, v in base.items() if k != key}]})]
    return [*out, *variants(op, {"repositories": [base]})]


@case
def worktree_repositories():
    rows = [WORKTREE, {**WORKTREE, "repositoryId": "r", "name": "r"}, {**WORKTREE, "worktreePath": "/v", "locationKind": "wsl", "locationDistro": "U", "projectId": "gone"}]
    ask = lambda op, **m: (op + "_worktree_repositories", m)
    out = [*saved("save_worktree_repositories", WORKTREE), ask("save", repositories=rows), ask("read"), ask("read", worktreePath="/w"), ask("read", projectId="gone"), ask("save", repositories=[{**WORKTREE, "state": "ready", "copiedFiles": None}]), ask("save", repositories=[{**WORKTREE, "name": "lost"}, {**WORKTREE, "locationKind": "wsl"}]), ask("read")]
    out += variants("read_worktree_repositories", {"worktreePath": "/w", "projectId": "p1"}) + variants("delete_worktree_repositories", {"worktreePath": "/w", "repositoryId": "r"}) + [ask("delete", worktreePath="/w"), ("delete_project", {"projectId": "p1"}), ask("read"), ("!sql", "UPDATE worktree_repositories SET copied_files_json='{bad'"), ask("read"), ("!sql", "UPDATE worktree_repositories SET copied_files_json='null'"), ask("read")]
    return fixture(), out


@case
def checkpoint_repositories():
    rows = [CHECKPOINT, {**CHECKPOINT, "repositoryId": "r", "snapshotRef": "ref-r", "snapshotCommit": None}, {**CHECKPOINT, "checkpointItemId": "i2", "repositoryId": "q", "headCommit": None, "snapshotCommit": None, "changedFiles": None, "capturedAt": OLD}, {**CHECKPOINT, "threadId": "t2", "locationKind": "wsl", "locationDistro": "U", "restorePhase": "restoring"}]
    ask = lambda op, **m: (op + "_checkpoint_repositories", m)
    # Reads sort by the time of the save. Two saves can fall into one millisecond, so give each row its own time.
    apart = ("!sql", "UPDATE checkpoint_repositories SET created_at='2026-01-01T00:00:'||printf('%02d',rowid)||'.000Z'")
    phase = {"restorePhase": "restored", "threadId": "t1", "checkpointItemId": "i1", "repositoryId": "r", "safetySnapshotRef": None}
    turns = ("read_checkpoint_turns", {"threadId": "t1"})
    out = [*saved("save_checkpoint_repositories", CHECKPOINT), ask("save", repositories=rows), apart, ask("read"), turns, ask("read", unsettled=True), ask("read", unsettled=1), *variants("read_checkpoint_repositories", {"threadId": "t1", "checkpointItemId": "i2", "unsettled": False}), *variants("set_checkpoint_repository_phase", phase)]
    out += [("set_checkpoint_repository_phase", {**phase, "safetySnapshotRef": "kept"}), ("set_checkpoint_repository_phase", {"restorePhase": "prepared", "threadId": "t1", "checkpointItemId": "i1"}), ("set_checkpoint_repository_phase", {**phase, "restorePhase": "zz"}), ask("read"), *variants("read_checkpoint_turns", {"threadId": "t1"}), ask("save", repositories=[{**CHECKPOINT, "snapshotRef": None}]), ask("save", repositories=[{**CHECKPOINT, "headCommit": "lost"}, {**CHECKPOINT, "threadId": "none"}]), apart]
    out += [*variants("delete_checkpoint_repositories", {"threadId": "t1", "checkpointItemId": "i1"}), ask("delete", threadId="t1"), ("delete_thread", {"threadId": "t2"}), ("read_checkpoint_ref_cleanup", None), ("finish_checkpoint_ref_cleanup", {"refs": [{"locationKind": "posix", "locationDistro": "", "gitDir": "/g", "refName": "ref-r"}, {"locationKind": "x", "locationDistro": "none", "gitDir": "/g", "refName": "ref"}]}), ("read_checkpoint_ref_cleanup", {})]
    out += [("finish_checkpoint_ref_cleanup", {"refs": bad}) for bad in (*WRONG, [5], [{}], [{"locationKind": "a", "locationDistro": 5}], [["a", "b", "c", "d"]], [["a"]])] + [ask("save", repositories=rows[:1]), ("!sql", "UPDATE checkpoint_repositories SET changed_files_json='{bad'"), ask("read"), turns]
    return fixture(), out


LINK = {"projectId": "p1", "repository": " Owner/Repo ", "number": 5, "url": "https://x/5", "source": "agent", "linkedAt": AT, "updatedAt": AT, "headBranch": "h", "baseBranch": "b", "title": "T", "state": "open", "isDraft": False, "isInMergeQueue": True, "mergeQueue": {"position": 1.0}, "additions": 3, "deletions": -1, "checksStatus": "ok", "reviewDecision": "", "mergeable": "yes",
        "mergeStateStatus": "clean", "stack": {"n": 1.0}}


@case
def pull_requests():
    link = lambda force=None, **m: ("link_thread_pull_request", {"threadId": "t1", "link": {**LINK, **m}, **({} if force is None else {"force": force})})
    out = variants("link_thread_pull_request", {"threadId": "t1", "link": LINK, "force": False}) + [("link_thread_pull_request", {"threadId": "none", "link": LINK})]
    for key in LINK:
        out += [link(**{key: bad}) for bad in (*WRONG, -1, 0, "merged", "manual")] + [("link_thread_pull_request", {"threadId": "t1", "link": {k: v for k, v in LINK.items() if k != key}})]
    out += [link(source=s, number=6, state=st, isInMergeQueue=q) for s in ("manual", "created", "branch", "stack") for st in ("draft", "merged", "closed", None) for q in (True, False, None)]
    drop = {"threadId": "t1", "projectId": "p1", "repository": "OWNER/repo", "prNumber": 5, "url": "u", "updatedAt": LATER}
    out += [*variants("unlink_thread_pull_request", drop), link(), link(source="manual", linkedAt=LATER), ("unlink_thread_pull_request", drop), link(True), ("unlink_thread_pull_request", {**drop, "prNumber": 77, "updatedAt": ""}), ("unlink_thread_pull_request", {**drop, "threadId": "none"}), ("read_thread", {"id": "t1"})]
    snap = {"projectId": "p1", "prNumber": 5, "threadId": "t1", "repository": "owner/repo ", **{k: LINK[k] for k in ("headBranch", "baseBranch", "title", "state", "isDraft", "isInMergeQueue", "mergeQueue", "additions", "deletions", "checksStatus", "reviewDecision", "mergeable", "mergeStateStatus", "stack")}, "updatedAt": LATER}
    out.append(("link_thread_pull_request", {"threadId": "t2", "link": LINK}))
    for key in snap:
        out += [("sync_thread_pull_request_snapshots", {"snapshots": [{**snap, key: bad}]}) for bad in (*WRONG, "merged", 9)] + [("sync_thread_pull_request_snapshots", {"snapshots": [{k: v for k, v in snap.items() if k != key}]}), ("read_thread", {"id": "t1"})]
    out += [("sync_thread_pull_request_snapshots", {"snapshots": s}) for s in ([], [snap] * 200, [snap] * 201, [{"projectId": "p1", "prNumber": 5}], [snap, {"projectId": "p1"}])] + variants("sync_thread_pull_request_snapshots", {"snapshots": [snap]}) + [("read_threads", {})]
    return fixture(), out


# --- The long-lived session of --serve, which has requests of its own.

SERVED = served = Cases()


@served
def epoch_session():
    touch = {"currentEpoch": 1, "threadIds": ["t1", "none", "t1"]}
    gap = {"currentEpoch": 1, "threadId": "t1", "reason": "age", "refusedEvents": 2, "refusedBytes": 15}
    state = ("!look", "SELECT epoch,armed,armed_at IS NULL,(SELECT count(*) FROM thread_runtime_epoch_touches),(SELECT group_concat(thread_id||refused_events||reason) FROM thread_runtime_gaps) FROM runtime_persistence_epoch")
    out = [("touch_runtime_threads", touch), ("record_runtime_gap", gap), ("close_runtime_epoch", {"currentEpoch": 1, "pending": []}), ("prepare_runtime_epoch", {}), ("prepare_runtime_epoch", None), *variants("touch_runtime_threads", touch), ("touch_runtime_threads", {**touch, "threadIds": ["t1", 5]}), state]
    out += [*variants("record_runtime_gap", {**gap, "renewEpisode": True}), ("record_runtime_gap", {**gap, "refusedEvents": -1}), ("record_runtime_gap", {**gap, "refusedBytes": SAFE + 1}), ("record_runtime_gap", {**gap, "refusedEvents": SAFE}), ("record_runtime_gap", {**gap, "threadId": "none"}), ("record_runtime_gap", ["t2", "listed", 1, 2]), state]
    out += [("close_runtime_epoch", {"currentEpoch": 1, "pending": bad}) for bad in (*WRONG, [5], [{}], [gap, {**gap, "threadId": "none"}])] + [state, ("!sql", "UPDATE runtime_persistence_epoch SET epoch=2"), ("touch_runtime_threads", touch), ("!sql", "UPDATE runtime_persistence_epoch SET epoch=1")]
    return fixture(), [*out, ("close_runtime_epoch", {"currentEpoch": 1, "pending": [gap, {**gap, "threadId": "t2"}]}), state, ("prepare_runtime_epoch", {}), ("touch_runtime_threads", touch), ("close_runtime_epoch", {"currentEpoch": 1, "pending": []})]


@served
def owner_cleanup():
    def more(insert, db):
        db.executescript(f"""INSERT INTO usage_events(ts,kind,value) VALUES (1,'tokens_v2',1),(unixepoch()*1000,'tokens_v2',2);
            INSERT INTO remote_command_receipts(command_id,route,state,created_at,updated_at) VALUES ('expired','r','completed',1,1),('live','r','in_progress',1,unixepoch()*1000),('fresh','r','completed',1,unixepoch()*1000);
            INSERT INTO checkpoint_revert_operations(operation_key,thread_id,checkpoint_item_id,num_turns,provider_phase,files_phase,truncate_phase,outcome,created_at,updated_at)
              VALUES ('running','t1','i',1,'pending','pending','pending','running',1,1),('finished','t1','i',1,'failed','failed','pending','failed',1,1);
            INSERT INTO thread_cross_host_read_grants VALUES('t1','r','h','s','i','g','pending','a'),('t1','r','h','s','i','g2','active','a');""")
        whole = json.dumps({"importedFrom": {"importedAt": AT}})
        for i, (version, marker, config, id) in enumerate((v, m, c, x) for v in ("v1", "v2") for m in ("mine", "other") for c in (whole, "{}", "{bad") for x in ("import-a", "own")):
            t = f"i{i}"
            thread(insert, t, config=config if config != "{bad" else "[]")
            item(insert, t, id, 0)
            owner = db.execute("SELECT created_at,workspace_owner_incarnation FROM threads WHERE id=?", [t]).fetchone()[version == "v2"]
            insert("app_state", key=f"host-session-import-pending:{version}:{t}", value=owner if marker == "mine" else "x")
    return fixture(more), [("!sql", "CREATE TRIGGER no BEFORE UPDATE ON runtime_persistence_epoch BEGIN SELECT RAISE(ABORT,'denied'); END"), ("prepare_runtime_epoch", {}), ("!look", "SELECT count(*) FROM threads"), ("!sql", "DROP TRIGGER no"), ("prepare_runtime_epoch", {}), ("read_threads", {})]


@served
def activity_session():
    """Every change of a watched session comes with the reply, once, and only when it was committed."""
    def more(insert, db):
        gaps(insert, db)
        thread(insert, "busy", status="error", error_message="e", interrupted_turn="restart", worktree_path="/w", worktree_branch="", pr_number=4, workspace_id="w", config='{"pluginOverrides":{"a":true}}', active_turn_started_at=AT)
        thread(insert, "odd", interrupted_turn="stopped", config='{"pluginOverrides":5}', error_message="hidden", archived=1, done=1, can_resume_with_config=1)
        db.execute("UPDATE threads SET sort_order=1.5 WHERE id='odd'")
    watch = ("ping", {"activityVersion": 2})
    out = [("ping", {"activityVersion": 1}), ("touch_thread_updated_at", {"threadId": "t1", "updatedAt": LATER}), watch, watch, ("read_threads", {}), ("touch_thread_updated_at", {"threadId": "t1", "updatedAt": LATER}), ("touch_thread_updated_at", {"threadId": "t1", "updatedAt": "3"}), ("upsert_project", {"project": row("project", "n")["project"]}),
           ("upsert_thread", {"thread": row("thread", "n")["thread"]}), ("upsert_thread", {"thread": row("thread", "z", projectId="none")["thread"]}), ("acknowledge_runtime_gap", GAP), ("delete_thread", {"threadId": "t2"}), ("delete_project", {"projectId": "p1"}), ("set_state", {"key": "k", "value": "v"}), ("read_threads", {})]
    return fixture(more), out


# --- Another connection holds the lock or changes the file.

@case
def other_connection():
    """Writes report SQLITE_BUSY after the timeout, change nothing, and see what the other connection committed."""
    busy = [("set_state", {"key": "k", "value": "v"}), ("add_project_repository", {"projectId": "p1", "repositoryId": "r", "path": "/r"})]
    out = [("!lock",), busy[1], out_("x", 1), ("!unlock",), *busy, out_("x", 1), ("!sql", "UPDATE threads SET title='theirs' WHERE id='t1'; DELETE FROM threads WHERE id='t2'"), ("read_threads", {}), ("touch_thread_updated_at", {"threadId": "t2", "updatedAt": LATER}), ("set_project_notes", NOTES)]
    out += [("read_project_notes", {"projectId": "p1"}), ("!sql", "UPDATE project_notes SET todos='[9]'"), ("compare_and_set_project_notes", {"projectId": "p1", "baseRevision": {"$": [11, "revision"]}, "replacement": {}}), ("!sql", "UPDATE projects SET name='theirs' WHERE id='p1'"), ("patch_project", {"id": "p1", "createdAt": AT, "changes": {"name": {"before": "p1", "after": "mine"}}})]
    return fixture(), out
