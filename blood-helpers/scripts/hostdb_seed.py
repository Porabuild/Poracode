"""Databases of older apps, filled with the values that migrations have to survive."""
import base64
import json
import random
import sqlite3
import struct
import zlib

UUID = "xxxxxxxx-uuid"


def png(width, height, size=9000, exif=b""):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    head = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    return head + (chunk(b"eXIf", exif) if exif else b"") + chunk(b"IDAT", bytes(size)) + chunk(b"IEND", b"")


def tiff(turn, order=">", kind=3):
    mark = b"MM" if order == ">" else b"II"
    value = struct.pack(order + "HH", turn, 0) if kind == 3 else struct.pack(order + "I", turn)
    return mark + struct.pack(order + "HIH", 42, 8, 1) + struct.pack(order + "HHI", 0x112, kind, 1) + value


def jpeg(width, height, turn=0, size=9000, fill=0):
    app = b"Exif\0\0" + tiff(turn, "<") if turn else b""
    first = b"\xff\xe1" + struct.pack(">H", len(app) + 2) + app if app else b""
    pad = b"\xff\xe2" + struct.pack(">H", fill + 2) + bytes(fill) if fill else b""
    frame = b"\xff\xc0" + struct.pack(">HBHHB", 17, 8, height, width, 3) + bytes([1, 34, 0, 2, 17, 1, 3, 17, 1])
    return b"\xff\xd8" + pad + first + frame + b"\xff\xda" + bytes(size) + b"\xff\xd9"


def webp(kind, size=9000, turn=0):
    if kind == "VP8X":
        body = bytes([8 if turn else 0, 0, 0, 0]) + (99).to_bytes(3, "little") + (49).to_bytes(3, "little")
        data = b"VP8X" + struct.pack("<I", 10) + body
        if turn:
            block = b"Exif\0\0" + tiff(turn, ">", 4)
            data += b"EXIF" + struct.pack("<I", len(block)) + block
        data += b"VP8 " + struct.pack("<I", size) + bytes(size)
    elif kind == "VP8L":
        data = b"VP8L" + struct.pack("<I", size) + b"\x2f\x63\xc0\x0c\x00" + bytes(size)
    else:
        data = b"VP8 " + struct.pack("<I", size) + b"\0\0\0\x9d\x01\x2a\x40\x01\xf0\0" + bytes(size)
    return b"RIFF" + struct.pack("<I", len(data) + 4) + b"WEBP" + data


def url(mime, data, head="data:%s;base64,"):
    return head % mime + base64.b64encode(data).decode()


def images():
    svg = '<svg width="120.5" height=\'80\' viewBox="0 0 9 9">' + "é" * 5000 + "</svg>"
    box = "  <SVG viewBox = '0 0 320 -5 200'>" + " " * 9000 + "</SVG>"
    return [
        url("image/png", png(640, 480)), url("image/png", png(640, 480, exif=tiff(6))),
        url("image/jpeg", jpeg(300, 200)), url("image/jpeg", jpeg(300, 200, 8)), url("image/jpeg", jpeg(301, 201, 5, fill=5000)),
        url("image/gif", b"GIF89a" + struct.pack("<HH", 33, 44) + bytes(9000)),
        url("image/webp", webp("VP8X")), url("image/webp", webp("VP8X", turn=7)), url("image/webp", webp("VP8L")),
        url("image/webp", webp("VP8 ")), base64.b64encode(png(12, 13)).decode(), base64.b64encode(jpeg(12, 13)).decode(),
        url("IMAGE/PNG", png(5, 6), "DATA:%s;charset=x;BASE64,"), svg, box, url("image/svg+xml", svg.encode()),
        "data:image/svg+xml,%3Csvg width='7' height='8'%3E" + "a" * 9000, url("image/png", b"not an image" * 900),
        url("image/png", png(640, 480))[:-3] + "é==", "data:image/png;base64,   ", "<?xml version='1.0'?>" + " " * 9000,
        *("<svg>" + "x" * (n - 5) for n in (8191, 8192, 8193)), url("image/png", png(7, 9), "data:%s;xbase64,"),
        base64.b64encode(png(12, 13)).decode() + "\n", "iVBORw0KGgo", "data:image/jpeg;base64," + "/9j/" + "é" * 9000,
    ]


NUMBERS = '{"cost":0.000003,"big":1e21,"n":-0.0,"m":123456789012345678901,"e":1e-7,"i":18446744073709551615}'
MODELS = ["gemini-4-argon-high", "gemini-3.5-flash-low", "gemini-3-flash-agent", "gemini-3.1-pro-low", "gpt[1M]", "x[200k]", "x[k]",
          "é[1é]", "", "  \u00a0", "opus", "[12k]"]
