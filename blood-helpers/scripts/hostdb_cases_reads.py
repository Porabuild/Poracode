"""Requests for the catalog, schedule, fork and profile reads (hostdb-writer/reads)."""
import base64
import contextlib
from decimal import Decimal
import functools
import json
from pathlib import Path
import random
import subprocess as sp
import tempfile

import hostdb_fixtures
import hostdb_seed
from hostdb_fixtures import AT, BIG, BINDING, PAIR, SAFE, dump_json as dump, empty, project, rehearse, store
from lab import RUST, executable

WRONG = [None, 5, True, [], {}, "", 1.5]
PAIRS = PAIR * 300
# The usual thread has a model, which most of these reads would repeat in every row.
thread = functools.partial(hostdb_fixtures.thread, config="{}")


@contextlib.contextmanager
def damage(db):
    """The triggers of the workspace grants parse the config of a thread, so a damaged one needs them out of the way.
    The writers refuse a file that has lost a trigger."""
    triggers = db.execute("SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'workspace_grant%' ORDER BY rowid").fetchall()
    for name, _ in triggers:
        db.execute(f"DROP TRIGGER {name}")
    yield
    for _, sql in triggers:
        db.execute(sql)


def item(insert, thread, id, position, kind, payload=None, **row):
    insert("thread_runtime_items", **{"thread_id": thread, "item_id": id, "position": position, "type": kind, "state": "completed", "streams": "{}",
                                      "payload": payload if payload is None or isinstance(payload, (str, bytes)) else dump(payload)} | row)


def texts(op, *keys, **good):
    """Missing, null and wrong-typed values for parameters that must be text."""
    calls = [(op, None), (op, [1]), (op, {})]
    for key in keys:
        calls += [(op, good | {key: v}) for v in (*WRONG, "é😀\0x")] + [(op, {k: v for k, v in good.items() if k != key})]
    return calls


BAD_JSON = ["{", '{"a":1}}', "nul", '"\\ud800"', "[1,]", "01", "1e999", " ", "{\n \"a\": }"]


def configs():
    """Configs with and without a selection binding and a mode of this version."""
    out = ["null", "5", "[]", '"x"', "{}", '{"model":"m","mode":"plan","z":1e-7,"n":1.0,"i":18446744073709551615}']
    out += [dump({"model": "m", "mode": mode, "approvalPolicy": "x", "last": 1}) for mode in ("agent", "autopilot", "full", "", None, 5)]
    change = lambda **k: BINDING | k
    owner = lambda **k: BINDING | {"owner": BINDING["owner"] | k}
    odd = [BINDING, {}, None, 5, change(version=2), change(version=1.0), change(kind="x"), change(extra=1), change(model=""), change(model=5), change(owner=5),
           change(inertValues={}), change(inertValues=5), change(inertValues={"fast": "x"}), change(inertValues={"effort": "", "contextSize": "9", "thinking": False}),
           change(inertValues={"effort": 1}), change(inertValues={"other": True}), owner(agentKind=""), owner(agentKind=None), owner(agentInstanceId="x"),
           owner(agentInstanceId=""), owner(agentInstanceId=None), owner(presentationMode="tui"), owner(presentationMode=None), owner(x=1)]
    out += [dump({"a": 1, "selectionBinding": b, "b": 2, "mode": "plan", "c": 3}) for b in odd]
    out += [dump({"a": 1, "selectionBinding": 5, "b": 2, "mode": "bad", "c": 3, "d": 4})]
    return out


# ── Projects ──

def projects():
    columns = ("last_draft_config", "scripts", "search_settings", "worktree_location", "mcp_servers", "gh_account", "pinned_branches", "plugin_overrides")
    overrides = ['{"a":true}', '{"a":1}', '{"":true}', "{}", "[]", "[true]", "5", "null", "bad", ""]
    ids = []

    def fill(insert, db):
        def add(**row):
            ids.append(f"p{len(ids)}é")
            project(insert, ids[-1], sort_order=-len(ids) % 7, **row)
        add(**{c: '{"z":1e-7,"a":[1.0,-0.0,1e21,"é\\u0000😀"]}' for c in columns if c != "plugin_overrides"}, plugin_overrides='{"b":true,"a":false}', icon="lucide:rocket",
            worktree_base_branch="origin/main", workspace_id="w", disabled=1)
        add(**{c: "" for c in columns}, icon="", worktree_base_branch="", workspace_id="", disabled=2)
        for kind in ("windows", "posix", "wsl", "", "other"):
            add(location_kind=kind, location_distro="Ubuntu", location_linux_path="/home/é", location_unc_path="\\\\wsl$\\x")
            add(location_kind=kind, location_path=None)
        for raw in configs():
            add(last_draft_config=raw)
        for raw in overrides:
            add(plugin_overrides=raw)
        for column in columns:
            for raw in BAD_JSON:
                add(**{column: raw})
        for column in ("name", "created_at", "icon", "gh_account", "location_path"):
            add(**{column: b"\x00\xff"})
        add(disabled="text")
        db.execute("UPDATE projects SET name=CAST(x'61ff62' AS TEXT) WHERE id=?", [ids[4]])
    rehearse(fill)
    asks = [("read_project", {"id": i}) for i in dict.fromkeys(ids)] + texts("read_project", "id", id=ids[0])
    asks += [("read_projects", p) for p in ({}, None, {"limit": 1}, {"limit": 3}, {"limit": BIG}, *({"limit": v} for v in (0, -1, None, "3", 1.0, BIG + 1)))]
    asks += [("read_catalog_project_summaries", p) for p in (None, {}, {"ids": None}, {"ids": 5}, {"ids": []}, {"ids": [5]}, {"ids": [ids[0], None]}, {"ids": [ids[0], "x", ids[2], ids[0]]},
                                                             {"ids": [ids[0], ids[4]]}, {"ids": ids[5:9] + [f"none{i}" for i in range(1200)] + ids[:3]})]
    ids.clear()
    return store(fill), asks


def listed_projects():
    """The whole list in every order, and a list that stops at a damaged row."""
    def fill(insert, db):
        for i in range(12):
            project(insert, f"p{i}", sort_order=[3, 1, 1, 2][i % 4], disabled=i % 2, scripts='{"a":1}' if i < 11 else None)
        thread(insert, "t1", worktree_path="/w", sort_order=2)
    return store(fill), [("read_projects", {}), ("read_projects", {"limit": 5}), ("read_legacy_shell_catalog", {}), ("read_tray_snapshot", {})]


ICON = "data:image/png;base64,iVBORw0KGgo="
CACHE = "project-icon-cache:v1"


def icons():
    sources = [None, "", "auto", "none", "lucide:rocket", "lucide:rocket:blue-5", "lucide:Rocket", "lucide:", "lucide:a:", "lucide:a:b:c", "lucide::b", "file:a/b.png",
               "file:", "file:/a", "file:c:/a", "file:c:a", "file:a\\b", "file:a//b", "file:a/../b", "file:a/..b", "file:a/", "file:é.png", "star", "file:a\0b", "file:5:a"]
    folders = [("posix", "/repo", None, None), ("windows", "C:\\repo", None, None), ("posix", "", None, None), ("posix", None, None, None), ("other", "/o", "/mnt/c/x", "u"),
               ("wsl", "/p", "/mnt/c/Users//me/", "\\\\u"), ("wsl", None, "/mnt/c", "\\\\u"), ("wsl", None, "/mnt/C/x", "\\\\u"), ("wsl", None, "/mnt/cd/x", "\\\\u"),
               ("wsl", None, "/mnt/", "\\\\u"), ("wsl", None, "/home/x", "\\\\u"), ("wsl", None, "/home/x", None), ("wsl", None, None, "\\\\u"), ("wsl", None, "/mnt/é", "\\\\u"),
               ("wsl", None, "/mnt/c/", ""), ("wsl", None, "/mnt/z/a\\b", None)]
    roots = {0: "/repo", 1: "C:\\repo", 4: "/o", 5: "C:\\Users\\me", 6: "C:\\", 7: "\\\\u", 8: "\\\\u", 9: "\\\\u", 10: "\\\\u", 12: "\\\\u", 13: "\\\\u", 14: "C:\\", 15: "Z:\\a\\b"}
    urls = [ICON, None, "", 5, "data:image/webp;base64,AA==", "data:image/svg+xml;base64,AA==", "data:image/jpeg;base64,AA==", "data:image/x-icon;base64,AA==",
            "data:image/vnd.microsoft.icon;base64,AA==", "data:image/gif;base64,AA==", "data:image/png;base64,", "data:image/png;base64,A A", "data:image/png;base64,A-_",
            "data:image/png;base64,é", "data:image/png,AA", "DATA:image/png;base64,AA", "data:image/;base64,AA", "data:image/png;base64,A;base64,B",
            "data:image/png;base64," + "A" * (65536 - 22), "data:image/png;base64," + "A" * (65537 - 22)]
    entries, rows = {}, []
    for i, source in enumerate(sources):
        rows.append((f"s{i}", source, folders[0]))
        entries[f"s{i}"] = {"key": f"/repo|{source if source and source.startswith('file:') else 'auto'}", "dataUrl": ICON, "discoveryVersion": 1}
        rows.append((f"a{i}", source, folders[0]))
        entries[f"a{i}"] = {"key": "/repo|auto", "dataUrl": ICON, "discoveryVersion": 1}
    for i, folder in enumerate(folders):
        rows.append((f"f{i}", None, folder))
        entries[f"f{i}"] = {"key": f"{roots.get(i, '')}|auto", "dataUrl": ICON, "discoveryVersion": 1.5}
    for i, url in enumerate(urls):
        rows.append((f"u{i}", None, folders[0]))
        entries[f"u{i}"] = {"key": "/repo|auto", "dataUrl": url, "discoveryVersion": 1}
    odd = [5, None, {}, {"key": 5, "dataUrl": ICON, "discoveryVersion": 1}, {"key": "/repo|auto", "dataUrl": ICON}, {"key": "/repo|auto", "dataUrl": ICON, "discoveryVersion": "1"},
           {"key": "/repo|auto", "discoveryVersion": 1}, {"key": "/other|auto", "dataUrl": ICON, "discoveryVersion": 1}]
    for i, entry in enumerate(odd):
        rows.append((f"o{i}", None, folders[0]))
        entries[f"o{i}"] = entry
    for name in ("__lightcode_home__", "remote:x:project:__lightcode_home__", "remote:__lightcode_home__", "x:project:__lightcode_home__"):
        rows.append((name, None, folders[0]))
        entries[name] = {"key": "/repo|auto", "dataUrl": ICON, "discoveryVersion": 1}

    def fill(insert, db):
        for id, source, (kind, path, linux, unc) in rows:
            project(insert, id, icon=source, location_kind=kind, location_path=path, location_distro="U", location_linux_path=linux, location_unc_path=unc)
        insert("app_state", key=CACHE, value=dump({"version": 1, "entries": entries}))
        thread(insert, "f0", project_id="f0")
        thread(insert, "t2", project_id="f0")
    ask = {"mode": "page", "order": "manual", "limit": 200, "projectLimit": 200, "summaries": True, "caps": CAPS}
    return store(fill), [("read_project", {"id": id}) for id, *_ in rows] + [
        ("read_projects", {}), ("read_legacy_shell_catalog", {}), ("read_catalog_project_page", {"negotiation": ask}), ("read_catalog_shell", {"negotiation": ask, "projection": SHELL}),
        ("read_catalog_project_phase1", {"query": {"mode": "page", "limit": 200}}), ("read_catalog_thread_page", {"negotiation": ask, "projection": {}}),
        # The icon of a project counts towards a thread with the same id.
        *(("read_catalog_thread_page", {"negotiation": ask | {"caps": CAPS | {"softPackWireBytes": n}}, "projection": {}}) for n in range(8000, 9400, 37))]


