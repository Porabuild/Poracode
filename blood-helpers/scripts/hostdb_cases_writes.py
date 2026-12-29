"""Requests for every write of hostdb-writer/writes, and the unit tests of the Rust writer that they stand for."""
import json
import random
import sys

import hostdb_run
import hostdb_writes_history
import hostdb_writes_journal
from hostdb_fixtures import AT, BINDING, Cases, LATER, NEWER, OLD, PAIR, dump_json, item, project, store, thread
from hostdb_writes_lab import WRONG, compare as COMPARE, variants

CASES = case = Cases({**hostdb_writes_history.CASES, **hostdb_writes_journal.CASES})
SERVED = hostdb_writes_journal.SERVED


def fixture(more=None):
    """Two projects, a few threads in different states, and some history."""
    def fill(insert, db):
        project(insert, "p1", sort_order=0)
        project(insert, "p2", sort_order=1, last_draft_config='{"model":"x"}', workspace_id="w")
        thread(insert, "t1", sort_order=0)
        thread(insert, "t2", sort_order=1, status="working", active_turn_started_at=AT, presentation_mode="gui", worktree_path="/w/a", worktree_branch="a")
        thread(insert, "t3", project_id="p2", sort_order=2, status="error", error_message="boom", done=1, done_at=OLD)
        for i, kind in enumerate(("user_message", "reasoning", "assistant_message", "tool_call")):
            item(insert, "t2", f"i{i}", i, type=kind)
        if more:
            more(insert, db)
    return store(fill)


# --- Projects and state.

HOME = {"path": "/home/me", "kind": "posix"}
PROJECT = {
    "id": "n1", "name": "Ünï " + PAIR, "icon": "star", "location": {"kind": "posix", "path": "/new"}, "lastDraftConfig": {"model": "m", "n": 1.0, "crew": {"version": 1, "policy": "crew-only",
    "roles": [{"id": "a", "label": "A", "selection": {"agentKind": "claude", "model": "m", "runtimeVariant": "sdk"}}]}},
    "scripts": {"actions": [], "cost": 1e-7}, "searchSettings": {"exclude": {}}, "worktreeLocation": {"kind": "sibling"}, "mcpServers": [{"id": "x"}], "ghAccount": "me",
    "worktreeBaseBranch": "main", "pinnedBranches": ["main", "dev"], "pluginOverrides": {"a": True}, "workspaceId": "w1", "disabled": True, "createdAt": AT}
WSL = {"kind": "wsl", "distro": "Ubuntu", "linuxPath": "/x", "uncPath": "\\\\wsl$\\x"}


@case
def state_writes():
    out = [*variants("set_state", {"key": "k", "value": "v"}), ("set_state", {"key": "k", "value": "é" + PAIR}), ("get_state", {"key": "k"}), ("!sql", "UPDATE app_state SET value=x'00ff' WHERE key='k'"), ("get_state", {"key": "k"})]
    return fixture(), out


@case
def home_project():
    out = variants("ensure_home_project", HOME)
    out += [("ensure_home_project", {"path": "C:\\x", "kind": "windows"}), ("ensure_home_project", {"path": "/x", "kind": "wsl"}),
            ("!sql", "UPDATE projects SET name='Saved name',sort_order=42 WHERE id='__lightcode_home__'"), ("ensure_home_project", HOME), ("read_projects", {})]
    return fixture(), out


@case
def upsert_projects():
    out = variants("upsert_project", {"project": PROJECT, "sortOrder": 7})
    for key in PROJECT:
        out += [("upsert_project", {"project": {k: v for k, v in PROJECT.items() if k != key}, "sortOrder": 1}), ("read_project", {"id": "n1"})]
        for bad in (*WRONG, 0, 1, -1, [1], {"a": None}, {"kind": "wsl"}, WSL):
            out.append(("upsert_project", {"project": {**PROJECT, key: bad}, "sortOrder": 2}))
            out.append(("read_project", {"id": "n1"}))
    return fixture(), out


@case
def refused_project():
    return fixture(), [("!sql", "CREATE TRIGGER no BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'forced project constraint'); END"), ("upsert_project", {"project": PROJECT}), ("ensure_home_project", HOME), ("read_projects", {})]


@case
def crews():
    """A complete crew gets the version that it needs. Data that this version does not know stays as it is."""
    member = {"agentKind": "claude", "model": "m"}
    role = {"id": "a", "label": "A", "selection": member}
    roles = lambda n, **m: [{**role, "id": f"r{i}", **m} for i in range(n)]
    base = {"version": 1, "policy": "crew-only", "roles": roles(1)}
    crews = [base, {**base, "roles": roles(7)}, {**base, "roles": roles(6)}, {**base, "roles": roles(1, parallel=5)}, {**base, "roles": roles(1, selection={**member, "runtimeVariant": "sdk"})}, {**base, "roles": roles(1, fallbacks=[{**member, "runtimeVariant": "sdk"}])}, {**base, "version": 2}, {**base, "version": 3},
             {**base, "version": 4}, {**base, "zz": 1, "roles": roles(7)}, {**base, "roles": roles(7, zz=1)}, {**base, "roles": roles(65)}, {**base, "name": "é" * 41, "roles": roles(7)}, {**base, "policy": "x", "roles": roles(7)}, {**base, "roles": []}, 5]
    out = []
    for i, crew in enumerate(crews):
        config = {"model": "m", "crew": crew}
        out += [("upsert_project", {"project": {**PROJECT, "id": "c", "lastDraftConfig": config}}), ("read_project", {"id": "c"}), ("upsert_thread", {"thread": {**THREAD, "id": "c", "config": config}}), ("read_thread", {"id": "c"}),
                ("catalog_intent_v2", {"kind": "project-draft", "projectId": "p1", "lastDraftConfig": config}), ("read_project", {"id": "p1"}), ("persist_thread_state", {"threadId": "t1", "status": "idle", "attention": "none", "now": AT, "config": config}), ("read_thread", {"id": "t1"})]
    return fixture(), out


@case
def pinned_branches():
    out = []
    for i, pinned in enumerate((["main"], [], None, "missing", ["a", 5], {"a": 1}, "x")):
        row = {**PROJECT, "id": f"b{i}", "pinnedBranches": pinned}
        if pinned == "missing":
            del row["pinnedBranches"]
        out += [("upsert_project", {"project": row}), ("upsert_project", {"project": {**row, "name": "again"}})]
    # An empty list clears what was stored.
    out += [("upsert_project", {"project": {**PROJECT, "id": "b0", "pinnedBranches": []}}), ("read_projects", {})]
    return fixture(), out