KINDS = ["antigravity", "acp-generic:antigravity-acp", "antigravity:one", "opencode2", "cursor", "cursor:work", "claude", "grok"]


BROKEN = NEWER = False


def selection(r, kind):
    v = {"agentKind": kind, "model": r.choice(MODELS)}
    if r.random() < .3:
        v["effort"] = r.choice(["High", "", 3])
    if r.random() < .3:
        v["presentationMode"] = r.choice(["gui", "terminal"])
    if r.random() < .5:
        v["selectionBinding"] = {"version": 2 if NEWER else 1, "kind": "family-member", "model": "m", "inertValues": {"fast": True},
                                 "owner": {"agentKind": kind, "presentationMode": "gui"}}
    if r.random() < .4:
        member = {"agentKind": r.choice(KINDS), "model": "m"}
        v["crew"] = {"version": 1, "policy": "crew-only", "lead": {"agentKind": "opencode2"},
                     "roles": [{"id": "a", "label": "A", "selection": member, "fallbacks": [dict(member, runtimeVariant="sdk")]}, 7]}
        if r.random() < .5:
            del v["crew"]["lead"]
            v["crew"]["roles"].pop()
    if r.random() < .3:
        v["contextSize"] = r.choice(["9k", None, 5])
    return v


def config(r, kind):
    return r.choice([json.dumps(selection(r, kind)), json.dumps(selection(r, kind), ensure_ascii=False, separators=(",", ":")), NUMBERS,
                     '{"model":"a[1m]","model":"b[2k]","z":1.0}', *(["[1]", "{broken", "null", '"text"'] if BROKEN else [])]) \
        if r.random() < .4 else json.dumps(selection(r, kind))


def layout(r):
    leaf = {"kind": "leaf", "paneId": r.choice(["draft:p2", "draft:p3#4", "draft:none", "t1"])}
    return {"kind": "split", "children": [leaf, {"kind": "split", "children": [dict(leaf, paneId="draft:p2#1")]}, 5], "size": 0.5}


# Two groups of the same folder, and near misses.
PLACES = [("posix", "/work/App"), ("posix", "/work//App/"), ("posix", "/work/app"), ("windows", "C:\\Work\\App"), ("windows", "c:/work/app/"),
          ("wsl", "/home/me/x/"), ("wsl", "/home/me/x"), ("posix", "/"), ("windows", "\\\\host\\share\\ÄB"), ("windows", "//host/share/äb")]


def project(r, i):
    kind, path = PLACES[i % len(PLACES)]
    optional = lambda value: value if r.random() < .5 else None
    server = lambda n: {"id": r.choice(["one", "two"]), "name": n, "command": "x"}
    return {
        "id": f"p{i + 1}", "name": f"Project {i}", "location_kind": kind, "location_path": None if kind == "wsl" else path,
        "location_distro": r.choice([" Ubuntu ", "ubuntu"]) if kind == "wsl" else None, "location_linux_path": path if kind == "wsl" else None,
        "location_unc_path": "\\\\wsl$\\x" if kind == "wsl" else None, "last_draft_config": config(r, KINDS[i % len(KINDS)]) if r.random() < .8 else None,
        "scripts": optional(json.dumps({"actions": [{"id": r.choice("ab"), "n": i}], "setupScript": r.choice(["", "make"]),
                                        "worktreeCopyPatterns": [r.choice(["*.env", "x"]), 1.0]})),
        "mcp_servers": optional(json.dumps([server("Alpha"), server(r.choice(["ALPHA", "beta"]))])),
        "search_settings": optional(json.dumps({"useIgnoreFiles": r.choice([True, None]), "exclude": {f"k{i}": True, "s": i}})),
        "plugin_overrides": optional(json.dumps({"p": i, f"q{i}": 1})), "pinned_branches": optional('["main"]'),
        "gh_account": optional(f"acct{i}"), "icon": optional("star"), "worktree_location": optional('{"kind":"sibling"}'),
        "workspace_id": optional("w"), "disabled": r.choice([0, 0, 1]), "sort_order": i % 3,
        "created_at": r.choice(["2026-01-02T03:04:05.678Z", "2026-01-02 03:04:05+02:00", "2025-12-31", "bad", "2026-01-02T03:04:05.6Z"])}