def damaged_icon_cache(value):
    def case():
        def fill(insert, db):
            project(insert, "p1")
            insert("app_state", key=CACHE, value=value)
        return store(fill), [("read_projects", {}), ("read_project", {"id": "p1"}), ("read_catalog_project_phase1", {"query": {"mode": "page", "limit": 5}})]
    return case


GOOD_ENTRY = {"p1": {"key": "/repo/p1|auto", "dataUrl": ICON, "discoveryVersion": 1}}
CACHES = {"version2": dump({"version": 2, "entries": GOOD_ENTRY}), "version1.0": dump({"version": 1.0, "entries": GOOD_ENTRY}), "text-version": dump({"version": "1", "entries": GOOD_ENTRY}),
          "no-entries": '{"version":1}', "list": '{"version":1,"entries":[]}', "not-json": "not-json", "array": "[]", "blob": b"\xff\x00"}


# ── Threads ──

def pull_request(insert, thread, number, **row):
    insert("thread_pull_requests", **{"thread_id": thread, "project_id": "p1", "repository": "o/r", "pr_number": number, "url": "u", "source": "manual", "linked_at": AT, "updated_at": AT} | row)


def threads():
    ids = []

    def fill(insert, db):
        with damage(db):
            fill_damaged(insert, db)

    def fill_damaged(insert, db):
        def add(**row):
            ids.append(f"t{len(ids)}é")
            thread(insert, ids[-1], sort_order=-len(ids) % 5, **{k: v for k, v in row.items() if k != "additional_directories"})
            if "additional_directories" in row:
                db.execute("UPDATE threads SET additional_directories=? WHERE id=?", (row["additional_directories"], ids[-1]))
        project(insert, "p1")
        optional = ("agent_instance_id", "thread_status_source", "worktree_path", "worktree_branch", "group_id", "group_name", "parent_thread_id", "archived_at", "done_at",
                    "active_turn_started_at", "last_turn_started_at", "last_turn_ended_at", "workspace_id", "error_message")
        full = {c: f"{c} é" for c in optional}
        add(**full, status="error", can_resume_with_config=1, session_ref='{"a":1.0}', forked_from='{"version":1}', pr_number=7, archived=1, done=1, starred=1, presentation_mode="gui",
            interrupted_turn="restart", additional_directories='[{"kind":"posix","path":"/é"}]')
        add(**{c: "" for c in optional}, status="error", session_ref="", forked_from="", archived=2, done=2, starred=2, can_resume_with_config=2, presentation_mode="other", interrupted_turn="")
        for turn in ("error", "stale", "Restart"):
            add(**full, status="idle", interrupted_turn=turn)
        for raw in configs() + BAD_JSON + [""]:
            add(config=raw)
        for column in ("session_ref", "forked_from"):
            for raw in BAD_JSON:
                add(**{column: raw})
        for raw in BAD_JSON + ["", "{}", "5", dump([1] * 16), dump([1] * 17)]:
            add(additional_directories=raw)
        for number in (-5, BIG, "text", 1.5):
            add(pr_number=number)
        for column in ("title", "archived_at", "archived", "updated_at"):
            add(**{column: b"\x00\xff"})
        pull_request(insert, ids[0], 1)
        pull_request(insert, ids[0], 2, linked_at="2026-01-02", head_branch="h", base_branch="b", title="", state="open", is_draft=1, is_in_merge_queue=1, merge_queue_json='{"z":1.0}', additions=0,
                     deletions=5, checks_status="PENDING", review_decision="APPROVED", mergeable="MERGEABLE", merge_state_status="CLEAN", stack_json='{"a":[]}')
        for i, state in enumerate(("draft", "merged", "closed", "Open", "", None)):
            pull_request(insert, ids[0], i + 3, state=state, head_branch="", base_branch="", title="é", merge_queue_json=("[]", "bad", "5", "null", "", None)[i],
                         stack_json=("{", "[]", "{}", "", "1", None)[i], additions=-1, deletions=-1, checks_status="", review_decision="", mergeable="", merge_state_status="")
        pull_request(insert, ids[0], 99, dismissed=1)
        for i in range(205):
            pull_request(insert, ids[1], i + 1)
        pull_request(insert, ids[2], 1, title=b"\xff")
    rehearse(fill)
    names = list(ids)
    ids.clear()
    return store(fill), [("read_thread", {"id": i}) for i in names] + texts("read_thread", "id", id=names[0]) + [
        ("read_threads", {}), ("read_threads", None), ("read_tray_snapshot", {}), ("read_thread_context", {"id": names[0]}), ("read_notification_info", {"id": names[0]})]