@case
def future_selections():
    """A selection of a newer app is never stored over, and never stored."""
    def more(insert, db):
        project(insert, "f", last_draft_config=json.dumps({"selectionBinding": NEWER}))
        project(insert, "bad", last_draft_config="{broken")
        thread(insert, "ft", config=json.dumps({"selectionBinding": NEWER}))
    out = [("upsert_project", {"project": {**PROJECT, "id": p}}) for p in ("f", "bad")]
    out += [("upsert_project", {"project": {**PROJECT, "lastDraftConfig": {"selectionBinding": b}}}) for b in (BINDING, NEWER, None, 5, {**BINDING, "x": 1})]
    out += [("upsert_thread", {"thread": {**THREAD, "id": "ft"}}), ("upsert_thread", {"thread": {**THREAD, "config": {"selectionBinding": NEWER}}})]
    out += [("catalog_intent_v2", {"kind": "project-draft", "projectId": p, "lastDraftConfig": c}) for p in ("f", "bad", "p1") for c in ({"model": "z"}, {"selectionBinding": NEWER}, None)]
    out += [("persist_thread_state", {"threadId": "ft", "status": "idle", "attention": "none", "now": AT}), ("persist_thread_state", {"threadId": "t1", "status": "idle", "attention": "none", "now": AT, "config": {"selectionBinding": NEWER}})]
    out += [("sync_changes", {**CHANGES, "projects": [{"project": {**PROJECT, "id": "f"}, "sortOrder": 0}]}), ("sync_changes", {**CHANGES, "threads": [{"thread": {**THREAD, "id": "ft"}, "sortOrder": 0}], "deletedProjectIds": ["p1"]})]
    return fixture(more), out


@case
def registration():
    def more(insert, db):
        project(insert, "w", location_kind="wsl", location_path=None, location_distro=" Ubuntu ", location_linux_path="/a//b/", location_unc_path="u")
        project(insert, "win", location_kind="windows", location_path="C:\\Work\\App\\")
        project(insert, "__lightcode_home__", location_path="/home/me")
        project(insert, "odd", location_path=None)
    new = {"project": PROJECT, "sortOrder": 4, "addedRepositories": [{"repositoryId": "r1", "path": "/r1"}, {"repositoryId": "r2", "path": "/r2"}]}
    places = [{"kind": "posix", "path": "/repo/p1/"}, {"kind": "posix", "path": "/REPO/P1"}, {"kind": "windows", "path": "c:/work//app"}, {**WSL, "distro": "ubuntu", "linuxPath": "/a/b"}, {"kind": "posix", "path": "/home/me"},
              {**WSL, "uncPath": ""}, {"kind": "posix", "path": ""}, {"kind": "mac", "path": "/x"}, {"path": "/x"}, None, 5, {"kind": "posix", "path": "/repo/p1", "remoteServerId": "r"}, {"kind": "windows", "path": "\\\\HOST\\Share\\"}]
    out = [("read_project_by_location", {"location": p}) for p in places] + [("read_project_by_location", bad) for bad in (None, {}, [])]
    out += [("register_project", {"project": {**PROJECT, "id": f"q{i}", "location": p}, "sortOrder": i}) for i, p in enumerate(places)]
    out += variants("register_project", new) + [("register_project", {**new, "project": {**PROJECT, "location": {"kind": "posix", "path": "/other"}}})]
    fresh = {**PROJECT, "id": "n2", "location": {"kind": "posix", "path": "/n2"}}
    out += [("register_project", {"project": fresh, "sortOrder": 1, "addedRepositories": bad}) for bad in ([{"repositoryId": "a", "path": "/a"}, {"repositoryId": "a", "path": "/b"}], [{"repositoryId": "a"}], [5], "x")]
    return fixture(more), [*out, ("read_projects", {}), ("read_project_repositories", {"projectId": "n1"})]


@case
def project_patches():
    def more(insert, db):
        project(insert, "full", icon="i", scripts='{"actions":[]}', mcp_servers='[{"id":"a","env":{"K":"v"}}]', pinned_branches='["x"]', plugin_overrides='{"p":true}', gh_account='"me"', worktree_base_branch="main")

    def patch(changes, id="full", created=AT):
        return ("patch_project", {"id": id, "createdAt": created, "changes": changes})
    ch = lambda before, after: {"before": before, "after": after}
    out = variants("patch_project", {"id": "full", "createdAt": AT, "changes": {"name": ch("full", "New")}})
    out += [patch({}), patch({"name": ch("x", "y")}), patch({}, "none"), patch({}, created=LATER), patch({"name": ch("New", "")}), patch({"name": ch("New", 5)}), patch({"id": ch("full", "z")}), patch({"zz": ch(None, 1)})]
    out += [patch({"name": {"before": 1}}), patch({"name": {**ch(1, 1), "x": 1}}), ("patch_project", ["full", AT, {"icon": ["i", "j"]}]), ("patch_project", ["full", AT]), ("patch_project", {"id": "full", "createdAt": AT, "changes": {}, "more": 1})]
    steps = {"icon": ("j", "k", None), "scripts": ({"actions": []}, {"actions": [1.0]}, None), "searchSettings": (None, {"exclude": {"a": True}}, None), "worktreeLocation": (None, {"kind": "x"}, None),
             "mcpServers": ([{"id": "a", "env": {"K": "v"}}], [{"id": "b"}], None), "ghAccount": ("me", {"login": "x"}, None), "worktreeBaseBranch": ("main", "dev", None), "pinnedBranches": (["x"], ["y", "z"], []),
             "pluginOverrides": ({"p": True}, {"q": False}, {}), "workspaceId": (None, "w9", None), "disabled": (None, True, False), "location": ({"kind": "posix", "path": "/repo/full"}, {"kind": "posix", "path": "/moved"}, WSL)}
    for key, (first, second, third) in steps.items():
        out += [patch({key: ch(first, second)}), patch({key: ch(second, third)}), ("read_project", {"id": "full"})]
    out += [patch({"location": ch(WSL, {"kind": "posix", "path": "/repo/p1"})}), patch({"location": ch(WSL, None)}), patch({"icon": ch(None, "z"), "name": ch("New", "Both"), "worktreeBaseBranch": ch(None, "q")}),
            ("!sql", "CREATE TRIGGER no BEFORE UPDATE OF name ON projects BEGIN SELECT RAISE(ABORT,'no name'); END"), patch({"icon": ch("z", "lost"), "name": ch("Both", "lost")}), ("!sql", "DROP TRIGGER no"), ("read_project", {"id": "full"})]
    return fixture(more), out