def fill(path, version, seed):
    """Insert through SQL and skip what a constraint or a trigger refuses.

    A migration can refuse the whole file for unreadable JSON or for a selection
    of a newer app. Only some seeds have those, so that a refusal does not hide
    the other migrations. Two projects of one folder are merged.
    """
    global BROKEN, NEWER
    BROKEN, NEWER, repeated = seed % 4 == 1, seed % 4 == 2, seed % 4 != 0
    r = random.Random(seed * 1000 + version)
    db = sqlite3.connect(path, isolation_level=None)
    db.create_function("schedule_search_text", 1, lambda s: (s or "").lower() if isinstance(s, str) else "")
    db.execute("PRAGMA foreign_keys=ON")
    known = {name: {c[1]: c for c in db.execute(f"PRAGMA table_info({name})")}
             for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()}

    fed, stored = set(), set()

    def insert(table, row):
        if table not in known:
            return
        row = {**{c: 1 if "INT" in d[2] else "x" for c, d in known[table].items() if d[3] and d[4] is None}, **row}
        columns = [c for c in row if c in known[table]]
        fed.add(table)
        # Leave a column to its default instead of writing null into it.
        columns = [c for c in columns if row[c] is not None or not known[table][c][3]]
        try:
            db.execute(f"INSERT INTO {table} ({','.join(columns)}) VALUES ({','.join('?' * len(columns))})", [row[c] for c in columns])
            stored.add(table)
        except sqlite3.DatabaseError:
            pass

    db.execute("BEGIN")
    for i in range(10):
        insert("projects", project(r, i) if repeated else dict(project(r, i), location_path=f"/only/{i}", location_linux_path=f"/only/{i}"))
    pictures = images()
    for i in range(16):
        kind = KINDS[i % len(KINDS)]
        thread = f"t{i}"
        insert("threads", {
            "id": thread, "project_id": f"p{i % 10 + 1}", "title": f"Thread {i} Σ", "agent_kind": kind, "agent_instance_id": r.choice([None, "x"]),
            "config": config(r, kind), "can_resume_with_config": 1, "status": "idle", "presentation_mode": r.choice(["gui", "terminal"]),
            "session_ref": r.choice([None, '{"providerSessionId":"sdk:1"}', '{"providerSessionId":"old"}', *(["{bad"] if BROKEN else [])]), "archived": i % 2,
            "last_turn_started_at": r.choice([None, "2026-01-01T00:00:00.000Z"]), "terminal_prompt": r.choice([None, "", "hi"]),
            "attention": "none", "mode": "agent", "created_at": f"2026-01-{i + 1:02}T00:00:00.000Z", "updated_at": f"2026-02-{i + 1:02}T00:00:00.000Z"})
        insert("thread_context_usage", {"thread_id": thread, "usage": f'{{"breakdown":[],"maxTokens":{[10**15, 2**53 - 1, 2**53, 0][i // 8]}}}' if i % 8 < 3 else r.choice([
            '{"usedTokens":5,"breakdown":[],"maxTokens":200}', '{"usedTokens":5,"breakdown":[1]}', '{"breakdown":[],"maxTokens":2.5,"z":1e-7}',
            '{"usedTokens":5}', *(["{bad"] if BROKEN else []), '{"breakdown":[],"maxTokens":9007199254740993}'])})
        insert("thread_runtime_gaps", {"thread_id": thread, "source": "s", "reason": "r", "refused_events": 1, "refused_bytes": 2, "epoch": 0, "created_at": 5,
                                       "first_seen_at": 1, "last_seen_at": 2, "token": f"g{i}"})
        insert("thread_completed_turns", {"thread_id": thread, "idx": 0, "started_at": "a", "ended_at": "b", "anchor_item_id": "i0"})
        insert("thread_terminal_scrollback", {"thread_id": thread, "transcript": "out" * i, "output_length": 3 * i, "updated_at": "x"})
        for k in range(6):
            picture = pictures[(i * 6 + k) % len(pictures)]
            nested = {"content": [{"kind": "image", "dataUrl": picture}, {"text": "é"}], "z": {"a": [picture] if k % 2 else 1}, "cost": 1e-7}
            deep = picture
            for level in range(i % 14):
                deep = {"d": deep} if level % 2 else [deep]
            nested["deep"] = deep
            payload = json.dumps(nested, ensure_ascii=k % 3 == 0) if k < 5 else r.choice(['"' + picture.replace('"', "'") + '"', "{bad" + "x" * 9000])
            streams = {"text": "s" * k, "n": 5}
            if version < 36 and i < 3 and k == 0:
                streams["text"] = ("a" * (255_999 + i) + "😀" * 3 + "é" * 300_000)
            insert("thread_runtime_items", {
                "thread_id": thread, "item_id": f"i{k}", "position": k, "type": r.choice(["assistant_message", "goal", "reasoning", "tool_call"]),
                "state": r.choice(["completed", "running"]), "payload": payload, "streams": json.dumps(streams, ensure_ascii=False)})
            insert("thread_runtime_item_payload_origins", {"thread_id": thread, "item_id": f"i{k}", "format_owner_key": r.choice(["a/b.c", "Bad"]),
                                                           "origin_format_version": 1})
    for i in range(12):
        kind = KINDS[i % len(KINDS)]
        project_id = f"p{i % 10 + 1}"
        insert("scheduled_tasks", {"id": f"s{i}", "name": "Ünï", "title": "T", "prompt": "Do ﬁ", "project_id": project_id, "agent_kind": kind,
                                   "config": config(r, kind), "recurrence": "{}", "enabled": 1, "location": "{}", "created_at": "a", "updated_at": "b"})
        insert("scheduled_task_runs", {"id": f"r{i}", "schedule_id": f"s{i}", "thread_id": "t1", "status": ["failed", "completed", "running", "interrupted"][i % 4],
                                       "summary": r.choice([None, "é😀" * 1200, "x" * 1999 + "😀"]), "started_at": f"2026-01-{i + 1:02}",
                                       "completed_at": r.choice([None, "2026-02-01"])})
        for number in (1, 2):
            insert("pr_watches", {"project_id": project_id, "pr_number": number, "agent_kind": kind, "config": json.dumps(selection(r, kind)),
                                  "watch_enabled": r.choice([0, 1]), "auto_merge": r.choice([0, 1]), "active_thread_id": r.choice([None, "", "t1"]),
                                  "blocked_reason": r.choice([None] * 5 + ["duplicate-project-watches"]), "created_at": "a", "updated_at": "b"})
        insert("project_notes", {"project_id": project_id, "doc": r.choice([None, "plain", '{"type":"doc","content":[1]}']),
                                 "todos": r.choice(['[{"id":"a","t":1}]', '[{"id":"a","t":2},{"x":1}]', *(["bad"] if BROKEN else [])]), "updated_at": f"2026-01-{i + 1:02}"})
        insert("usage_events", {"id": i, "ts": i, "provider": kind, "kind": "k", "event": "e", "name": "n"})
        insert("usage_token_ledger", {"provider": r.choice(["opencode", "opencode2"]), "scope_id": f"s{i % 4}", "epoch": 0, "last_counter": i})
        insert("thread_token_usage", {"thread_id": f"t{i % 3}", "member": "", "provider": r.choice(["opencode", "opencode2"]), "model": "m",
                                      "input": i, "output": 1, "cache_read": 0, "cache_write": 0, "total": i, "cost_usd": .1 * i,
                                      "priced_total": 0, "updated_at": i})
    state = {"view": r.choice([{"kind": "draft", "projectId": "p2"}, {"kind": "thread", "panes": ["draft:p2", 5, "draft:p5#2"], "paneLayout": layout(r)}]),
             "groupLayouts": {"g": {"panes": ["draft:p3"], "paneLayout": layout(r)}, "h": 5},
             "poracode-experiments-v1": {"state": {"experiments": {"e": {"projectId": "p2"}, "f": 7}}, "version": 0.10}}
    for key, value in state.items():
        insert("app_state", {"key": key, "value": json.dumps(value)})
    db.execute("COMMIT")
    db.close()
    assert fed == stored, f"schema {version}: no row was accepted by {sorted(fed - stored)}"


# Values that both engines draw at random.
VOLATILE = {("thread_runtime_gaps", "episode_id"), ("thread_history_revisions", "incarnation"),
            ("threads", "workspace_owner_incarnation")}


def contents(path):
    """The schema and every value with its type. Random ids are masked."""
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    db.text_factory = bytes
    out = [db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY rowid").fetchall()]
    for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").fetchall():
        table = name.decode()
        columns = [c[1].decode() for c in db.execute(f'PRAGMA table_info("{table}")')]
        shown = [f"'{UUID}'" if (table, c) in VOLATILE else f'"{c}"' for c in columns]
        out.append((table, db.execute(f"SELECT {','.join(shown)} FROM \"{table}\" ORDER BY {','.join(shown)}").fetchall()))
    for pragma in ("user_version", "auto_vacuum", "journal_mode", "encoding", "page_size", "integrity_check"):
        out.append((pragma, db.execute("PRAGMA " + pragma).fetchall()))
    db.close()
    return out