def many_threads(insert, db, count=25):
    """Threads of several projects with equal and different order keys, and with items."""
    for i in range(4):
        project(insert, f"p{i + 1}", sort_order=i // 2, location_kind=("posix", "windows", "wsl", "wsl")[i], location_distro=("U", None, "Ubuntu", "Ubuntu")[i], disabled=0)
    for i in range(count):
        id = f"t{i * 7 % count:02}"
        thread(insert, id, project_id=f"p{i % 4 + 1}", sort_order=(i // 3) - 2, status=("idle", "working", "error")[i % 3], archived=i % 5 == 0, title="é😀\n\"" * (i % 4), config=dump({"model": "m" * i}),
               archived_at="2026-01-05" if i % 10 == 0 else None, created_at=f"2026-01-{i % 6 + 1:02}", updated_at=f"2026-02-{i % 7 + 1:02}", worktree_path=(None, "", "/w/é")[i % 3], worktree_branch=("", "b")[i % 2],
               thread_status_source=(None, "", "server")[i % 3], error_message="boom")
        for k in range(i % 3):
            item(insert, id, f"i{k}", k, "assistant_message", {}, state=("completed", "updated", "other")[i % 3])
        if i % 2:
            insert("thread_context_usage", thread_id=id, usage=('{"usedTokens":1e-7}', "[1.0]", "5", "bad", "")[i % 5])
        if i % 4 == 0:
            pull_request(insert, id, i + 1)


def thread_list():
    return store(many_threads), [("read_threads", {}), ("read_tray_snapshot", {}), ("read_legacy_shell_catalog", {}), ("integrity_check", {}), ("quick_check", None)]


def cursor(prefix, value):
    raw = value if isinstance(value, bytes) else dump(value).encode()
    return prefix + base64.urlsafe_b64encode(raw).decode().rstrip("=")


def cursors(prefixes, good):
    """Cursors of every form, right and wrong."""
    out = [None, "", 5, {}, "x"]
    for prefix in prefixes:
        out += [prefix, prefix + "=", prefix + "e30", prefix + "e30=", prefix + "e31", prefix + "ab c", prefix + "e+/_", prefix + "A" * 4093, prefix + "é"]
        out += [cursor(prefix, v) for v in good]
        out += [cursor(prefix, v) for v in ({}, [], 5, {"s": 1}, {"i": "a"}, {"s": 1.5, "i": "a"}, {"s": "1", "i": "a"}, {"s": 1, "i": ""}, {"s": 1, "i": 5}, {"s": SAFE, "i": "a"}, {"s": SAFE + 1, "i": "a"},
                                            {"s": -SAFE, "i": "a"}, {"s": -SAFE - 1, "i": "a"}, {"f": "", "i": "a"}, {"u": "", "i": "a"}, {"c": 5, "i": "a"}, b"\xff", b'{"s":1,"i":"\xff"}', b"{bad")]
        out += [cursor(prefix, {"s": 1, "i": "x" * 3100}), cursor(prefix, {"s": 0, "i": "x" * 3040})]
    return out


def thread_pages():
    places = [{"s": n, "i": i} for n in (-2, 0, 3) for i in ("t00", "t07", "zz", "é")]
    asks = [{"limit": n} for n in (1, 2, 24, 25, 26, 200, *WRONG, 0, 201, -1)] + [{"limit": 3, "cursor": c} for c in cursors(["tp1.", "tu2."], places)]
    asks += [{"limit": 5, "projectId": p} for p in ("p1", "none", *WRONG)] + [{"limit": 2, "projectId": "p2", "cursor": cursor("tp1.", p)} for p in places]
    asks = [{"query": q} for q in asks] + [None, {}, {"query": None}, {"query": 5}]
    return store(many_threads), [(op, a) for a in asks for op in ("read_threads_page", "read_legacy_thread_catalog")]


def equal_positions():
    """Several items at the highest position: the first one that was stored is the latest."""
    def fill(insert, db):
        project(insert, "p1")
        thread(insert, "t1")
        thread(insert, "t2", archived=1)
        for id, position in (("z", 5), ("a", 5), ("m", 5), ("low", 1)):
            item(insert, "t1", id, position, "goal", {})
            item(insert, "t2", id, position, "goal", {})
    return store(fill), [("read_legacy_thread_catalog", {"query": {"limit": 5}}), ("read_legacy_shell_catalog", {})]


MIXED = [(2**53 + 1, "a"), (2.5, "b"), (2, "c"), (2.5, "d"), (3, "e"), (0.1 + 0.2, "f"), (-1.5, "g"), (-(2**53) - 3, "h"), (2, "i"), (1e300, "j"), (5e-324, "k"), (0, "l"), (1e19, "m"), (float("inf"), "n"),
         (-float("inf"), "o"), (1 / 3, "p"), (SAFE + 0.0, "q"), (2.0000000000000004, "r"), (BIG, "s"), (-BIG - 1, "t"), (-1e-7, "u")]


def order_cursor(prefix, order, id):
    near = max(-SAFE, min(SAFE, order if isinstance(order, int) else int(order) if abs(order) < 1e18 else SAFE if order > 0 else -SAFE))
    text = str(order) if isinstance(order, int) or order in (float("inf"), -float("inf")) else format(Decimal(repr(order)), "f")
    return cursor(prefix, {"s": near, "i": id} | ({} if order == near and isinstance(order, int) else {"k": text}))


def mixed_orders():
    """Fractional orders are valid, and every cursor behind one has to be accepted."""
    def fill(insert, db):
        for order, id in MIXED:
            project(insert, id, sort_order=order)
            thread(insert, id, project_id="a", sort_order=order)
    good = negotiations()[0]
    asks = [("read_projects", {}), ("read_threads", {}), ("read_legacy_shell_catalog", {"query": {"threadListLimit": 4}})]
    odd = [{"s": 2, "i": "c", "k": k} for k in ("2.5", "2", "", "nan", "NaN", "-inf", "infinity", "1e400", "x", " 2.5", "+2.5", ".5", "5.", "0x1", "1_0", "9223372036854775808", 2.5, None, True)] + [{"i": "c", "k": "2.5"}, {"s": 2.5, "i": "c"}, {"s": SAFE + 1, "i": "c", "k": "1"}]
    for page in [None, *(functools.partial(order_cursor, order=order, id=id) for order, id in MIXED), *(functools.partial(cursor, value=v) for v in odd)]:
        for n in (1, 3, 30):
            at = lambda prefix: {"cursor": page(prefix)} if page else {}
            asks += [(op, {"query": {"limit": n} | at("tp1.")}) for op in ("read_threads_page", "read_legacy_thread_catalog")]
            asks += [("read_catalog_thread_page", {"negotiation": good | {"limit": n, "summaries": False}, "projection": {}} | at("tp1.")), ("read_catalog_project_page", {"negotiation": good | {"projectLimit": n}} | at("pj1.")),
                     ("read_catalog_project_phase1", {"query": {"mode": "page", "limit": n} | at("pj1.")})]
    asks += [("read_catalog_shell", {"negotiation": good | {"limit": n, "projectLimit": n}, "projection": SHELL}) for n in range(1, 22)]
    asks += [(op, {"negotiation": good | {"mode": "inventory", "limit": 5, "projectLimit": 5, "inventoryIds": ids}, "projection": {}}) for op in ("read_catalog_thread_page", "read_catalog_project_page") for ids in (True, False)]
    asks += [("read_catalog_thread_page", {"negotiation": good | {"limit": 20, "caps": CAPS | {"maxWireBytes": n}}, "projection": {}}) for n in range(900, 9000, 800)]
    return store(fill), asks


def damaged_page():
    """The summaries come before the rows are parsed, so their failure is the one that shows."""
    def fill(insert, db):
        project(insert, "p1")
        with damage(db):
            for i, config in enumerate(("{}", "{}", "{bad", "{}", "{}")):
                thread(insert, f"t{i}", sort_order=i, config=config)
        thread(insert, "t8", sort_order=8, title=b"\xff")
        thread(insert, "t9", sort_order="x")
        item(insert, "t3", "i", 1, b"\xff")
    ops = ("read_threads_page", "read_legacy_thread_catalog")
    return store(fill), [(op, {"query": {"limit": n}}) for op in ops for n in (1, 2, 3, 4, 5, 6, 7)] + [("read_legacy_shell_catalog", {"query": {"threadListLimit": n}}) for n in (1, 3)] + [("read_threads", {})]


# ── State, notes and lookups ──

def state():
    def fill(insert, db):
        for key, value in {"a": "1", "é😀": "Ü\0", "": "blank", "null": "null"}.items():
            insert("app_state", key=key, value=value)
    ask = [{"keys": k} for k in ([], ["b", "missing", "a"], ["a", "a"], ["é😀", "", "null"], [1], ["a", None], None, 5, {})]
    return store(fill), texts("get_state", "key", key="a") + [("get_state", {"key": k}) for k in ("é😀", "", "null", "none")] + [("read_state_keys", a) for a in (None, {}, *ask)]


def unreadable_state():
    """A failed read is an error. Null means that nobody stored the key."""
    def fill(insert, db):
        insert("app_state", key="blob", value=b"\x00\xff")
        db.execute("INSERT INTO app_state(key,value) VALUES('text',CAST(x'61ff' AS TEXT))")
    return store(fill), [("get_state", {"key": "blob"}), ("get_state", {"key": "text"}), ("get_state", {"key": "none"}), ("read_state_keys", {"keys": ["text"]}), ("read_state_keys", {"keys": ["blob"]})]


def notes():
    def fill(insert, db):
        project(insert, "p1")
        for i, (doc, todos, revision) in enumerate([(None, "[]", None), ('{"type":"doc","n":1.0}', '[{"id":"a"}]', "r"), ("bad", "bad", ""), ("", "{}", None), ("5", "5", "é😀"), ("null", "null", "x")]):
            project(insert, f"n{i}")
            insert("project_notes", project_id=f"n{i}", doc=doc, todos=todos, updated_at=AT, revision=revision)
        insert("project_notes", project_id="gone", updated_at=AT)
        insert("project_notes", project_id="blob", updated_at=b"\xff")
    ids = ["p1", "gone", "none", "blob", *(f"n{i}" for i in range(6))]
    return store(fill), texts("read_project_notes", "projectId", projectId="p1") + [("read_project_notes", {"projectId": i, "requireProject": r}) for i in ids for r in (True, False, 1, None)]


def lookups():
    limit = [["t00"] * 1 + [f"x{i}" for i in range(n)] for n in (199, 200)]
    lists = [["t02", "none", "t01"], [], ["t01", "t01"], [0], [""], ["é" * 512], ["é" * 513], ["😀" * 256], ["😀" * 257], *limit, None, 5, {}, "x"]
    asks = [("read_catalog_membership", p) for p in (None, [], {}, *({"threadIds": v} for v in lists), *({"threadIds": ["t01"], "projectIds": v} for v in ([], ["p1", "p9"], None, [1])))]
    for key, op in (("kind", "read_location_registry"), ("projectId", "read_worktree_threads")):
        asks += [(op, p) for p in (None, {}, [], *({key: v} for v in ("posix", "wsl", "p1", "p2", "none", *WRONG)))]
    asks += [("read_project_thread_ids", {"projectId": p, "workingOnly": w}) for p in ("p1", "p2", "none") for w in (True, False, 1, None)]
    asks += texts("read_project_thread_ids", "projectId", projectId="p1") + texts("read_notification_info", "id", id="t01") + texts("read_history_revision", "threadId", threadId="t01")
    asks += [(op, {"id": f"t{i:02}", "threadId": f"t{i:02}"}) for i in range(26) for op in ("read_notification_info", "read_history_revision", "read_thread_context")]
    asks += [("read_thread_context", p) for p in (None, {}, {"id": 5}, *({"id": i, "projectId": v} for i in ("t01", "none") for v in ("p2", "none", *WRONG)))]
    asks += texts("select_purge_candidate_thread_ids", "cutoff", cutoff="2026-01-31") + [("select_purge_candidate_thread_ids", {"cutoff": c}) for c in ("2026-01-05", "2026-02-03", "9")]
    return store(many_threads), asks + [("read_wsl_distros", p) for p in (None, {})]


def loose_rows():
    """Rows that lost their project, and values of another type."""
    def fill(insert, db):
        project(insert, "p1", location_kind="wsl", location_distro="b")
        project(insert, "p2", location_kind="wsl", location_distro=b"\xff", sort_order=1)
        thread(insert, "t1", project_id="gone", worktree_path="/w")
        thread(insert, "t2", worktree_path=b"\xff", status="working")
    return store(fill), [("read_wsl_distros", {}), ("read_location_registry", {}), ("read_location_registry", {"kind": "posix"}), ("read_worktree_threads", {}), ("read_worktree_threads", {"projectId": "gone"}),
                        ("read_thread_context", {"id": "t1"}), ("read_thread_context", {"id": "t1", "projectId": "p1"}), ("read_notification_info", {"id": "t1"}), ("read_project_thread_ids", {"projectId": "gone"})]


def presentations():
    size = 4 * 1024 * 1024
    kinds = ("tool_call", "dynamic_tool_call", "mcp_tool_call", "command_execution", "assistant_message")

    def fill(insert, db):
        project(insert, "p1")
        thread(insert, "t1")
        for i, kind in enumerate(kinds):
            item(insert, "t1", kind, i, kind, '{"a":1.0,"é":"😀"}', state="é", streams="never")
        for name, payload in {"none": None, "bad": "{", "blank": "", "null": "null", "blob": b"{}"}.items():
            item(insert, "t1", name, 9, "tool_call", payload)
        for i in range(5):
            item(insert, "t1", f"big{i}", 20 + i, "tool_call", '"' + "x" * (size - 2 if i < 4 else 1) + '"')
        item(insert, "t1", "over", 30, "tool_call", '"' + "x" * (size - 1) + '"')
        item(insert, "t1", "wide", 31, "tool_call", '"' + "é" * (size // 2) + '"')
    lists = [[*kinds, "missing"], ["none", "bad", "blank", "null"], ["blob"], ["none", "none"], [""], [5], ["é" * 512], ["é" * 513], ["😀" * 257], [f"x{i}" for i in range(32)], [f"x{i}" for i in range(33)], None, 5]
    return store(fill), texts("read_presentation_sources", "threadId", threadId="t1", itemIds=[], commands=True) + [
        ("read_presentation_sources", {"threadId": "t1", "itemIds": ids, "commands": c}) for ids in lists for c in (True, False)] + [
        ("read_presentation_sources", {"threadId": "t1", "itemIds": [], "commands": c}) for c in WRONG]


def large_presentations():
    source, _ = presentations()
    return source, [("read_presentation_sources", {"threadId": "t1", "itemIds": ids, "commands": False}) for ids in (["over", "wide", "big4"], ["big0", "big1", "big2", "big3", "big4", "null"])]


# ── Prompts and schedules ──

def prompts():
    text = lambda t: {"kind": "text", "text": t}
    contents = [[text("one"), text(" two")], [text("x" * 299), text("yz")], [text("😀" * 301)], [text(" \u00a0\ufeff\n")], [], [text(None)], [text(5)], [5], None, "x", {"a": text("b")},
                [{"kind": "skill", "pluginName": "p", "invocation": "i"}, {"kind": "skill", "pluginName": "", "invocation": "/i"}, {"kind": "skill"}],
                [{"kind": "mcp", "name": "m"}, {"kind": "mcp"}, {"kind": "thread", "title": "T"}, {"kind": "thread", "title": "", "threadId": "id"}, {"kind": "thread"}],
                [{"kind": "diff_comment", "path": "a.ts", "side": side, "lineNumber": 5, "staged": staged, "body": " \n b \u3000"} for side, staged in (("old", True), ("new", False), (None, None))],
                [{"kind": "diff_comment", "body": "b" * 400}], [{"kind": "file", "path": "/a/b.ts"}, {"kind": "file", "source": "attachment", "path": "/a/c.ts"}, {"kind": "file"}],
                [{"kind": "image", "source": "attachment", "path": "C:\\a\\é.png"}, text("  ")], [{"kind": "file", "source": "attachment", "name": "n" * 400}], [{"kind": "image", "source": "attachment", "name": "", "path": ""},
                 {"kind": "image", "source": "attachment", "path": "plain"}], [{"kind": "image", "source": "attachment", "path": "/x/"}], [{"kind": "image", "path": "/x/y"}], [text("a" * 200), {"kind": "file", "path": "p" * 400}]]

    def fill(insert, db):
        project(insert, "p1")
        thread(insert, "t1")
        thread(insert, "t2")
        for i, content in enumerate(contents):
            item(insert, "t1", f"m{i}", i, "user_message", {"content": content})
        for i, (payload, row) in enumerate([("{bad", {}), (None, {}), ("5", {}), ('{"automatic":true,"content":[]}', {}), ('{"automatic":false}', {}), ('{"automatic":1}', {}), ('{"automatic":"1"}', {}), ('{"content":[]}', {"parent_item_id": "m0"})]):
            item(insert, "t1", f"o{i}", 100 + i, "user_message", payload, **row)
        item(insert, "t1", "reply", 200, "assistant_message", {"content": [text("no")]})
        for i in range(2003):
            db.execute("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES('t2',?,?,'user_message','completed',?)", (f"q{i}", i, '{"content":[{"kind":"text","text":"q%d"}]}' % i))
    asks = [{"threadId": "t1", "maxPrompts": n} for n in (0, 1, 5, 24, 25, 26, BIG - 1, BIG, -1, BIG + 1, *WRONG)] + [{"threadId": "none"}, {"threadId": "t2"}, {"threadId": "t2", "maxPrompts": 2003}]
    return store(fill), texts("read_prompt_index", "threadId", threadId="t1") + [("read_prompt_index", a) for a in asks]


def broken_content():
    """json_extract refuses an object inside a text block and fails the read."""
    def fill(insert, db):
        project(insert, "p1")
        thread(insert, "t1")
        item(insert, "t1", b"blob", 1, "user_message", {"content": []})
    return store(fill), [("read_prompt_index", {"threadId": "t1"})]


def schedule(insert, id, **row):
    insert("scheduled_tasks", **{"id": id, "name": id, "prompt": "do", "agent_kind": "claude", "config": "{}", "recurrence": '{"kind":"once"}', "created_at": AT, "updated_at": AT} | row)


def schedules(**damage):
    def case():
        zones = ["  UTC ", "UTC", "", "  ", "\u3000Z\ufeff", 5, None]

        def fill(insert, db):
            for i, raw in enumerate(configs()):
                schedule(insert, f"c{i:02}", config=raw, created_at=f"2026-02-{i % 9 + 1:02}")
            for kind in ("weekly", "cron", "once", 5):
                for i, zone in enumerate(zones):
                    schedule(insert, f"z{kind}{i}", recurrence=dump({"kind": kind, "timeZone": zone, "days": [1.0], "time": "9"}))
            for i, raw in enumerate(("5", "null", '{"kind":"weekly"}')):
                schedule(insert, f"r{i}", recurrence=raw)
            schedule(insert, "full", automation='{"z":1e-7}', iteration_count=5, enabled=0, project_id="p", next_run_at="n", last_run_at="", last_completed_at="c", last_status="ok", last_result="é", last_error="e", repositories='["a"]')
            schedule(insert, "blank", automation="", enabled=2, repositories="", project_id="")
            if damage:
                schedule(insert, "bad", created_at="2025", **damage)
                schedule(insert, "worse", created_at="2024" if "last" in damage else "2026-03", name=b"\xff")
        return store(fill), [("read_schedules", {}), ("read_schedules", None)]
    return case


def schedule_runs():
    files = [f"f{i}" for i in range(105)]
    results = [None, "", "{}", '{"version":1,"unread":true}', dump({"changedFiles": files, "stopReason": "s" * 999 + "😀"}), dump({"changedFiles": [1, None], "stopReason": 5}), '{"changedFiles":[]}',
               '{"outcome":null,"unread":5,"x":1.0}', '{"archivedAt":"z","outcome":"findings"}']
    states = ["running", "succeeded", "failed", "cancelled", "skipped", "interrupted", "waiting-for-approval", "é"]

    def fill(insert, db):
        def run(id, **row):
            insert("scheduled_task_runs", **{"id": id, "schedule_id": "s", "thread_id": "t", "started_at": AT, "status": "succeeded"} | row)
        schedule(insert, "s")
        for i, status in enumerate(states):
            for k, result in enumerate(results):
                run(f"r{i}{k}", schedule_id=status, status=status, result=result, summary=(None, "x" * 1999 + "😀", "é")[k % 3], completed_at=(None, "done")[k % 2], unread=k % 3, archived_at=(None, "arch", "")[k % 3],
                    scheduled_for=(None, "", "due")[k % 3], started_at=f"2026-01-0{k % 4 + 1}", error=(None, "", "é")[k % 3], automation_snapshot=(None, "", '{"a":1.0}')[k % 3])
        for i in range(25):
            run(f"n{i:02}", schedule_id="many", started_at=f"2026-01-{i % 4 + 1:02}", attempt=i, iteration=-i, trigger=("manual", "")[i % 2])
        for i, (column, raw) in enumerate([(c, r) for c in ("result", "automation_snapshot") for r in (*BAD_JSON, "[]", "5", "null")]):
            run(f"b{i}", schedule_id=f"bad{i}", **{column: raw})
        run("blob", schedule_id="blob", status=b"\xff")
    asks = [{"scheduleId": s} for s in (*states, "many", "none", "blob", *(f"bad{i}" for i in range(24)))] + [{"scheduleId": "many", "limit": n} for n in (0, 1, 7, 100, BIG, -1, *WRONG)]
    return store(fill), texts("read_schedule_runs", "scheduleId", scheduleId="many") + [("read_schedule_runs", a) for a in asks]


def inbox():
    names = ["Plain", "ＨＥＬＬＯ", "straße", "İx", None]

    def fill(insert, db):
        for i, name in enumerate(names):
            schedule(insert, f"s{i}", name=name or "z", created_at=f"2026-0{i + 1}")
        for i in range(60):
            insert("scheduled_task_runs", id=f"r{i:02}", schedule_id=f"s{i % 6}", thread_id="t", started_at=f"2026-01-{i // 4 + 1:02}", status=("succeeded", "running", "waiting-for-approval", "failed")[i % 4], unread=i % 3 > 0,
                   archived_at=None if i % 5 else "a", result=None if i % 7 == 0 else '{"outcome":"é","t":"ﬁnd"}', summary=(None, "Summary É", "100%_")[i % 3], error=(None, "Boom")[i % 2])
        insert("scheduled_task_runs", id="bad", schedule_id="s0", thread_id="t", started_at="2025", status="failed", result="[]")
    asks = [{"filter": f, "limit": n} for f in ("unread", "all", "archived") for n in (1, 7, 50)] + [{"filter": "all"}, {"filter": "all", "limit": 100}, {"filter": "x"}] + [{"filter": "all", "limit": n} for n in (0, 101, -1, *WRONG)]
    asks += [{"filter": "all", "limit": 9, "search": q} for q in ("plain", "hello", "STRASSE", "straße", "i\u0307X", "fi", "FIND", "é", "%", "_", "boom", "nothing", "z", *WRONG)]
    asks += [{"filter": "all", "limit": 9, "cursor": c} for c in ("2026-01-05|r17", "2026-01-05|r17|x", "|r17", "2026|", "2026", "|", "é|é", *WRONG)] + [{"filter": "all", "limit": 5, "cursor": "2026-01-09|r33", "search": "boom"}]
    return store(fill), [(op, a) for a in (None, {}, *asks) for op in ("read_schedule_inbox", "read_automations_snapshot")] + texts("read_schedule_run", "id", id="r05") + [("read_schedule_run", {"id": i}) for i in ("bad", "none", "r00")]


def timers():
    config = {"model": "m", "effort": "high", "fast": False, "selectionBinding": BINDING, "other": 1}
    held = {"id": "s", "agentKind": "claude", "prompt": "do", "projectId": "p", "config": config, "updatedAt": AT, "automation": {"version": 1, "n": 1.0}}

    def fill(insert, db):
        schedule(insert, "s", config=dump(config), project_id="p", next_run_at="due", automation='{"n":1.0,"version":1}')
        schedule(insert, "plain", created_at="2025")
        schedule(insert, "off", enabled=0, next_run_at="due")
        schedule(insert, "newer", config=dump({"selectionBinding": {"version": 2}}))
        for i, row in enumerate(({"config": "{"}, {"config": "5"}, {"automation": "nope"}, {"automation": ""})):
            schedule(insert, f"d{i}", created_at="2027", **row)
        db.execute("DELETE FROM scheduled_tasks WHERE id='x'")
    default = {"version": 1, "mode": {"kind": "new-thread"}, "maxRuntimeSeconds": 3600, "maxIterations": None, "stopOnError": False, "misfirePolicy": "coalesce", "retryPolicy": {"kind": "none"}, "completionPolicy": {"kind": "none"}}
    plain = {"id": "plain", "agentKind": "claude", "prompt": "do", "config": {}, "automation": default}
    changed = [held, *(held | {k: v} for k in held for v in WRONG), *({k: v for k, v in held.items() if k != gone} for gone in held), plain, plain | {"projectId": None}, plain | {"config": {"fast": None}}, plain | {"config": {"mode": "x"}}]
    changed += [held | {"config": config | {k: v}} for k in ("model", "runtimeVariant", "effort", "fast", "thinking", "contextSize", "other") for v in (None, "x")] + [held | {"config": {k: v for k, v in config.items() if k != gone}} for gone in config]
    changed += [held | {"config": config | {"selectionBinding": {"version": 2}}}] + [plain | {"id": i} for i in ("off", "newer", "d0", "d1", "d2", "d3", "none")]
    asks = [{"task": t, **extra} for t in changed for extra in ({}, {"scheduledFor": "due"})] + [{"task": held, "scheduledFor": v} for v in ("other", *WRONG)] + [None, {}, {"task": 5}]
    return store(fill), [("admit_schedule_execution", a) for a in asks] + [("read_schedule_timer", {})]


def timer_list():
    def fill(insert, db):
        for i in range(6):
            schedule(insert, f"s{5 - i}", created_at=f"2026-0{i // 3 + 1}", config='{ "mode":"old", "n":1.0 }')
        project(insert, "p1")
        for i in range(4):
            insert("pr_watches", project_id=("p1", "a")[i % 2], pr_number=10 - i, head_branch="é", watch_enabled=i, auto_merge=5, config=(None, "", "{bad", ' { "a":1.0 }')[i], review_scope="x" if i else None, last_error="")
    return store(fill), [("read_schedule_timer", None), ("read_review_watches", {})]


# ── Remote catalog ──

CAPS = {"maxWireBytes": 32 * 1024 * 1024, "maxDecodeBytes": 64 * 1024 * 1024, "softPackWireBytes": 512 * 1024}
SHELL = {"seq": 9, "snapshotEpoch": "é", "gitSummaries": {}}


def negotiations():
    good = {"mode": "page", "order": "manual", "limit": 4, "projectLimit": 2, "summaries": True, "caps": CAPS}
    out = [good, good | {"mode": "inventory"}, good | {"mode": "inventory", "inventoryIds": True}, good | {"inventoryIds": True}, good | {"summaries": False}]
    out += [good | {"order": o, "limit": n} for o in ("updated", "created", "manual") for n in (1, 10, 25, 200)]
    for key in good:
        out += [good | {key: v} for v in WRONG] + [{k: v for k, v in good.items() if k != key}]
    out += [good | {"limit": n, "projectLimit": n} for n in (0, 201, -1)] + [good | {"mode": "other"}, good | {"order": "other"}, good | {"mode": "inventory", "order": "other"}, good | {"mode": "inventory", "inventoryIds": 1}]
    out += [good | {"caps": CAPS | {k: v}} for k in CAPS for v in (-1, None, 1.5, 0, "1")] + [good | {"caps": {k: v for k, v in CAPS.items() if k != gone}} for gone in CAPS]
    return out


def catalog_negotiation():
    asks = []
    for n in negotiations():
        asks += [("read_catalog_thread_page", {"negotiation": n, "projection": {}}), ("read_catalog_project_page", {"negotiation": n}), ("read_catalog_shell", {"negotiation": n, "projection": SHELL})]
    good = negotiations()[0]
    asks += [(op, p) for op in ("read_catalog_thread_page", "read_catalog_project_page", "read_catalog_shell") for p in (None, {}, [], {"negotiation": good}, {"negotiation": 5, "projection": {}}, {"negotiation": good, "projection": 5})]
    asks += [("read_catalog_shell", {"negotiation": good, "projection": p}) for p in ({"seq": 1}, {"seq": None, "gitSummaries": {}}, {"seq": 1.0, "gitSummaries": {}}, {"seq": -5, "gitSummaries": None}, {"seq": BIG, "gitSummaries": 5},
                                                                                     SHELL | {"snapshotEpoch": 5, "gitState": {"z": 1e-7}, "workspaces": None}, SHELL | {"gitState": None, "workspaces": [1.0]})]
    asks += [("read_catalog_project_phase1", q) for q in (None, {}, {"query": 5}, *({"query": {"mode": m, "limit": n}} for m in ("page", "inventory", "x", None) for n in (1, 3, 200, 0, 201, None, 1.0)))]
    asks += [("read_legacy_shell_catalog", q) for q in (None, {}, {"query": 5}, *({"query": {"threadListLimit": n}} for n in (1, 5, 24, 25, 200, 0, 201, *WRONG)))]
    return store(many_threads), asks


def catalog_cursors():
    good = negotiations()[0] | {"limit": 3}
    asks = []
    for mode, order, prefix, places in (("inventory", "manual", "ti1.", [{"i": "t05", "f": "t20"}, {"i": "", "f": "t20"}, {"i": "t05"}, {"i": "t05", "f": 5}, {"i": "z", "f": "a"}]), ("page", "manual", "tp1.", [{"s": 0, "i": "t07"}]),
                                        ("page", "updated", "tu2.", [{"u": "2026-02-03", "i": "t07"}, {"s": 1, "i": "t07"}]), ("page", "created", "tc2.", [{"c": "2026-01-03", "i": "é"}])):
        for c in cursors([prefix, "pj1."], places):
            asks += [("read_catalog_thread_page", {"negotiation": good | {"mode": mode, "order": order, **extra}, "projection": {}, "cursor": c}) for extra in ({}, {"inventoryIds": True})]
    for mode, prefix, places in (("inventory", "pi1.", [{"i": "p1", "f": "p3"}]), ("page", "pj1.", [{"s": 0, "i": "p1"}])):
        for c in cursors([prefix, "tp1."], places):
            asks += [("read_catalog_project_page", {"negotiation": good | {"mode": mode}, "cursor": c}), ("read_catalog_project_phase1", {"query": {"mode": mode, "limit": 2, "cursor": c}})]
    return store(many_threads), asks


def overlays():
    row = {"agentKind": "claude"}
    projections = [{"pendingRemovalIds": v} for v in (["t00", "t01", "none"], [], None, 5, {}, ["t00", 5], [None])]
    for key, entries in {"sessionConfigEntries": [row | {"options": [1.0]}, row | {"options": None}, row, {"agentKind": "codex", "options": 1}, {"options": 1}, 5, None],
                         "pendingInterruptedTurns": [row | {"interruptedTurn": {"a": 1}}, row | {"interruptedTurn": None}, row, {"agentKind": "x"}, 5],
                         "pendingThreadActivities": [{"status": "é", "attention": "a"}, row | {"status": "s", "attention": "a", "updatedAt": "9"}, {"status": "s", "attention": "a", "updatedAt": "2026-02-01"},
                                                     {"status": "s", "attention": "a", "updatedAt": "0"}, {"status": "s", "attention": "a", "updatedAt": 5}, {"status": "s"}, {"attention": "a"}, {"agentKind": "x"}, {"agentKind": None}, {}, 5, None]}.items():
        projections += [{key: v} for v in (None, 5, [], "", {})] + [{key: {"t01": e}} for e in entries]
    summaries = {f"t{i:02}": {"n": i} for i in range(24, -1, -1)}
    projections += [{"gitSummaries": v} for v in (summaries, None, 5, [], {"none": 1})]
    projections.append({"pendingRemovalIds": ["t01"], "gitSummaries": summaries, "sessionConfigEntries": {"t01": row | {"options": []}}, "pendingInterruptedTurns": {"t01": row | {"interruptedTurn": "restart"}},
                        "pendingThreadActivities": {"t01": {"status": "running", "attention": "x", "updatedAt": "9"}}})
    good = negotiations()[0] | {"limit": 25}

    def fill(insert, db):
        many_threads(insert, db)
        db.execute("UPDATE threads SET interrupted_turn='error', archived_at='old' WHERE id IN ('t01','t02')")
    return store(fill), [("read_catalog_thread_page", {"negotiation": good, "projection": p}) for p in projections] + [("read_catalog_shell", {"negotiation": good, "projection": SHELL | p}) for p in projections]


def sized_catalog(insert, db):
    """Rows whose parts have very different sizes, so that each bound matters."""
    project(insert, "p1")
    for i, path in enumerate(("a\"\\\n" * 40, "é" * 200, "/x")):
        project(insert, f"q{i}", sort_order=i, location_path=path, name="\u0001" * i * 60, scripts=dump({"s": "x" * i * 300}), icon="star" * i, location_kind=("posix", "wsl", "windows")[i], location_distro="U" * 50,
                location_linux_path="/é" * 40, location_unc_path="\\\\u" * 30, workspace_id="w", mcp_servers=dump([{"secret": "x" * 900}]))
    for i in range(9):
        thread(insert, f"t{i}", sort_order=i, title=("x", "é", "😀", "\"", "\u0001")[i % 5] * (i * 40), config=dump({"m": "y" * (i * 97 % 500)}), status=("error", "idle")[i % 2], error_message="e" * 120, archived=0)
        insert("thread_context_usage", thread_id=f"t{i}", usage=dump({"n": "z" * (i * 50)}))


def fitting_caps():
    """Caps around every size at which one row more or less fits."""
    good = negotiations()[0] | {"limit": 9, "projectLimit": 4}
    asks = []
    git = {f"t{i}": {"branch": "b" * i * 30} for i in range(9)}
    sizes = [*range(0, 1200, 60), *range(1200, 9000, 190), *range(9000, 40000, 2300)]
    for n in sizes:
        for caps in (CAPS | {"maxWireBytes": n}, CAPS | {"maxDecodeBytes": n}):
            asks.append(("read_catalog_shell", {"negotiation": good | {"caps": caps}, "projection": SHELL | {"gitSummaries": git}}))
            asks.append(("read_catalog_thread_page", {"negotiation": good | {"caps": caps, "mode": "inventory", "inventoryIds": True}, "projection": {}}))
    for n in range(0, 60000, 1700):
        caps = CAPS | {"softPackWireBytes": n}
        asks += [("read_catalog_shell", {"negotiation": good | {"caps": caps}, "projection": SHELL}), ("read_catalog_project_page", {"negotiation": good | {"caps": caps}}),
                 *(("read_catalog_thread_page", {"negotiation": good | {"caps": caps, "order": o, "mode": m}, "projection": {}}) for o, m in (("manual", "page"), ("updated", "page"), ("manual", "inventory")))]
    asks += [(op, {"negotiation": good | {"mode": m, "caps": CAPS | {k: n}}, "projection": {}}) for op in ("read_catalog_thread_page", "read_catalog_project_page") for m in ("page", "inventory") for k in ("maxWireBytes", "maxDecodeBytes")
             for n in (10, 60000)]
    asks.append(("read_catalog_project_phase1", {"query": {"mode": "page", "limit": 9}}))
    return store(sized_catalog), asks


def shortened_pages():
    """A page that is cut to the caps continues after its own last row."""
    good = negotiations()[0] | {"limit": 9, "projectLimit": 4}
    asks = [("read_catalog_thread_page", {"negotiation": good | {"mode": m, "order": o, "caps": CAPS | {k: n}}, "projection": {}}) for m, o in (("page", "manual"), ("page", "updated"), ("page", "created"), ("inventory", "manual"))
            for k in ("maxWireBytes", "maxDecodeBytes") for n in (0, 300, *range(700, 9000, 610))]
    asks += [("read_catalog_project_page", {"negotiation": good | {"mode": m, "caps": CAPS | {k: n}}}) for m in ("page", "inventory") for k in ("maxWireBytes", "maxDecodeBytes") for n in (0, 200, *range(350, 4000, 230))]
    return store(sized_catalog), asks


def empty_catalog():
    asks = [("read_catalog_thread_page", {"negotiation": n, "projection": {}}) for n in negotiations()[:4]] + [("read_catalog_project_page", {"negotiation": n}) for n in negotiations()[:2]]
    asks += [("read_catalog_thread_page", {"negotiation": negotiations()[1] | {"caps": CAPS | {"maxWireBytes": n}}, "projection": {}}) for n in (10, 100, 132, 133, 134, 200)]
    return None, asks + [("read_catalog_shell", {"negotiation": negotiations()[0], "projection": SHELL}), ("read_legacy_shell_catalog", {}), ("read_catalog_project_phase1", {"query": {"mode": "inventory", "limit": 1}}),
                         ("read_projects", {}), ("read_threads", {}), ("read_tray_snapshot", {}), ("read_location_registry", {}), ("read_schedules", {}), ("read_threads_page", {"query": {"limit": 1}}),
                         ("read_legacy_thread_catalog", {"query": {"limit": 1}}), ("read_profile_core_stats", {"offset": 0, "todayIndex": 5}), ("read_profile_token_stats", {"offset": 0, "todayIndex": 5}), ("integrity_check", {})]


def legacy_refusal():
    def fill(insert, db):
        project(insert, "p1")
        for i in range(3):
            thread(insert, f"t{i}", sort_order=i, config='{"a":"' + "é" * (11 * 1024 * 1024) + '"}' if i else "{}")
        project(insert, 'q"', name="x" * (21 * 1024 * 1024))
    return store(fill), [("read_legacy_shell_catalog", {}), ("read_legacy_shell_catalog", {"query": {"threadListLimit": 2}}), ("read_legacy_shell_catalog", {"query": {"threadListLimit": 1}})]


# ── Forks and launches ──

def forks():
    turns = lambda insert, thread, anchors: [insert("thread_completed_turns", thread_id=thread, idx=i, started_at=f"s{i}", ended_at=f"e{i}", anchor_item_id=a) for i, a in enumerate(anchors)]
    image = {"kind": "image", "path": "/i.png", "dataUrl": "d", "mimeType": "image/png"}

    def fill(insert, db):
        project(insert, "p1")
        project(insert, "p2", scripts="{bad")
        gui = {"presentation_mode": "gui"}
        thread(insert, "src", **gui, agent_instance_id="x", workspace_id="w", worktree_path="/w", worktree_branch="b", config='{"model":"é","n":1.0}', title="é")
        thread(insert, "taken", **gui)
        thread(insert, "cli")
        thread(insert, "lost", project_id="gone", **gui)
        for status in ("idle", "error", "working"):
            thread(insert, status, status=status, **gui)
        thread(insert, "torn", project_id="p2", **gui)
        for id, position, kind, payload, row in [
                ("u1", 1, "user_message", {"content": [{"kind": "text"}, image, {"kind": "file", "path": ""}, {"kind": "file", "path": "/f"}, {"kind": "file"}, 5]}, {}), ("a1", 2, "assistant_message", {"content": "x"}, {}),
                ("run", 3, "tool_call", {"status": "running"}, {}), ("below", 4, "tool_call", {}, {"parent_item_id": "run"}), ("goal", 5, "goal", {}, {}), ("child", 6, "tool_call", None, {"parent_item_id": "a1"}),
                ("a2", 7, "assistant_message", {"content": [image]}, {}), ("ask", 8, "pending_request", {}, {}), ("late", 9, "assistant_message", {"content": [image]}, {"parent_item_id": "child"}), ("later", 10, "tool_call", {}, {"parent_item_id": "late"}),
                ("stray", 11, "tool_call", {}, {"parent_item_id": "nope"}), ("off", 12, "tool_call", {"status": "running"}, {"parent_item_id": "a1"}), ("off2", 13, "tool_call", {}, {"parent_item_id": "off"})]:
            item(insert, "src", id, position, kind, payload, streams='{"text":"s"}', **row)
        turns(insert, "src", ["a1", "goal", None, "", "missing", "a2"])
        item(insert, "idle", "g", 1, "goal", {})
        turns(insert, "idle", ["g"])
        item(insert, "error", "m", 1, "user_message", "{bad")
        turns(insert, "error", ["m"])
        item(insert, "torn", "m", 1, "assistant_message", {})
        turns(insert, "torn", ["m"])
        for i, (origin, content, delivered) in enumerate([(None, None, 0), ('{"version":1}', '[{"id":"i1"},{"x":1}]', 0), ('{"version":1}', "[]", 1), ('{"transfer":{"a":1}}', '["é"]', 0), ('{"transfer":null}', None, 0), ("5", "[]", 0)]):
            thread(insert, f"f{i}", forked_from=origin, project_id="p2" if i == 4 else "p1")
            if content:
                insert("thread_fork_contexts", thread_id=f"f{i}", version=1, content=content, delivered=delivered)
        thread(insert, "f9", project_id="gone", forked_from='{"transfer":1}')
    good = {"threadId": "new", "sourceThreadId": "src", "createdAt": AT, "title": "T"}
    asks = [good | extra for extra in ({}, {"throughItemId": "a1"}, {"throughItemId": "goal"}, {"throughItemId": "missing"}, {"throughItemId": "none"}, *({"throughItemId": v} for v in WRONG), {"threadId": "taken"}, {"proof": "x"})]
    asks += [good | {"sourceThreadId": s} for s in ("taken", "cli", "lost", "idle", "error", "working", "torn", "none")]
    requests = texts("plan_thread_fork", "threadId", "sourceThreadId", "createdAt", "title", **good) + [("plan_thread_fork", a) for a in asks]
    ids = ["src", "none", "lost", "torn", "f9", *(f"f{i}" for i in range(6))]
    requests += [("read_thread_launch", {"id": i}) for i in ids] + [("read_checkpoint_context", {"id": i, "itemId": k}) for i in ids for k in ("i1", "x")] + [("read_checkpoint_context", {"id": i}) for i in ("src", "f1", "none")]
    return store(fill), requests + texts("read_thread_launch", "id", id="src") + texts("read_checkpoint_context", "id", "itemId", id="f1", itemId="i1")


def fork_copies():
    """Whole forks. The proof hashes a random owner, so the file is made first and Rust names the proofs."""
    picture, note = {"kind": "image", "path": "/i.png", "dataUrl": "d", "mimeType": "image/png", "z": 1.0}, {"kind": "file", "path": "/f"}

    def fill(insert, db):
        project(insert, "p1")
        thread(insert, "src", presentation_mode="gui", title="é", config='{"n":1.0}')
        for id, position, kind, payload, row in [
                ("u", 1, "user_message", {"content": [{"kind": "text", "text": "é"}, picture, note, {"kind": "file"}, 5]}, {"state": "started"}), ("a", 2, "assistant_message", {"content": "x", "b": 1}, {}), ("n", 3, "assistant_message", None, {}),
                ("t", 4, "tool_call", {"content": [picture]}, {"state": "updated"}), ("run", 5, "tool_call", {"status": "running"}, {}), ("z", 6, "assistant_message", {"z": 1, "content": [note, picture], "a": 2}, {}),
                ("late", 7, "assistant_message", {"content": [note]}, {"parent_item_id": "t"})]:
            item(insert, "src", id, position, kind, payload, streams='{"text":"s"}', **row)
        for i, anchor in enumerate(("a", "z")):
            insert("thread_completed_turns", thread_id="src", idx=i, started_at=f"s{i}", ended_at=f"e{i}", anchor_item_id=anchor)
    copy = lambda id, index, start, **k: {"itemId": id, "index": index, "from": start, "path": f"/new{start}", "dataUrl": "new"} | k
    good = [copy("u", 1, "/i.png"), copy("u", 2, "/f"), copy("z", 0, "/f"), copy("late", 0, "/f")]
    lists = [[], good, good[1:2], [copy("z", 1, "/i.png")], good + good[:1], [copy("u", 1, "/other")], [copy("u", 0, "x")], [copy("u", 3, "")], [copy("u", 4, "x")], [copy("u", 9, "x")], [copy("none", 0, "x")], [copy("t", 0, "/i.png")],
             [copy("a", 0, "x")], [copy("u", 1, "/i.png", dataUrl=None)], [copy("u", 2, "/f", dataUrl=None)], [copy("u", 2, "/f", path=5)], None, 5, [5], *([copy("u", v, "/f")] for v in WRONG + [-1, 2.0]), [copy(5, 1, "/i.png")], [copy("u", 1, None)]]
    calls = [{"threadId": f"n{i}", "sourceThreadId": "src", "createdAt": AT, "title": "T", "sortOrder": -i, "currentEpoch": None, "gap": None, "copies": copies} | ({"throughItemId": "a"} if i == 2 else {}) for i, copies in enumerate(lists)]
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "x.db"
        store(fill)(path)
        stored = path.read_bytes()
        sent = "".join(dump({"id": i, "op": "plan_thread_fork", "params": c}) + "\n" for i, c in enumerate(calls))
        out = sp.run([executable(RUST, "hostdb-writer"), "--batch", "--database", path], input=sent.encode(), check=True, capture_output=True, timeout=30).stdout
        for call, line in zip(calls, out.splitlines()):
            call["proof"] = json.loads(line)["result"]["proof"]
    op = "fork_thread_snapshot"
    asks = [(op, calls[1] | {"proof": "x"}), (op, {k: v for k, v in calls[1].items() if k != "copies"}), *((op, c) for c in calls), (op, calls[1])]
    return (lambda path: Path(path).write_bytes(stored)), asks + [("read_thread_launch", {"id": f"n{i}"}) for i in (0, 1, 2, 3)] + [("read_checkpoint_context", {"id": "n1", "itemId": i}) for i in ("late", "run")]


def run_items():
    text = {"kind": "text", "text": "t"}
    good = [text, {"kind": "skill", "name": "n", "invocation": "i"}, {"kind": "skill", "name": "n", "invocation": "i", "pluginId": "p", "pluginName": "q"}, {"kind": "mcp", "name": ""}, {"kind": "thread", "threadId": "x", "title": ""},
            {"kind": "diff_comment", "path": "p", "body": "b", "lineNumber": 1, "side": "old", "staged": False}, {"kind": "image", "mimeType": "m", "dataUrl": "d", "source": "mention"}, {"kind": "file", "path": "p", "source": "attachment"}]
    blocks = [b for b in good] + [{k: v for k, v in b.items() if k != gone} for b in good for gone in b] + [b | {k: 5} for b in good for k in (*b, "source", "path", "name", "mimeType")]
    blocks += [good[2] | {"pluginId": ""}, good[4] | {"threadId": ""}, good[5] | {"lineNumber": 0}, good[5] | {"side": "x"}, {"kind": "other"}, 5, None]
    question = {"header": "h", "question": "q", "selected": [{"label": "l", "description": "d"}], "customAnswer": "c"}
    form = {"id": "i", "question": "q", "options": [{"optionId": "o", "label": "l"}]}
    payloads = [{"content": [text, b]} for b in blocks] + [{"content": [text], k: v} for k in ("displayAuthoritative", "turnIndependent", "automatic", "model") for v in (True, None, "x", "")]
    answers = [{"questions": [question]}, {"questions": []}, {"questions": 5}, {}, 5, None, {"questions": [5]}, {"sourceItemId": "", "questions": []}, {"sourceItemId": "s", "questions": []}]
    answers += [{"questions": [{k: v for k, v in question.items() if k != gone}]} for gone in question] + [{"questions": [question | {k: 5}]} for k in question] + [{"questions": [question | {"selected": [s]}]} for s in (5, {}, {"label": "l"}, {"label": "l", "description": 5})]
    forms = [{"questions": [form]}, {"questions": []}, {}, 5, {"questions": [form | {"options": None}]}, {"questions": [form | {"options": [5]}]}] + [{"questions": [{k: v for k, v in form.items() if k != gone}]} for gone in form] + [{"questions": [form | {k: 5}]} for k in form]
    payloads += [{"content": [text], "questionAnswer": a} for a in answers] + [{"content": [text], "replyForm": f} for f in forms]
    payloads += [None, "bad", "5", {}, {"content": 5}, {"content": []}, {"content": [text | {"text": " \n"}]}, {"content": [text | {"text": " a"}, {"kind": "mcp", "name": "x"}, text | {"text": "x" * 2001}]}, {"content": [text | {"text": "x" * 1997 + "\n"}, text | {"text": "😀😀"}]}]
    edit = {"path": "a", "changeKind": "edit"}
    changes = [edit, edit | {"path": "b", "changeKind": "create", "status": "success"}, edit | {"path": "c", "changeKind": "delete", "status": "running", "errorMessage": "e", "diffSummary": {"added": 0, "removed": 1}}]
    changes += [edit | {"path": f"no{i}"} | extra for i, extra in enumerate([{"changeKind": "x"}, {"changeKind": 5}, {"status": "error"}, {"status": None}, {"errorMessage": 5}, {"diffSummary": 5}, {"diffSummary": {"added": -1, "removed": 0}},
                                                                             {"diffSummary": {"added": 1}}, {"diffSummary": {"added": 1.0, "removed": 0}}, {"diffSummary": {"added": BIG + 1, "removed": 0}}])] + [{"path": 5, "changeKind": "edit"}, edit, None, "bad", "[]"]

    def fill(insert, db):
        project(insert, "p1")
        for i, payload in enumerate(payloads):
            thread(insert, f"m{i}")
            item(insert, f"m{i}", "old", 0, "assistant_message", {"content": [text | {"text": "old"}]})
            item(insert, f"m{i}", "new", 1, "assistant_message", payload)
        thread(insert, "files")
        for i, change in enumerate(changes):
            item(insert, "files", f"c{i}", i, "file_change", change)
        thread(insert, "many")
        for i in range(620):
            item(insert, "many", f"c{i}", i, "file_change" if i % 5 else "assistant_message", edit | {"path": f"f{i // 2}"})
        thread(insert, "live")
        item(insert, "live", "a", 0, "assistant_message", {"content": [text]}, streams='{"assistant_text":" first "}')
        item(insert, "live", "b", 1, "assistant_message", {"content": [text]}, streams=dump({"assistant_text": "x" * 1999 + "😀"}), parent_item_id="")
        item(insert, "live", "c", 2, "assistant_message", {"content": []}, streams='{"assistant_text":" "}')
        item(insert, "live", "d", 3, "assistant_message", {"content": [text]}, parent_item_id="a")
        item(insert, "live", "e", 4, "user_message", {"content": [text]})
    op = "read_schedule_run_result_items"
    return store(fill), texts(op, "threadId", threadId="files", cursor=-1) + [(op, {"threadId": f"m{i}", "cursor": -1}) for i in range(len(payloads))] + [
        (op, {"threadId": t, "cursor": n}) for t in ("files", "many", "live", "none") for n in (-1, 0, 1, 5, 500, SAFE)] + [(op, {"threadId": "live", "cursor": n}) for n in (-2, SAFE + 1, *WRONG)]


# ── Profile ──

DAY = 86_400_000
TODAY = 20_800
PROVIDERS = [None, "", "claude", "claude:work", "codex", "cursor", "grok:z-ai", "acp-generic:my_tool", ":odd", "a:b:c", "é-ß:x", "opencode", "antigravity", "copilot", "gemini", "commandcode"]
KINDS = ["thread_started", "turn", "message", "goal", "skill", "workflow", "subagent", "mcp", "ai_commit", "ai_pr", "ai_conflict", "ai_other", "tokens", "tokens_v2", "other"]
NAMES = [None, "", " \ufeff", "Review", "skill", " SKILL ", "Workflow", "github", "codex_apps", "CODEX_APPS", "MCP", "mcp-tool_call", "my server-x", "İ", "ﬁle ß", "mcp tool"]
PRICE = {"id": "p1", "model": "m", "source": "https://x.test/a", "reviewedAt": "a", "effectiveFrom": "b", "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75, "cacheWrite1h": 6}
TOKENS = {"input": 1000, "output": 200, "cacheRead": 5000, "cacheWrite": 300}
COST = {"version": 1, "tokens": TOKENS, "estimate": {"amount": 0.0123, "pricing": PRICE}}


def costs():
    """Cost records of every shape. None of them needs a price list."""
    estimate = lambda **k: COST | {"estimate": COST["estimate"] | {"pricing": PRICE | k}}
    out = [COST | {"tokens": TOKENS | {"cacheRead": 0}}, COST, COST | {"observed": {"amount": 0.1, "currency": "USD"}}, {"version": 1}, {"version": 1.0, "observed": {"amount": 0, "currency": "EUR"}}, COST | {"version": 2}, {"version": 1, "observed": {"amount": 0.2, "currency": "USD"}}]
    out += [COST | {"model": m} for m in ("m2", "", " ", 5)] + [COST | {"tokens": TOKENS | t} for t in ({"cacheWrite1h": 25}, {"cacheWrite1h": 900}, {"cacheWrite1h": -1}, {"input": -1}, {"input": 1.0}, {"cacheRead": 0}, {"output": None})]
    out += [COST | {"tokens": 5}, COST | {"estimate": 5}, COST | {"estimate": {"amount": 1}}, COST | {"estimate": {"amount": -1, "pricing": PRICE}}, {k: v for k, v in COST.items() if k != "tokens"}]
    out += [{"version": 1, "observed": o} for o in (5, {"amount": -1, "currency": "USD"}, {"amount": 1, "currency": "usd"}, {"amount": 1, "currency": "USDT"}, {"amount": "1", "currency": "USD"}, {"amount": 1})]
    out += [estimate(id="p2", input=0.1), estimate(id="p1", input=5), estimate(id=5), estimate(source="nope"), estimate(source="a: b"), estimate(source=":x"), estimate(source="x:"), estimate(source="x:\u3000y"), estimate(input=-1), estimate(cacheWrite1h=None), estimate(extra=1)]
    return [dump(c) for c in out] + ["bad", "", "[]"]


def event(insert, r, day, records):
    kind = r.choice(KINDS)
    insert("usage_events", ts=(TODAY - day) * DAY + r.randrange(DAY), kind=kind, provider=r.choice(PROVIDERS), model=r.choice([None, "", "m1", "m2", "é:x"]), mode=r.choice([None, "chat", "cli"]), fast=r.choice([0, 1, 2]),
           effort=r.choice([None, "", "high", "x_high-low"]), name=r.choice(NAMES), value=r.choice([0, 1, 7, 1200, -5, 90_000]), cost_details=r.choice(records) if kind.startswith("tokens") else None)


def profile_asks(r=None):
    asks = [{"offset": o, "todayIndex": TODAY} for o in (0, 60, -720, 840)] + [{"offset": 0, "todayIndex": TODAY, "windowDays": n} for n in (1, 7, 30, 90, 364, 0, -1, None, "7", 7.0)]
    asks += [{"offset": 0, "todayIndex": TODAY, "provider": p} for p in (*PROVIDERS, "none", 5)] + [{"offset": 0, "todayIndex": TODAY + n, "windowDays": w} for n in (-1, 1, -400, 70) for w in (7, None)]
    asks += [{"offset": 0, "todayIndex": TODAY, "nowMs": n} for n in (TODAY * DAY, TODAY * DAY + DAY // 2, 0, -1, None, "x", BIG)]
    asks += [None, {}, {"offset": 0}, {"todayIndex": 0}, {"offset": "0", "todayIndex": 0}, {"offset": 0, "todayIndex": 1.0}]
    return [(op, a) for a in asks for op in ("read_profile_core_stats", "read_profile_token_stats")]


def profile(seed):
    def case():
        r = random.Random(seed)

        def fill(insert, db):
            records = costs()
            for i in range(700):
                event(insert, r, r.choice([0, 0, 1, 2, 3, 6, 7, 13, 14, 29, 30, 59, 60, 200, 363, 364, 400, -1]), records)
        return store(fill), profile_asks()
    return case


def profile_costs():
    """Each record alone, so that a wrong refusal shows. The last ones are of today."""
    records = costs()

    def fill(insert, db):
        for i, raw in enumerate(records + records):
            for value in (0, 100):
                insert("usage_events", ts=(TODAY - (1 if i < len(records) else 0)) * DAY, kind="tokens", provider=f"p{i}", model="m1", value=value, cost_details=raw)
    asks = [{"offset": 0, "todayIndex": TODAY, "windowDays": 7}] + [{"offset": 0, "todayIndex": TODAY, "windowDays": 7, "provider": f"p{i}"} for i in range(2 * len(records))]
    return store(fill), [("read_profile_token_stats", a) for a in asks]


def priced():
    """Records without an estimate, which take their price from the list of that day."""
    models = ["claude-opus-5-6", "claude-sonnet-4-6", "anthropic/claude-sonnet-4-6", "claude-sonnet-4-6[1m]", " Claude-Sonnet-4-6 ", "opus", "none", "", None]
    records = [{"version": 1, "tokens": t} | ({"model": m} if m is not None else {}) for m in (*models[:5], " ") for t in (TOKENS | {"cacheWrite": 0}, TOKENS, TOKENS | {"cacheWrite1h": 100})] + [{"version": 1}]
    day = 1_798_200_000_000 // DAY

    def fill(insert, db):
        for at in (day * DAY, (day - 1) * DAY, (day - 40) * DAY, 1_600_000_000_000):
            for i, record in enumerate(records):
                for model in models:
                    insert("usage_events", ts=at + i, kind="tokens_v2", provider=("claude:work", "codex")[i % 2], model=model, value=1000 + i, cost_details=dump(record))
    return store(fill), [("read_profile_token_stats", {"offset": 0, "todayIndex": day, "windowDays": w}) for w in (7, 30, None)]


def upper_case():
    """Every character that has an upper case, at the start of a word."""
    words = "_".join(chr(c) + "x" for c in range(0x250, 0x20000) if not 0xd800 <= c < 0xe000 and chr(c).upper() != chr(c)) + "_" + "_".join(chr(c) for c in range(1, 0x250))

    def fill(insert, db):
        for kind, row in (("turn", {"effort": words}), ("mcp", {"name": words}), ("mcp", {"name": "ǅ ﬃx-ŉ:ΐ"})):
            insert("usage_events", ts=TODAY * DAY, kind=kind, provider="ß_é", **row)
    return store(fill), [("read_profile_core_stats", {"offset": 0, "todayIndex": TODAY, "windowDays": 1})]


def extreme_tokens():
    """Counts whose sum does not fit into 64 bits."""
    def fill(insert, db):
        for day, values in enumerate(((BIG, BIG), (BIG, 1), (-5,), (-BIG, -BIG, -BIG))):
            for value in values:
                insert("usage_events", ts=(TODAY - day) * DAY, kind="tokens_v2", provider="claude", model="m", value=value)
    return store(fill), [("read_profile_token_stats", {"offset": 0, "todayIndex": TODAY - day, "windowDays": w}) for day in range(5) for w in (1, 2, 7, None)]


def streaks():
    def fill(insert, db):
        for day in (1, 2, 3, 5, 6, 8, 40, 41, 42, 43, 44, 100):
            for hour in (3, 3, 0, 12, 15, 15):
                insert("usage_events", ts=(TODAY - day) * DAY + hour * 3_600_000, kind="turn", provider="claude", value=5)
    return store(fill), [("read_profile_core_stats", {"offset": o, "todayIndex": TODAY + n, "windowDays": w}) for o in (0, 90, -200) for n in (-1, 0, 1, 2) for w in (None, 5, 30)]


def calendar_limits():
    """A window that would wrap below the smallest day, or list every day up to one in the far future, stays bounded."""
    def fill(insert, db):
        for kind, value in (("turn", 5), ("tokens", 5), ("tokens_v2", BIG), ("tokens_v2", BIG), ("turn", BIG), ("turn", BIG)):
            insert("usage_events", ts=TODAY * DAY, kind=kind, provider="claude", model="m", value=value)
        for ts in (BIG, -BIG - 1):
            insert("usage_events", ts=ts, kind="turn", provider="claude", value=1)
            insert("usage_events", ts=ts, kind="tokens", provider="claude", value=1)
    days = [-BIG - 1, -BIG + 40, -10**8, 0, TODAY, 10**8, BIG - 1, BIG]
    asks = [{"offset": 0, "todayIndex": d} for d in days] + [{"offset": o, "todayIndex": TODAY, "windowDays": 7} for o in (BIG, -BIG - 1, 2**62, 153_722_867_280_912)] + [{"offset": BIG, "todayIndex": BIG}]
    asks += [{"offset": 0, "todayIndex": d, "windowDays": w} for d in (-BIG - 1, TODAY, BIG) for w in (7, 40_000, 40_001, BIG, -BIG - 1)] + [{"offset": 0, "todayIndex": TODAY, "nowMs": n} for n in (BIG, -BIG - 1)]
    return store(fill), [(op, a) for a in asks for op in ("read_profile_core_stats", "read_profile_token_stats")]


def failing_events():
    """A row that cannot be read drops the partial rollup."""
    def fill(insert, db):
        insert("usage_events", ts=1, kind="turn", provider="claude")
        insert("usage_events", ts=1, kind="turn", provider="claude", effort=b"\xff", cost_details=b"\xff")
    return store(fill), [(op, {"offset": 0, "todayIndex": 5}) for op in ("read_profile_core_stats", "read_profile_token_stats") for _ in range(2)]


# ── Random requests over the databases of older apps ──

def random_requests(seed):
    def case():
        r = random.Random(seed)

        def source(path):
            Path(path).write_bytes(empty())
            hostdb_seed.fill(path, 86, seed)
        ids = [f"t{i}" for i in range(17)]
        asks = []
        for _ in range(250):
            mode, order = r.choice(["page", "page", "inventory"]), r.choice(["manual", "updated", "created"])
            soft = r.choice([512 * 1024, 9000, 30000])
            ask = {"mode": mode, "order": order, "limit": r.randint(1, 20), "projectLimit": r.randint(1, 12), "summaries": r.random() < .5, "caps": CAPS | {"softPackWireBytes": soft}}
            some = r.sample(ids, 3)
            projection = {"seq": r.randint(0, 9), "gitSummaries": {i: {"b": i} for i in some}, "pendingRemovalIds": some[:1]}
            asks.append(r.choice([
                ("read_catalog_thread_page", {"negotiation": ask, "projection": projection}), ("read_catalog_shell", {"negotiation": ask, "projection": projection}), ("read_catalog_project_page", {"negotiation": ask}),
                ("read_threads_page", {"query": {"limit": r.randint(1, 20)}}), ("read_legacy_thread_catalog", {"query": {"limit": r.randint(1, 20), "projectId": f"p{r.randint(1, 11)}"}}),
                ("read_thread", {"id": some[0]}), ("read_thread_context", {"id": some[0]}), ("read_project", {"id": f"p{r.randint(1, 12)}"}), ("read_project_notes", {"projectId": f"p{r.randint(1, 12)}"}),
                ("read_catalog_membership", {"threadIds": some, "projectIds": ["p1", "x"]}), ("read_prompt_index", {"threadId": some[0]}), ("read_thread_launch", {"id": some[0]}), ("read_schedules", {}),
                ("read_profile_core_stats", {"offset": r.randint(-700, 700), "todayIndex": r.randint(0, 3)}), ("read_profile_token_stats", {"offset": 0, "todayIndex": r.randint(0, 3)}),
                ("read_checkpoint_context", {"id": some[0], "itemId": "i1"}), ("plan_thread_fork", {"threadId": "new", "sourceThreadId": some[0], "createdAt": AT, "title": "é"}),
                ("read_presentation_sources", {"threadId": some[0], "itemIds": ["i1", "i2", "i3"], "commands": False}), ("read_schedule_run_result_items", {"threadId": some[0], "cursor": r.randint(-1, 5)})]))
        return source, asks + [("read_projects", {}), ("read_threads", {}), ("read_tray_snapshot", {}), ("read_legacy_shell_catalog", {}), ("read_location_registry", {})]
    return case


CASES = {
    "projects": projects, "listed-projects": listed_projects, "icons": icons, **{f"icon-cache-{name}": damaged_icon_cache(value) for name, value in CACHES.items()},
    "threads": threads, "thread-list": thread_list, "thread-pages": thread_pages, "damaged-page": damaged_page, "equal-positions": equal_positions, "mixed-orders": mixed_orders, "state": state, "unreadable-state": unreadable_state, "notes": notes, "lookups": lookups, "loose-rows": loose_rows,
    "presentations": presentations, "large-presentations": large_presentations, "prompts": prompts, "broken-prompt": broken_content, "schedules": schedules(),
    **{f"schedules-bad-{column}": schedules(**{column: raw}) for column, raw in (("config", "{"), ("recurrence", ""), ("automation", "[1,"), ("repositories", "nope"), ("last_status", b"\xff"))},
    "schedule-runs": schedule_runs, "inbox": inbox, "timers": timers, "timer-list": timer_list, "catalog-negotiation": catalog_negotiation, "catalog-cursors": catalog_cursors, "overlays": overlays, "fitting-caps": fitting_caps, "shortened-pages": shortened_pages, "empty-catalog": empty_catalog,
    "legacy-refusal": legacy_refusal, "forks": forks, "fork-copies": fork_copies, "run-items": run_items, **{f"profile-{seed}": profile(seed) for seed in range(4)}, "profile-costs": profile_costs, "priced": priced, "upper-case": upper_case, "streaks": streaks, "extreme-tokens": extreme_tokens,
    "failing-events": failing_events, "calendar-limits": calendar_limits, **{f"random-{seed}": random_requests(seed) for seed in range(6)},
}
# Every #[test] of the Rust files of this group, and the cases that check the same.
RUST_TESTS = {
    "writer.rs::get_state_reports_a_failed_read": ["unreadable-state"],
    "reader.rs::cut_catalog_page_continues_after_its_last_row": ["shortened-pages", "blood:every thread arrives when the caps cut each page"],
    "reader.rs::thread_pages_walk_mixed_integer_and_fractional_orders": ["mixed-orders", "blood:every row of a mixed order arrives once"],
    "reader.rs::catalog_pages_walk_mixed_integer_and_fractional_orders": ["mixed-orders", "blood:every row of a mixed order arrives once"],
    "reader.rs::catalog_shell_continues_after_fractional_orders": ["mixed-orders"],
    "reader.rs::integer_orders_keep_the_released_cursor": ["thread-pages", "mixed-orders"],
    "reader/profile.rs::absurd_calendar_values_get_a_bounded_reply": ["calendar-limits", "blood:absurd days and offsets give a bounded reply"],
    "reader.rs::cache_write_hour_cost_uses_token_count": ["profile-costs", "blood:cache writes that last an hour have their own price"],
    "reader.rs::read_projects_matches_db_get_projects_shape_and_order": ["projects", "listed-projects", "lookups"],
    "reader.rs::read_threads_matches_db_get_threads_shape_and_order": ["threads", "thread-list"],
    "reader.rs::read_tray_snapshot_matches_db_get_tray_snapshot_shape": ["thread-list", "threads"],
    "reader.rs::read_state_keys_returns_requested_values_in_request_order": ["state"],
    "reader.rs::read_schedules_matches_db_get_schedules_shape_and_order": ["schedules"],
    "reader.rs::read_project_notes_matches_db_get_project_notes_shape": ["notes"],
    "reader.rs::read_prompt_index_matches_db_read_thread_prompt_index": ["prompts"],
    "reader.rs::read_schedule_runs_matches_db_list_schedule_runs_shape_and_order": ["schedule-runs"],
    "reader.rs::read_threads_page_pages_by_sort_order_and_id": ["thread-pages"],
    "reader.rs::runtime_summaries_count_all_items_and_keep_first_at_highest_position": ["equal-positions"],
    "reader.rs::read_legacy_thread_catalog_pages_threads_and_summarizes_non_archived": ["thread-pages", "damaged-page"],
    "reader.rs::profile_core_rollup_folds_usage_events_into_buckets": ["profile-0", "blood:the snapshot of the activity has tagged counts for each provider and day"],
    "reader.rs::profile_token_rollup_scans_rows_and_prices_legacy_samples": ["priced", "blood:the snapshot of the tokens keeps the events of today apart"],
    "reader.rs::profile_token_rollup_omits_first_exact_timestamp_without_exact_rows": ["blood:the snapshot of the tokens keeps the events of today apart"],
    "reader.rs::sha1_matches_reference_digest": ["catalog-negotiation"],
    "reader.rs::legacy_shell_catalog_pages_threads_with_summaries": ["catalog-negotiation"],
    "reader.rs::catalog_thread_page_requests_git_only_for_packed_threads": ["blood:a host is asked for the Git state of the threads of a page only"],
    "reader.rs::catalog_thread_page_pages_paint_and_inventory_walks": ["catalog-negotiation", "catalog-cursors", "overlays"],
    "reader.rs::catalog_project_page_pages_paint_cursor": ["catalog-negotiation", "catalog-cursors"],
    "reader.rs::catalog_shell_scoped_git_preserves_prefix_and_hash": ["blood:a host is asked for the Git state of the threads of a page only"],
    "reader.rs::catalog_shell_page_returns_prefix_hash_and_rejects_malformed_overlay": ["overlays", "catalog-negotiation"],
    "reader.rs::project_icon_cache_attaches_data_urls_across_all_project_reads_and_respects_exclusions": ["icons"],
    "reader.rs::project_icon_cache_ignores_unknown_version_malformed_and_oversized_entries": ["icons", *(f"icon-cache-{name}" for name in CACHES)],
    "reader.rs::catalog_project_phase1_counts_cached_icon_bytes_for_packing": ["icons"],
    "reader.rs::catalog_thread_phase1_ignores_colliding_project_icon_cache_entries": ["icons"],
    "reader.rs::catalog_project_phase1_and_summaries_preserve_bounds_and_ignore_private_json": ["projects", "catalog-negotiation", "empty-catalog"],
    "reader.rs::project_icon_cache_hydrates_reads_and_catalog_wire_bounds": ["icons"],
    "reader.rs::legacy_config_mode_is_omitted_without_touching_approval_policy": ["projects", "threads", "schedules"],
    "reader/lookup.rs::membership_is_bounded_ordered_and_atomic": ["lookups"],
    "reader/catalog.rs::thread_catalog_keeps_link_snapshots_and_legacy_number_only_rows": ["catalog-negotiation"],
    "reader/catalog.rs::full_shell_serialization_matches_render": ["catalog-negotiation", "fitting-caps"],
    "reader/schedule_runs.rs::partial_results_of_older_hosts_read_as_complete_results": ["schedule-runs"],
    "reader/schedule_runs.rs::result_projection_is_cursor_scoped_deduped_and_compact": ["run-items"],
    "reader/schedule_runs.rs::summary_fallback_joins_text_and_limits_to_two_thousand_utf16_units": ["run-items"],
    "reader/profile.rs::incremental_matches_fresh_across_appends_pruning_and_calendar_changes": ["blood:an incremental rollup equals a fresh one across appends, pruning and calendar changes"],
    "reader/profile.rs::recent_token_periods_match_snapshot_and_preserve_costs": ["profile-costs", "blood:the snapshot of the tokens keeps the events of today apart"],
    "reader/profile.rs::token_ranks_include_estimated_cost_usd_for_providers_accounts_and_recent_periods": ["priced", "profile-0"],
    "reader/profile.rs::filtered_projections_do_not_rescan_previous_usage_rows": ["blood:a projection does not read earlier events again"],
}
# What was broken once in hostdb-writer/reads to see the case fail.
MUTATIONS = {
    "projects": "an empty base branch is sent", "listed-projects": "equal sort orders fall back to the id", "icons": "gif counts as an icon and jpeg does not",
    "icon-cache-version2": "any cache version is read", "icon-cache-text-version": "any cache version is read", "icon-cache-version1.0": "only version 3 is read",
    **{f"icon-cache-{name}": "a cache of this shape gives an icon" for name in ("no-entries", "list", "not-json", "array", "blob")},
    "threads": "'restart' is dropped; starred counts from any number", "thread-list": "equal sort orders fall back to the id", "thread-pages": "the cursor row comes again", "damaged-page": "rows are parsed before the summaries",
    "equal-positions": "ties fall back to the item id", "state": "a missing key is left out", "unreadable-state": "a failed read answers null", "notes": "the revision hashes its parts in another order",
    "lookups": "the length of an id counts bytes", "loose-rows": "a missing project reads as an empty name", "presentations": "dynamic_tool_call is refused", "large-presentations": "the budget of the reply never shrinks",
    "prompts": "a full window counts as truncated", "broken-prompt": "a blob id reads as empty", "schedules": "a weekly time zone keeps its spaces",
    **{f"schedules-bad-{column}": "the error names another column" for column in ("config", "recurrence", "automation", "repositories")}, "schedules-bad-last_status": "a blob status reads as empty",
    "schedule-runs": "101 changed files are kept", "inbox": "equal start times fall back to the insertion order", "timers": "the selection binding is not compared", "timer-list": "watches are ordered by number only",
    "catalog-negotiation": "inventoryIds also works in page mode", "catalog-cursors": "the frontier row is left out", "overlays": "an activity without an agent kind is ignored", "fitting-caps": "a row reserves 4000 bytes",
    "shortened-pages": "a cut page keeps its cursor", "empty-catalog": "two members of the tray change places", "legacy-refusal": "the limit is doubled", "forks": "goals are inherited", "run-items": "an image needs a source",
    **{f"profile-{seed}": "ranks are ascending" for seed in range(4)}, "profile-costs": "savings always come before the cost by category", "priced": "every estimate is an empty object", "upper-case": "ß becomes one S",
    "mixed-orders": "a fraction travels as a JSON number; not-a-number is accepted", "calendar-limits": "one more day is shown; each function that wraps traps instead", "fork-copies": "a second copy of an attachment is accepted; items keep their state",
    "streaks": "a streak must include today", "failing-events": "a failed rollup answers null", **{f"random-{seed}": "the presentation mode is swapped" for seed in range(6)},
}