@case
def verbatim_paths():
    def more(insert, db):
        for i, path in enumerate(("\\\\?\\C:\\one", "\\\\?\\UNC\\host\\share", "\\\\?\\Volume{1}\\x", "C:\\two", "\\\\?\\c:\\TWO", "\\\\?\\C:", "\\\\?\\d:\\é", "\\\\.\\x", "\\\\?\\1:\\x")):
            project(insert, f"v{i}", location_kind="windows", location_path=path, sort_order=i)
        project(insert, "posix", location_path="\\\\?\\C:\\one")
    return fixture(more), [("repair_project_paths", None), ("read_projects", {}), ("repair_project_paths", {})]


# --- Threads.

THREAD = {
    "id": "n1", "projectId": "p1", "title": "Title " + PAIR, "agentKind": "claude", "config": {"model": "m", "cost": 1.0}, "status": "idle", "attention": "none", "createdAt": AT, "updatedAt": AT, "workspaceId": "w",
    "agentInstanceId": "inst", "errorMessage": "e", "threadStatusSource": "server", "canResumeWithConfig": True, "sessionRef": {"providerSessionId": "s"}, "worktreePath": "/w", "worktreeBranch": "b", "prNumber": 5, "groupId": "g",
    "groupName": "G", "parentThreadId": "t1", "forkedFrom": {"threadId": "t1"}, "archived": False, "archivedAt": LATER, "done": True, "doneAt": LATER, "starred": 1, "presentationMode": "gui", "activeTurnStartedAt": AT,
    "lastTurnStartedAt": AT, "lastTurnEndedAt": LATER}


@case
def upsert_threads():
    out = variants("upsert_thread", {"thread": THREAD, "sortOrder": 3, "replica": False, "interruptedTurn": "restart"})
    for key in THREAD:
        out.append(("upsert_thread", {"thread": {k: v for k, v in THREAD.items() if k != key}, "sortOrder": 1}))
        for bad in (*WRONG, 0, [1], {"a": None}):
            out.append(("upsert_thread", {"thread": {**THREAD, key: bad}, "sortOrder": 2}))
            if key not in ("id",):
                out.append(("read_thread", {"id": "n1"}))
    out += [("upsert_thread", {"thread": {**THREAD, "id": "n2", "status": "error"}, "replica": r, "interruptedTurn": t}) for r in (True, False, 1) for t in ("a", None, 5, {"x": 1.0})]
    out += [("upsert_thread", {"thread": {**THREAD, "id": "t1", "agentKind": "codex", "config": {"model": "z"}, "status": "error"}, "replica": r}) for r in (True, False)]
    return fixture(), [*out, ("read_threads", {})]


@case
def old_grok_threads():
    """Cursor threads become Grok threads, and a retired runtime keeps its settings."""
    def more(insert, db):
        for i, (kind, config, session) in enumerate((("cursor", {}, None), ("cursor:team", {}, {"providerSessionId": "sdk:1"}), ("cursor", {}, {"providerSessionId": "old"}), ("grok", {"runtimeVariant": "retired"}, None),
                                                     ("grok:x", {"runtimeVariant": "history-without-session"}, None), ("grok", {"runtimeVariant": "acp"}, None), ("cursor", [], None))):
            thread(insert, f"g{i}", agent_kind=kind, config=dump_json(config), session_ref=session and dump_json(session), agent_instance_id="keep", can_resume_with_config=1, presentation_mode="gui")
    out = []
    for i in range(7):
        for replica in (False, True):
            out += [("upsert_thread", {"thread": {**THREAD, "id": f"g{i}", "agentKind": "grok", "config": {"model": "new"}}, "replica": replica}), ("read_thread", {"id": f"g{i}"})]
    bound = {**BINDING, "owner": {"agentKind": "cursor:a", "presentationMode": "gui"}}
    for i, more_ in enumerate(({}, {"sessionRef": None}, {"sessionRef": {"providerSessionId": "sdk:9"}}, {"sessionRef": {"providerSessionId": ""}}, {"config": {"selectionBinding": bound}}, {"config": 5}, {"presentationMode": None}, {"config": {"runtimeVariant": "cli"}, "presentationMode": "terminal"})):
        for kind in ("cursor", "cursor:a", "cursorx", "grok", "grok:b"):
            given = {k: v for k, v in {**THREAD, "id": f"c{i}{kind}", "agentKind": kind, "config": {}, **more_}.items() if not (k == "sessionRef" and "sessionRef" not in more_)}
            out += [("upsert_thread", {"thread": given}), ("read_thread", {"id": given["id"]})]
    for i in range(7):
        for more_ in ({}, {"sessionRef": {"providerSessionId": "sdk:2"}}, {"canResumeWithConfig": False}):
            out += [("persist_thread_state", {"threadId": f"g{i}", "status": "idle", "attention": "x", "now": AT, "config": {"model": "later"}, **more_}), ("read_thread", {"id": f"g{i}"})]
    return fixture(more), out


@case
def saved_threads():
    """Launches, imports and switches only write what the caller has seen."""
    old = {"$": [0]}
    out = [("read_thread", {"id": "t1"})]
    launch = {"kind": "launch", "expected": None, "thread": THREAD, "sortOrder": 9}
    out += variants("catalog_save_thread", launch)
    switch = {"kind": "retarget", "expected": old, "thread": {**THREAD, "id": "t1", "agentKind": "codex"}}
    out += [("!sql", "UPDATE threads SET sort_order=0.125, interrupted_turn='restart' WHERE id='t1'"), ("catalog_save_thread", switch), ("catalog_save_thread", switch), ("read_threads", {})]
    again = len(out)
    out += [("read_thread", {"id": "t2"})]
    seen = {"$": [again]}
    out += [("catalog_save_thread", {"kind": k, "expected": seen, "thread": {**THREAD, "id": "t2", **m}}) for k, m in (("launch", {"projectId": "p2"}), ("retarget", {"createdAt": LATER}), ("launch", {"createdAt": LATER}), ("import", {}), ("x", {}))]
    out += [("catalog_save_thread", {"kind": "retarget", "expected": None, "thread": {**THREAD, "id": "z"}, "sortOrder": 1}), ("catalog_save_thread", {"kind": "launch", "expected": {}, "thread": {**THREAD, "id": "z"}, "sortOrder": 1}),
            ("catalog_save_thread", {"kind": "launch", "expected": None, "thread": {**THREAD, "id": "z"}, "sortOrder": 1.5}), ("!sql", "CREATE TRIGGER no BEFORE INSERT ON main_created_threads BEGIN SELECT RAISE(ABORT,'blocked'); END"),
            ("catalog_save_thread", {"kind": "launch", "expected": None, "thread": {**THREAD, "id": "z"}, "sortOrder": 1}), ("!sql", "DROP TRIGGER no"), ("read_threads", {})]
    return fixture(), out


@case
def thread_fields():
    out = variants("set_threads_done", {"threadIds": ["t1", "t3", "none", 5, "t1"], "doneAt": LATER})
    out += variants("touch_thread_updated_at", {"threadId": "t1", "updatedAt": LATER}) + [("touch_thread_updated_at", {"threadId": "t1", "updatedAt": AT})]
    out += variants("set_thread_group", {"threadId": "t1", "groupId": "g", "groupName": "G"})
    out += variants("catalog_archive_threads", {"threadIds": ["t2", "none", "t1", "t2"], "now": LATER}) + [("catalog_archive_threads", [["t3"], AT]), ("catalog_archive_threads", {"threadIds": [], "now": AT, "x": 1})]
    fields = {"title": "T" + PAIR, "updatedAt": LATER, "done": True, "doneAt": LATER, "starred": False, "archived": True, "archivedAt": None}
    out += variants("catalog_thread_patch", {"threadId": "t1", "update": fields})
    out += [("catalog_thread_patch", {"threadId": "t2", "update": {k: bad}}) for k in (*fields, "zz") for bad in (*WRONG, False, "x")] + [("catalog_thread_patch", {"threadId": "none", "update": {"title": "x"}})]
    return fixture(), [*out, ("read_threads", {})]


def edits(*changes, id="t1", **more):
    return ("catalog_thread_edit", {"threadId": id, "changes": list(changes), "now": LATER, **more})


@case
def thread_edits():
    def more(insert, db):
        thread(insert, "fin", status="finished", session_ref='{"a":1}')
        thread(insert, "badref", session_ref="{x")
        thread(insert, "arch", archived=1)
    out = variants("catalog_thread_edit", {"threadId": "t1", "changes": [{"kind": "rename", "title": "New"}], "now": LATER})
    kinds = [{"kind": "rename", "title": "é"}, {"kind": "acknowledge"}, {"kind": "acknowledge", "extra": 1}, {"kind": "set-done", "done": True}, {"kind": "set-done", "done": False}, {"kind": "set-starred", "starred": True}, {"kind": "archive"}, {"kind": "unarchive"},
             {"kind": "workspace", "workspaceId": "w"}, {"kind": "workspace", "workspaceId": None}, {"kind": "workspace", "workspaceId": 5}, {"kind": "workspace"}, {"kind": "assign-worktree", "projectId": "p1", "worktreePath": "/n", "worktreeBranch": None},
             {"kind": "assign-worktree", "projectId": "p1", "worktreePath": "/n2"}, {"kind": "rename-branch", "projectId": "p1", "worktreePath": "/n", "worktreeBranch": "bb"}, {"kind": "rename-branch", "projectId": "p2", "worktreePath": "/n", "worktreeBranch": "bb"},
             {"kind": "unassign-worktree", "projectId": "p1", "worktreePath": "/x", "worktreeBranch": "o"}, {"kind": "unassign-worktree", "projectId": "p1", "worktreePath": "/n", "worktreeBranch": "o"}, {"kind": "rename", "title": 5}, {"kind": "rename", "title": "x", "y": 1},
             {"kind": "nope"}, {"title": "x"}, {"kind": 5}, ["rename", "listed"], ["rename"], ["acknowledge"], ["acknowledge", 1], ["workspace", None, 1], [], "archive"]
    for change in kinds:
        out += [edits(change), edits(change, id="fin"), edits(change, id="none")]
    out += [edits({"kind": "assign-worktree", "projectId": "p1", "worktreePath": "/n", "worktreeBranch": "q"}, id=t) for t in ("arch", "t2", "t3")]
    out += [edits({"kind": "rename", "title": "lost"}, {"kind": "unassign-worktree", "projectId": "p1", "worktreePath": "/zz"}), edits(), edits({"kind": "rename", "title": "a"}, {"kind": "set-starred", "starred": False}, {"kind": "archive"})]
    guard = lambda ref, at=AT: {"transfer": {"updatedAt": at, "sessionRef": ref}}
    out += [edits({"kind": "rename", "title": "moved"}, id=t, **g) for t in ("fin", "badref", "none", "t2") for g in (guard({"a": 1}), guard(None), guard({"a": 1.0}), guard({"a": 1}, LATER), {"transfer": None}, {"transfer": {"updatedAt": AT}})]
    return fixture(more), [*out, ("read_threads", {})]


def owner_of(id):
    """The identity of a thread that a caller must know to edit it."""
    return {"$sql": f"""SELECT json_array(t.id, t.created_at, t.project_id, p.created_at, p.location_kind, p.location_path, p.location_distro, p.location_linux_path, p.location_unc_path,
        t.worktree_path, t.agent_kind, t.agent_instance_id, t.presentation_mode, json_extract(t.config, '$.executionEnvironment'), t.workspace_owner_incarnation, t.workspace_grant_revision)
        FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.id='{id}'"""}


@case
def owned_edits():
    def more(insert, db):
        thread(insert, "own")
        thread(insert, "env", config='{"executionEnvironment":{"kind":"wsl","n":1.50}}')
    out = [edits({"kind": "rename", "title": "a"}, id=t, expectedOwner=o) for t in ("own", "env", "none") for o in (owner_of("own"), owner_of("env"), "", None)]
    return fixture(more), [*out, edits(expectedOwner=owner_of("t1")), edits({"kind": "set-done", "done": True}, expectedOwner=owner_of("t1")), ("read_threads", {})]


@case
def group_edits():
    def more(insert, db):
        for i in range(3):
            thread(insert, f"a{i}", group_id="g", group_name="G")
        for i in range(2):
            thread(insert, f"b{i}", group_id="h", group_name="H")
        thread(insert, "e", group_id="")
    rev = {"$": [0, "revision"]}
    group = lambda **m: {"kind": "group", "revision": rev, **m}
    out = [("experiment_snapshot", {}), edits(group(groupId="n")), edits(group(groupId="n2", groupName="N", expectedGroupId="n")), edits(group(groupId="n3")), edits(group(expectedGroupId="n2")), edits(group(groupId="q"), id="e"),
           edits({"kind": "group", "revision": "old", "groupId": "z"}), edits({"kind": "group", "groupId": "z"}), edits(group(expectedGroupId="g"), id="a0"), edits(group(expectedGroupId="g", expectedSiblings=["a2"]), id="a1"), edits(group(expectedGroupId="g"), id="a1")]
    out += [edits(group(expectedGroupId="h", expectedSiblings=[]), id="b0"), edits(group(expectedGroupId="h", expectedSiblings=["b1", "b9"], all=True), id="b0"), edits(group(expectedGroupId="h", expectedSiblings=["b1"], all=True), id="b0")]
    return fixture(more), [*out, ("read_threads", {})]


@case
def interrupted_turns():
    out = []
    for value in ("restart", "error", "stopped", "", None, 5, {"a": 1.0}, True):
        out += [("upsert_thread", {"thread": {**THREAD, "id": "t1"}, "interruptedTurn": value}), ("read_thread", {"id": "t1"})]
    return fixture(), out


CHANGES = {"projects": [], "threads": [], "deletedProjectIds": [], "deletedThreadIds": [], "viewJson": "{}"}

# --- States of the supervisor.

STATE = {"threadId": "t1", "status": "working", "attention": "none", "now": LATER, "updatedAt": LATER, "agentKind": "claude", "config": {"model": "n", "x": 1.0}, "sessionRef": {"providerSessionId": "s", "executionIdentity": 1}, "canResumeWithConfig": True,
         "errorMessage": "e", "threadStatusSource": "server", "turnStopRequested": False, "interruptedTurn": "restart"}


@case
def thread_states():
    out = variants("persist_thread_state", STATE)
    for key in STATE:
        for bad in WRONG:
            out += [("persist_thread_state", {**STATE, key: bad}), ("read_thread", {"id": "t1"})]
    # Another execution of the same session replaces the reference. An equal one keeps the stored text.
    for ref in ({"providerSessionId": "s", "executionIdentity": 2}, {"providerSessionId": "s", "executionIdentity": 2, "more": 1}, {"providerSessionId": "s"}):
        out += [("persist_thread_state", {**STATE, "sessionRef": ref}), ("read_thread", {"id": "t1"})]
    return fixture(), out


@case
def turn_timing():
    """Every step between two states, with the turn that ends."""
    r = random.Random(3)
    states = ["inactive", "launching", "working", "idle", "finished", "needs_approval", "needs_reply", "error"]
    out = []
    for n in range(260):
        event = {"threadId": r.choice(["t1", "t2", "t3"]), "status": r.choice(states), "attention": r.choice(["none", "x"]), "now": f"2026-01-{r.randint(1, 28):02}T00:00:0{r.randint(0, 9)}.000Z"}
        for key, values in {"updatedAt": [f"2026-01-{r.randint(1, 28):02}T00:00:00.000Z", "zz", ""], "errorMessage": ["boom", ""], "turnStopRequested": [True, False], "interruptedTurn": ["error", None], "agentKind": ["claude", "claude", "codex"],
                            "sessionRef": [{"providerSessionId": "a"}, {"providerSessionId": "a", "executionIdentity": {"k": 1}}, None], "canResumeWithConfig": [True, False]}.items():
            if r.random() < .3:
                event[key] = r.choice(values)
        out.append(("persist_thread_state", event))
    return fixture(), [*out, ("read_completed_turns", {"threadId": "t2"}), ("read_threads", {})]


@case
def turn_records():
    def more(insert, db):
        for i, (start, end) in enumerate((("bad", None), ("2026-01-01", None), ("2026-01-01 10:00:00+02:00", AT), (None, None), (AT, LATER))):
            thread(insert, f"r{i}", status="working", active_turn_started_at=start, last_turn_ended_at=end, last_turn_started_at=start, session_ref="{bad" if i == 3 else None)
            item(insert, f"r{i}", "u", 0, type="user_message")
            item(insert, f"r{i}", "a", 1)
            item(insert, f"r{i}", "sub", 2, parent_item_id="a")
            item(insert, f"r{i}", "g", 3, type="goal")
    end = lambda t, **m: ("persist_thread_state", {"threadId": t, "status": "idle", "attention": "none", "now": LATER, **m})
    out = [end(f"r{i}") for i in range(5)] + [end("r1"), ("persist_thread_state", {"threadId": "r1", "status": "working", "attention": "none", "now": LATER}), end("r1", now="2026-01-03T00:00:00.000Z"), end("r3", sessionRef={"a": 1}), end("none")]
    out += [("!sql", "CREATE TRIGGER no BEFORE INSERT ON thread_completed_turns BEGIN SELECT RAISE(ABORT,'no turn'); END"), ("persist_thread_state", {"threadId": "r2", "status": "working", "attention": "none", "now": AT}), end("r2"), ("!sql", "DROP TRIGGER no"), end("r2")]
    return fixture(more), [*out, *[("read_completed_turns", {"threadId": f"r{i}"}) for i in range(5)], ("read_threads", {})]


# --- The unit tests of the Rust writer, and what was broken once to see each case fail. "blood:" names a test of
# writes/writes_tests.blood, and "serve:" a case that needs --serve.

RUST_TESTS = {
    "writer.rs::reopen_normalizes_legacy_and_saved_session_owners_without_rewriting_modern_rows": ["old_grok_threads", "blood:a saved session decides about the runtime of a Grok thread"],
    "writer.rs::get_state_reports_a_failed_read": ["state_writes"],
    "writer.rs::catalog_launch_and_switch_guard_identity_and_fractional_order": ["saved_threads"],
    "writer.rs::checks_boot_and_exact_counts_before_accumulating_once": ["acknowledged_gaps"],
    "writer.rs::failed_notice_restores_gap_and_old_touch": ["acknowledged_gaps"],
    "writer.rs::project_thread_notes_round_trip": ["project_notes", "upsert_threads"],
    "writer.rs::terminal_read_failure_is_not_an_absent_thread": ["failed_terminal_read"],
    "writer.rs::terminal_append_and_ledger_commit": ["terminal_parameters", "terminal_ledger", "damaged_terminals"],
    "writer.rs::upsert_project_sqlite_failure_serializes_like_better_sqlite3": ["refused_project"],
    "writer.rs::home_project_reuses_the_existing_id_and_user_metadata": ["home_project"],
    "writer.rs::sqlite_failure_codes_serialize_like_better_sqlite3": ["blood:SQLite failures carry the code that the host sorts them by", "other_connection"],
    "writer/crew.rs::pins_large_and_runtime_specific_crews_but_leaves_unknown_data_unchanged": ["crews"],
    "writer/cluster2.rs::parsed_batches_borrow_event_payloads": ["blood:batches lend the events of the request"],
    "writer/cluster2.rs::runtime_items_replace_truncate_and_turns": ["replaced_items", "turns_and_usage", "truncation"],
    "writer/cluster2.rs::runtime_usage_is_transactional_and_never_rejects_a_transcript_on_stat_failure": ["profile_counts", "failed_counts"],
    "writer/cluster2.rs::rebase_rolls_back_and_preserves_newer_refusals_and_current_touch": ["snapshots"],
    "writer/cluster2.rs::fork_rechecks_source_and_commits_context_with_image_refs_and_owner": ["forks"],
    "writer/cluster2.rs::apply_batches_externalizes_images_origins_and_usage_in_one_tx": ["inline_images", "payload_origins", "usage_calls"],
    "writer/cluster2.rs::apply_non_ascii_payload_and_historical_usage_estimate": ["item_life", "usage_prices"],
    "writer/cluster2.rs::apply_single_merge_origin_rules_and_stream_replace": ["payload_origins", "stream_limits", "streamed_text"],
    "writer/cluster2.rs::apply_batches_rolls_back_certified_on_failure": ["rolled_back_batches", "busy_batches"],
    "writer/cluster2.rs::a_pair_across_two_blocks_survives_the_return_to_json": ["pair_across_blocks"],
    "writer/cluster2.rs::failed_reads_never_count_as_a_stored_batch": ["failed_reads", "unset_streams"],
    "writer/cluster2/runtime_usage.rs::provider_names_and_paths_are_classified_without_content": ["profile_counts"],
    "writer/activity.rs::evidence_tracks_acknowledgement_and_removal": ["serve:activity_session", "blood:activity reports lost history, its acknowledgement and its removal"],
    "writer/activity.rs::projection_tracks_only_committed_changes": ["serve:activity_session", "blood:activity follows committed changes only"],
    "writer/catalog_intents.rs::drafts_require_explicit_values_and_protect_future_bindings": ["catalog_order", "future_selections"],
    "writer/catalog_intents.rs::preserves_exact_fractional_and_integer_slots": ["catalog_order"],
    "writer/catalog_intents.rs::sql_failures_roll_back_and_do_not_report_missing_rows": ["catalog_order"],
    "writer/catalog_project.rs::edits_preserve_opaque_fields_and_guard_competing_writes": ["project_patches", "other_connection"],
    "writer/catalog_project.rs::mcp_edits_compare_the_stored_definitions": ["project_patches"],
    "writer/catalog_project.rs::registration_checks_normalized_paths_and_relocation_under_lock": ["registration", "project_patches"],
    "writer/catalog_project.rs::verbatim_windows_prefixes_are_removed_without_merging_rows": ["verbatim_paths"],
    "writer/catalog_thread.rs::edits_preserve_opaque_fields_and_validate_owner_under_lock": ["thread_edits", "owned_edits"],
    "writer/catalog_thread.rs::combined_edits_roll_back_if_mirror_membership_changed": ["group_edits", "thread_edits"],
    "writer/catalog_thread.rs::group_compare_and_set_and_pair_rollback": ["group_edits"],
    "writer/delegated.rs::indexed_inventory_overlays_retired_events_and_ignores_raw_mcp": ["delegated_runs"],
    "writer/delegated.rs::settlement_rechecks_ids_and_rolls_back_the_entire_thread": ["delegated_runs"],
    "writer/grants.rs::cross_host_grant_batch_rolls_back_and_skips_local_ids": ["cross_host_grants"],
    "writer/housekeeping.rs::never_purges_a_changed_incarnation_or_after_ownership_changes": ["housekeeping"],
    "writer/imports.rs::import_collision_and_late_abort_preserve_the_first_owner": ["session_imports"],
    "writer/imports.rs::replacement_with_same_timestamp_survives_recovery": ["serve:owner_cleanup", "blood:recovery of imports keeps reused ids and continued threads"],
    "writer/imports.rs::import_row_failure_rolls_back_the_marker": ["session_imports"],
    "writer/maintenance.rs::owner_preparation_is_atomic_and_idempotent": ["serve:owner_cleanup", "blood:a new owner cleans up once, and all of it or nothing"],
    "writer/maintenance.rs::import_recovery_protects_reused_ids_and_continued_threads": ["serve:owner_cleanup", "blood:recovery of imports keeps reused ids and continued threads"],
    "writer/maintenance.rs::reclamation_is_bounded_and_keeps_referenced_images": ["reclaimed_space"],
    "writer/maintenance.rs::online_reclaim_stays_non_blocking_on_legacy_non_incremental_db": ["blood:compacting an old file turns on incremental vacuum and keeps the rest"],
    "writer/maintenance.rs::compact_database_upgrades_legacy_db_preserves_pragmas_and_is_idempotent": ["blood:compacting an old file turns on incremental vacuum and keeps the rest"],
    "writer/maintenance.rs::compact_database_drains_all_orphan_blobs_and_incremental_freelist": ["blood:compacting drains every unused image and all free pages"],
    "writer/maintenance.rs::compact_database_fails_closed_on_missing_path_and_newer_schema": ["blood:compacting refuses a missing file and a newer schema without a change"],
    "writer/maintenance.rs::compact_database_reports_checkpoint_busy_with_active_reader": ["blood:compacting reports a reader that is in the way"],
    "writer/mirror.rs::explicit_delete_rechecks_journal_and_cascade_in_transaction": ["deletions"],
    "writer/mirror.rs::capture_rechecks_project_cascade_and_commits_view_once": ["captured_memory", "mirrored_changes"],
    "writer/mirror.rs::rehomes_omitted_duplicate_and_protects_history_until_mirrored": ["mirrored_duplicates", "mirrored_snapshot"],
    "writer/mirror.rs::mirror_rejects_unknown_binding_before_delete_and_rolls_back_failed_insert": ["future_selections", "mirrored_changes"],
    "writer/mirror.rs::incremental_acknowledges_created_rows_reorders_and_releases_revert": ["mirrored_changes"],
    "writer/notes.rs::first_guarded_edit_requires_an_explicit_base": ["project_notes"],
    "writer/notes.rs::unreadable_protected_row_is_never_treated_as_absent": ["unreadable_notes"],
    "writer/notes.rs::failed_readback_rolls_back_before_reporting_success": ["project_notes"],
    "writer/notes.rs::project_disappearing_before_commit_never_creates_orphan_notes": ["unreadable_notes"],
    "writer/profile.rs::catalog_device_registration_keeps_local_id_and_remote_history": ["device_profile"],
    "writer/recovery.rs::projected_recovery_returns_committed_delta_and_masks_private_stop": ["projected_recovery"],
    "writer/recovery.rs::invalid_scope_and_blocked_update_failure_never_partially_reset_a_generation": ["recovery", "failed_recovery"],
    "writer/runtime_epoch.rs::reopens_after_crash_and_only_disarms_its_own_epoch": ["serve:epoch_session", "blood:a new session reopens after a crash, and only closes its own epoch"],
    "writer/runtime_epoch.rs::close_retries_loss_and_disarms_atomically": ["serve:epoch_session", "blood:a close stores the pending loss and the end of the epoch together"],
    "writer/terminal_recovery.rs::terminal_recovery_returns_metadata_history_and_matching_ledger": ["terminal_places", "terminal_growth"],
    "writer/terminal_recovery.rs::terminal_reset_is_atomic_scoped_and_does_not_reuse_an_old_ledger": ["terminal_ledger", "damaged_terminals"],
    "writer/terminal_recovery.rs::terminal_recovery_rejects_mismatched_identity_or_damaged_tail": ["damaged_terminals"],
    "writer/terminal_recovery.rs::terminal_watch_distinguishes_absent_cleared_and_legacy_gui_rows": ["old_terminals"],
    "writer/terminal_recovery.rs::terminal_watch_and_recovery_preserve_a_split_surrogate_at_the_window_edge": ["terminal_growth", "terminal_window"],
    "writer/terminal_recovery.rs::terminal_recovery_uses_persisted_location_and_presentation": ["terminal_places"],
    "writer/thread_state.rs::only_the_current_provider_can_close_a_turn_and_anchor_failure_rolls_back": ["turn_records", "turn_timing"],
    "writer/thread_state.rs::only_a_working_state_moves_the_activity_time": ["turn_timing"],
    "writer/worktrees.rs::worktree_windows_path_precedes_branch_and_relocation_refuses": ["worktree_links"],
    "writer/worktrees.rs::worktree_ambiguous_branch_is_not_a_move": ["worktree_links"],
    "writer/usage_pricing.rs::exact_model_amount_and_date_snapshots": ["usage_prices", "price_table", "blood:a price counts from its day, and never falls back for a listed model"],
    "writer/usage_pricing.rs::candidate_normalization_matches_the_typescript_oracle": ["usage_prices"],
    "writer/usage_pricing.rs::max_input_cap_and_long_context_tiers": ["usage_prices", "price_table"],
    "writer/usage_pricing.rs::cache_write_ttl_rules_match_the_oracle": ["usage_prices"],
    "writer/usage_pricing.rs::openrouter_fallback_and_exact_model_no_fallback": ["usage_prices", "price_table"],
    "writer/usage_pricing.rs::cost_details_serialize_estimate_last": ["usage_prices", "usage_totals"],
    "writer/thread_pull_requests.rs::upgrades_from_schema_84_and_round_trips_links_tombstones_and_snapshots": ["pull_requests"],
    "writer/repositories.rs::patches_keep_other_settings_and_null_clears_one": ["repositories"],
    "writer/repositories.rs::an_added_repository_is_unique_and_an_edit_cannot_revive_it": ["repositories"],
    "writer/repositories.rs::rows_leave_with_their_owner_but_checkouts_outlive_the_project": ["worktree_repositories"],
    "writer/repositories.rs::worktree_rows_save_whole_or_not_at_all": ["worktree_repositories"],
    "writer/repositories.rs::an_interrupted_restore_is_found_again": ["checkpoint_repositories"],
    "writer/repositories.rs::deleting_a_thread_or_cutting_history_queues_its_snapshot_refs": ["checkpoint_repositories", "truncation"],
    "writer/repositories.rs::merging_duplicate_projects_keeps_their_repositories": ["mirrored_duplicates"],
    "writer/experiment.rs::changes_all_requested_fields_once": ["experiment_life"],
    "writer/experiment.rs::retirement_does_not_cover_a_recreated_candidate": ["experiment_recreated"],
    "writer/experiment.rs::failed_store_write_rolls_back_candidate_rows": ["experiment_refusals"],
}

MUTATIONS = {
    "state_writes": "a second set_state keeps the old value",
    "home_project": "the home project starts enabled",
    "upsert_projects": "a number no longer disables a project",
    "pinned_branches": "pinned branches are stored only when the list is empty",
    "future_selections": "a stored selection of a newer app is not checked",
    "registration": "added repositories get another source",
    "project_patches": "a patch does not compare the old value",
    "verbatim_paths": "a digit counts as a drive letter",
    "upsert_threads": "the pull request number is dropped",
    "old_grok_threads": "a session of the SDK no longer sets the presentation",
    "saved_threads": "a switch loses the fractional order",
    "thread_fields": "touch accepts an equal time",
    "thread_edits": "an archived thread gets a worktree",
    "owned_edits": "the owner of an edit is not checked",
    "group_edits": "a group of three dissolves too",
    "interrupted_turns": "a marker that is not text is dropped",
    "thread_states": "another execution keeps the old session",
    "turn_timing": "entering work no longer moves the activity time",
    "turn_records": "a goal can anchor a turn",
    "terminal_parameters": "cursors beyond 2^53 are accepted",
    "terminal_ledger": "the ledger may go back",
    "terminal_growth": "401 columns count as known",
    "terminal_window": "an append of exactly the window keeps old chunks",
    "terminal_boundaries": "more than 256 boundaries stay",
    "terminal_columns": "spans are never dropped",
    "old_terminals": "a stored count of zero is valid",
    "damaged_terminals": "a missing part of the window is not noticed",
    "terminal_places": "only one leading slash is removed",
    "recovery": "old open requests stay open",
    "projected_recovery": "unchanged threads are published",
    "acknowledged_gaps": "other spellings of an id are accepted",
    "cross_host_grants": "a local thread gets a grant",
    "session_imports": "an abort deletes a continued thread",
    "housekeeping": "an open thread can be purged",
    "reclaimed_space": "the batch of a cleanup is smaller",
    "device_profile": "the first time is overwritten",
    "project_notes": "an old client overwrites guarded notes",
    "delegated_runs": "finished runs are settled again",
    "snapshots": "a snapshot clears other counts",
    "forks": "a fork loses the private mode",
    "revert_claims": "a missing checkpoint starts an operation",
    "revert_steps": "an anchored revert can be planned again",
    "revert_updates": "a settled operation can change",
    "revert_finishes": "a local revert reports the wrong outcome",
    "experiment_life": "a repeated replace is never unresolved",
    "experiment_refusals": "a candidate with another agent is accepted",
    "experiment_projects": "a record under a wrong id is removed",
    "experiment_checkouts": "removed worktrees are listed",
    "experiment_size": "a store that is too large cannot shrink",
    "mirrored_changes": "changed projects are not written",
    "mirrored_snapshot": "a removed thread stays",
    "mirrored_duplicates": "older copies of supplied projects come back",
    "deletions": "notes of a deleted project stay",
    "captured_memory": "a deleted thread is not captured",
    "catalog_order": "unchanged slots are written and counted",
    "worktree_links": "the last worktree wins for a branch",
    "repositories": "one path can be added twice",
    "worktree_repositories": "worktrees are listed in another order",
    "checkpoint_repositories": "a phase without a snapshot clears it",
    "pull_requests": "a merged pull request stays in the queue",
    "other_connection": "a stale base overwrites the notes of another connection",
    "replaced_items": "a replaced item keeps its old type",
    "replacement_clears_gaps": "lost history is still reported after a rebase",
    "turns_and_usage": "one old turn stays",
    "truncation": "a checkpoint in a restore is deleted",
    "trailing_reasoning": "a plan keeps the reasoning before it",
    "event_requests": "a refusal has another text",
    "item_life": "the items of an array are lost in a merge",
    "damaged_items": "stored usage is not merged",
    "user_requests": "a repeated request is not open again",
    "payload_origins": "a merge of two formats keeps an owner",
    "inline_images": "references of removed images stay",
    "streamed_text": "a backslash counts as one byte in JSON",
    "stream_limits": "the last pair of a head moves to the tail",
    "full_tail": "dropped text is not counted",
    "old_streams": "a longer seed is indexed",
    "odd_stream_names": "an empty replacement is not stored",
    "damaged_streams": "a damaged block is accepted",
    "empty_reasoning": "U+0085 counts as blank",
    "rolled_back_batches": "a failed batch is committed",
    "usage_totals": "a damaged total is counted",
    "usage_calls": "a corrected call forgets its earlier tokens",
    "usage_prices": "the long context starts one token early",
    "price_table": "one price differs",
    "profile_counts": "a hidden folder counts as a skill",
    "failed_counts": "failed counts are not reported",
    "busy_batches": "a busy database is not a certified rollback",
    "random_events": "an update reopens a finished item",
    "crews": "seven roles count as few",
    "extreme_numbers": "counts trap instead of wrapping",
    "failed_terminal_read": "a failed read counts as a missing thread",
    "failed_recovery": "a failed reset keeps its first half",
    "unreadable_notes": "a deleted project gets notes",
    "experiment_recreated": "the identity leaves out when the row was made",
    "refused_project": "a database failure has another name",
    "unset_streams": "NULL streams fail a batch",
    "pair_across_blocks": "every block is decoded on its own",
    "failed_reads": "a thread that cannot be read counts as missing",
    "epoch_session": "a close disarms another epoch",
    "owner_cleanup": "a running revert is forgotten",
    "activity_session": "a private stop is published",
    "blood:a new session reopens after a crash, and only closes its own epoch": "a refused session leaves a transaction open",
    "blood:a close stores the pending loss and the end of the epoch together": "every loss starts an episode",
    "blood:a new owner cleans up once, and all of it or nothing": "an interrupted command counts as done",
    "blood:recovery of imports keeps reused ids and continued threads": "a continued thread is deleted",
    "blood:activity follows committed changes only": "a delete is not reported",
    "blood:activity reports lost history, its acknowledgement and its removal": "the removal of evidence is not reported",
    "blood:compacting an old file turns on incremental vacuum and keeps the rest": "the vacuum mode stays",
    "blood:compacting drains every unused image and all free pages": "only one batch of images goes",
    "blood:compacting refuses a missing file and a newer schema without a change": "a missing file is created",
    "blood:compacting reports a reader that is in the way": "a busy checkpoint is not reported",
    "blood:a saved session decides about the runtime of a Grok thread": "an SDK session runs another runtime",
    "blood:batches lend the events of the request": "every batch gets the first events",
    "blood:SQLite failures carry the code that the host sorts them by": "one code has another name",
    "blood:a price counts from its day, and never falls back for a listed model": "a price counts before its day",
    "blood:an old receipt matches only the revert that it was made for": "the key in the command is not compared",
}


def run(rust, blood, folder):
    """Every case in both server modes, and the ones of a long session: {case: requests compared}."""
    return hostdb_run.run(__name__, COMPARE, rust, blood, folder) | hostdb_run.run(__name__, COMPARE, rust, blood, folder, ("--serve",), "SERVED")


def main(argv):
    """hostdb_cases_writes.py [--serve] <blood writer> [case ...]"""
    from lab import RUST, executable
    import tempfile
    mode = "--serve" if "--serve" in argv else "--batch"
    blood, *names = [a for a in argv if a != "--serve"]
    cases, bad = {**CASES, **(SERVED if mode == "--serve" else {})}, 0
    for name in names or cases:
        source, requests = cases[name]()
        with tempfile.TemporaryDirectory() as folder:
            found, _ = COMPARE(executable(RUST, "hostdb-writer"), blood, source, folder, requests, mode)
        bad += bool(found)
        print(f"{'FAIL' if found else 'ok  '} {name} ({len(requests)} requests)")
        for problem in found[:6]:
            print("  " + problem)
    return bad


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
