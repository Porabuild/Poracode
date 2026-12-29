"""Compare `--import-transfer` and `--chromium-import-stdio`."""
import functools
import gzip
import hashlib
import json
import os
from pathlib import Path
import random
import re
import shutil
import sqlite3
import struct
import tempfile
import time
import zlib

import hostdb_cases_history as history
import hostdb_cases_transfer as transfer
import hostdb_ops
import hostdb_run
import hostdb_seed as seed
from hostdb_fixtures import database, empty
from hostdb_history_store import message, picture

PRIVATE = history.PRIVATE
PEAK = re.compile(rb'"peakRssBytes":(\d+)')


def item(name, **more):
    return {"id": name, "type": "assistant_message", "state": "completed", "payload": message(name), "streams": {"assistant_text": name}, **more}


def squeezed(text, level=6):
    """The header names the level, and the usual level of Python changed after 3.13."""
    return gzip.compress(text, level, mtime=0)


def package(items, last="a1", parts=None, packed=None, header=None, magic=b"PCTXFR01", length=None, after=b"", raw_header=None, **change):
    """A file with one part of items, or whatever a case needs instead."""
    text = items if isinstance(items, bytes) else json.dumps(items, ensure_ascii=False).encode()
    data = squeezed(text, 6 if len(text) < 1 << 22 else 1) if packed is None else packed
    entry = {"name": "items", "length": len(data), "sha256": hashlib.sha256(data).hexdigest(), **change}
    head = {"formatVersion": 1, "transcript": {"throughItemId": last, "turns": []}, "parts": [entry] if parts is None else parts(entry), **(header or {})}
    raw = json.dumps(head).encode() if raw_header is None else raw_header
    return magic + struct.pack(">I", len(raw) if length is None else length) + raw + data + after


def request(thread="moved", **more):
    given = {"id": thread, "projectId": "p1", "title": "Moved", "agentKind": "codex", "config": {"model": "gpt-5"}, "status": "inactive", "attention": "none", "canResumeWithConfig": True, "archived": False,
             "done": False, "starred": True, "presentationMode": "gui", "threadStatusSource": "server", "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:01Z",
             "forkedFrom": {"version": 1, "threadId": "thread-1", "title": "Moved", "throughItemId": "a1", "inheritedTurnCount": 1, "contextStrategy": "transcript"}}
    return {"sortOrder": -1, "attachmentPaths": {}, "thread": given, "turns": [{"startedAt": "s", "endedAt": "e", "anchorItemId": "a1"}], **more}


def members(*texts):
    return b"".join(squeezed(t) for t in texts)


def damaged(data, at, value=None):
    at %= len(data)
    return data[:at] + bytes([data[at] ^ 0xff if value is None else value]) + data[at + 1:]


def packages():
    """Name to file. Both writers must read the good ones and refuse the rest in the same words."""
    good = [item("a1"), item("a2", parentItemId="a1", type="tool_call", state="started"), item("a3", state="updated", payload=None), {"id": "a4", "type": "x", "state": "completed", "streams": {}}]
    text = json.dumps(good, ensure_ascii=False).encode()
    zipped = squeezed(text)
    r = random.Random(3)
    noise = json.dumps([item("a1")] + [item(f"n{i}", payload=message("".join(chr(r.randrange(33, 0x3000)) for _ in range(900)))) for i in range(300)], ensure_ascii=False).encode()
    loud = squeezed(noise)
    named = b"\x1f\x8b\x08\x1c\0\0\0\0\0\xff\x05\0extra" + b"name\0comment\0" + zipped[10:]
    deflated = zlib.compressobj(6, zlib.DEFLATED, -15)
    body = deflated.compress(text) + deflated.flush()
    checked = b"\x1f\x8b\x08\x02\0\0\0\0\0\xff"
    checked += struct.pack("<H", zlib.crc32(checked) & 0xffff) + body + struct.pack("<II", zlib.crc32(text), len(text))
    out = {
        "good": package(good), "spaces": package(b" \n[ \t{" + text[2:-1] + b"\r\n ] \n"), "strange": package([item("a1", x=1, payload={"a": [1e-7, 1e21, 1.0, -0.0, 2**64 - 1], "b": "\\\"}]{", PRIVATE: PRIVATE}, streams={"é": "\n\x01", "toString": "x"})]),
        "images": package([item("a1", payload={"content": [{"image": picture(30, 20)}, picture(30, 20)], "x": picture()}), item("a2", payload=picture()), item("a3", payload="text"), item("a4", payload=[picture(7, 8)])]),
        "long-streams": package([item("a1", streams={"assistant_text": "é😀" * 150_000, "output": "x\n" * 300_000}), item("a2", streams={"constructor": "é😀" * 150_000})]),
        "several-members": package(None, packed=members(text[:5], b"", text[5:90], text[90:])), "large": package(None, packed=loud), "named": package(None, packed=named), "checked-header": package(None, packed=checked), "checked-wrong": package(None, packed=damaged(checked, 10)), "checked-cut": package(None, packed=checked[:11]),
        "other-parts": package(good, parts=lambda e: [e, {"name": "git.bundle-1", "length": 3, "sha256": "0" * 64}], after=b"abc"), "part-first": None, "empty-parent": package([item("a1", parentItemId="")]),
        "attachments": package([item("a1", type="user_message", payload={"content": [
            {"kind": "image", "path": "/old/a", "dataUrl": "x"}, {"kind": "image", "path": "/old/a"}, {"kind": "file", "path": "/old/a", "n": 1}, {"kind": "file", "path": "/other"}, {"kind": "text", "path": "/old/a"}, 5, {"kind": "file"},
            {"kind": "image", "path": "C"}, {"kind": "image", "path": "", "z": 1}]}), item("a2", type="tool_call", payload={"content": [{"kind": "file", "path": "/old/a"}]}), item("a3", payload={"content": {"kind": "file"}}), item("a4", payload="x")]),
    }
    first = b"abc"
    out["part-first"] = package(good, parts=lambda e: [{"name": "0first", "length": 3, "sha256": "0" * 64}, e])
    cut = out["part-first"].index(zipped)
    out["part-first"] = out["part-first"][:cut] + first + out["part-first"][cut:]
    # The layout.
    out.update({
        "empty": b"", "short": b"PCTXFR01\0\0\0", "magic": package(good, magic=b"PCTXFR02"), "header-long": package(good, length=2**32 - 1), "header-over": package(good, length=10**5), "header-cap": package(good, raw_header=b" " * (4 << 20) + b"{}"),
        "header-short": package(good, length=5), "header-bytes": package(good, raw_header=b'{"a":"\xff"}'), "header-list": package(good, raw_header=b"[]"), "header-none": package(good, raw_header=b""), "version-2": package(good, header={"formatVersion": 2}),
        "version-real": package(good, header={"formatVersion": 1.0}), "no-parts": package(good, header={"parts": None}), "parts-object": package(good, header={"parts": {}}), "parts-empty": package(good, parts=lambda e: []), "parts-number": package(good, parts=lambda e: [5]),
        "parts-257": package(good, parts=lambda e: [e] + [{"name": f"p{i}", "length": 0, "sha256": "0" * 64} for i in range(256)]), "parts-256": package(good, parts=lambda e: [e] + [{"name": f"p{i}", "length": 0, "sha256": "0" * 64} for i in range(255)]),
        "part-twice": package(good, parts=lambda e: [e, dict(e, length=0)]), "part-name": package(good, name="Items"), "part-name-dash": package(good, name="-items"), "part-name-long": package(good, name="i" * 65), "part-name-empty": package(good, name=""),
        "part-other": package(good, name="item"), "part-length": package(good, length=None) if False else package(good, parts=lambda e: [dict(e, length=-1)]), "part-real": package(good, parts=lambda e: [dict(e, length=1.5)]), "part-huge": package(good, parts=lambda e: [dict(e, length=2**64 - 1)]),
        "part-over": package(good, parts=lambda e: [dict(e, length=e["length"] + 1)]), "part-under": package(good, parts=lambda e: [dict(e, length=e["length"] - 1)]), "behind": package(good, after=b"x"), "sha-short": package(good, sha256="0" * 63),
        "sha-letters": package(good, sha256="g" * 64), "sha-upper": package(good, sha256=hashlib.sha256(zipped).hexdigest().upper()), "sha-wrong": package(good, sha256="0" * 64), "no-last": package(good, header={"transcript": {}}), "no-transcript": package(good, header={"transcript": 5}),
        "last-empty": package(good, last=""), "last-gone": package(good, last="gone")})
    # The compressed bytes.
    out.update({
        "no-bytes": package(None, packed=b""), "one-byte": package(None, packed=b"\x1f"), "half-header": package(None, packed=zipped[:7]), "header-only": package(None, packed=zipped[:10]), "cut": package(None, packed=zipped[:60]), "cut-trailer": package(None, packed=zipped[:-3]),
        "no-trailer": package(None, packed=zipped[:-8]), "large-cut": package(None, packed=loud[: len(loud) // 2]), "not-gzip": package(None, packed=text), "method": package(None, packed=damaged(zipped, 2)), "flags": package(None, packed=damaged(zipped, 3, 0xe0)),
        "wrong-sum": package(None, packed=damaged(zipped, -6)), "wrong-size": package(None, packed=damaged(zipped, -2)), "large-wrong-sum": package(None, packed=damaged(loud, -6)), "zeros-behind": package(None, packed=zipped + b"\0" * 20),
        "text-behind": package(None, packed=zipped + b"hello"), "one-behind": package(None, packed=zipped + b"\x1f"), "nine-behind": package(None, packed=zipped + b"nine byte"), "ten-behind": package(None, packed=zipped + b"ten bytes!"), "name-cut": package(None, packed=zipped + named[:21]), "second-damaged": package(None, packed=members(text[:90]) + damaged(members(text[90:]), 20)),
        "second-cut": package(None, packed=members(text[:90]) + members(text[90:])[:-9]), "wrong-sum-then-item": package(None, packed=damaged(members(b'[{"id":"a1"},5'), -6))})
    for i, at in enumerate((10, 12, 30, 70, 100)):
        out[f"damaged-{i}"] = package(None, packed=damaged(zipped, at))
        out[f"large-damaged-{i}"] = package(None, packed=damaged(loud, len(loud) * (i + 1) // 6))
    # The JSON of the transcript and of an item.
    a = json.dumps(item("a1")).encode()
    for i, raw in enumerate([b"", b" ", b"{}", b"[]", b"[", b"[ ", b"[,", b"[" + a, b"[" + a + b",", b"[" + a + b",]", b"[" + a + b" " + a + b"]", b"[" + a + b"]x", b"[" + a + b"] \n\0", b"[" + a + b"\0]", b"[5]", b'["x"]', b"[[]]", b"[null]", b"[" + a[:-1],
                             b'[{"id":"a', b'[{"id":"a\\', b"[{]]", b"[{}]", b'[{"id":""}]', b'[{"id":5}]', b'[{"id":"a1","type":""}]', b'[{"id":"a1","type":"x"}]', b'[{"id":"a1","type":"x","state":"done"}]', b'[{"id":"a1","type":"x","state":"started"}]',
                             b'[{"id":"a1","type":"x","state":"started","streams":[]}]', b'[{"id":"a1","type":"x","state":"started","streams":{"a":1}}]', b'[{"id":"a1","type":"x","state":"started","streams":{},"parentItemId":null}]',
                             b'[{"id":"a1","type":"x","state":"started","streams":{},"parentItemId":5}]', b"[" + a + b"," + a + b"]", b'[{"id":"a1","id":"a2","type":"x","state":"started","streams":{}}]', b'[{"a":\xff}]', b'[{"a":"\xff"}]', b'[{"a":"\xe9\x80"}]', b'[{"a":01}]',
                             b'[{"a":"\\ud83d"}]', b'[{"a":1,}]', b'[{"a" 1}]', b'[{"a":\n\n tru}]', b'[{"a":1e999}]', b'[{"a":"\n"}]', b'[{"id":"a1","type":"x","state":"started","streams":{},"payload":' + b"[" * 125 + b"]" * 125 + b"}]",
                             b'[{"id":"a1","type":"x","state":"started","streams":{},"payload":' + b"[" * 127 + b"]" * 127 + b"}]", b'[{"id":"a\\u0031","type":"x","state":"started","streams":{}}]', b"\xef\xbb\xbf[]"]):
        out[f"json-{i}"] = package(raw)
    # The caps: 200000 items, 64 MiB in one of them, 256 MiB in all.
    small = b'{"id":"%d","type":"x","state":"started","streams":{}}'
    many = [small % i for i in range(200_001)]
    out["items-most"] = package(b"[" + b",".join(many[1:]) + b"]", last="7")
    out["items-over"] = package(b"[" + b",".join(many) + b"]", last="7")
    wide = lambda size: b'[{"id":"a1","type":"x","state":"started","streams":{},"y":"' + b"y" * (size - 60) + b'"}]'
    out["item-most"], out["item-over"] = package(wide((64 << 20) - 0)), package(wide((64 << 20) + 1))
    out["json-most"], out["json-over"] = package(b"[" + a + b" " * ((256 << 20) - len(a) - 2) + b"]"), package(b"[" + a + b" " * ((256 << 20) - len(a) - 1) + b"]")
    return out


def requests():
    """Name to thread file, and whether the import can work."""
    good = request()
    thread = good["thread"]
    drop = lambda key: {k: v for k, v in thread.items() if k != key}
    return {
        "plain": good, "moved-files": request(attachmentPaths={"/old/a": "C:\\Users\\Bob\\my file's (1)!~*.png", "C": "c:/x//y/", "": "/é/ü %.png", "/other": 5}), "relative": request(attachmentPaths={"/old/a": "d/e?f#g", "C": "\\\\host\\share"}),
        "drive": request(attachmentPaths={"/old/a": "/C:/x", "C": "C:"}), "no-turns": request(turns=None), "turns-text": request(turns="x"), "turn-number": request(turns=[5]), "turn-odd": request(turns=[{"startedAt": 5, "endedAt": None, "anchorItemId": 7}, {}]),
        "order": request(sortOrder=2**40), "order-real": request(sortOrder=1.5), "paths-list": request(attachmentPaths=[1]), "no-thread": {"turns": []}, "thread-number": request(thread=5), "thread-null": request(thread=None), "no-id": request(thread=drop("id")),
        "id-empty": request(thread=dict(thread, id="")), "no-project": request(thread=drop("projectId")), "project-gone": request(thread=dict(thread, projectId="gone")), "project-empty": request(thread=dict(thread, projectId="")), "exists": request("here"),
        "no-title": request(thread=drop("title")), "no-config": request(thread=drop("config")), "newer-config": request(thread=dict(thread, config={"model": "m", "selectionBinding": {"version": 9}})), "list": [], "number": 5}


def chromium_requests(folder):
    """Bytes for standard input. The paths are those of `chromium_stores`."""
    q = lambda **v: json.dumps(v).encode()
    path = lambda name: str(folder / name)
    out = [q(kind=kind, path=path(name)) for name in chromium_stores() for kind in ("logins", "cookies")]
    out += [q(kind="logins", path=path(name)) for name in ("gone", "link", "folder")] + [q(kind="logins", path=p) for p in ("", "x", "./x", "/")]
    texts = ['', ' ', '{', '{}', '[]', '5', 'null', 'true', '"x"', '1.5', '-0', 'nul', '{"kind":"logins"}', '{"path":"/x"}', '{"kind":"other","path":"/x"}', '{"kind":5,"path":"/x"}', '{"kind":"logins","path":5}', '{"kind":"logins","path":"/x","z":1}',
             ' {"path":"/x","kind":"cookies"} ', '{"kind":"logins","path":"/x"} x', '{"kind":"logins","path":5} x', '{"kind":7} x', '{"kind":"logins","kind":"logins","path":"/x"}', '{"kind":"logins","path":"/x","path":"/y"}', '["logins","/x"]', '["logins"]', '["cookies"]', '["logins",{"path":"/x"}]',
             '["logins","/x",3]', '["logins","/x",3,4]', '["x"]', '[5]', '[null]', '[["logins"],"/x"]', '{"kind":null,"path":"/x"}', '{"kind":[1],"path":"/x"}', '{"kind":{"a":1},"path":"/x"}', '{"kind":1.5}', '{"kind":true}', '{"kind":-1}', '{"kind":"logins","path":null}', '{"kind":"logins","path":[1]}',
             '{"kind":"logins","path":{"a":1}}', '{"kind":"logins","path":1.5}', '{"kind":"logins","path":18446744073709551615}', '{"kind":"logins","path":18446744073709551616}', '{"kind":"logins","path":true}', '{\n"kind":"logins",\n"path":7}', '{"a":1,"kind":"logins"}', '{"":1,"kind":"logins"}',
             '{"kind":"log\\u0069ns","p\\u0061th":"/x"}', '{"kind":"logins","path":"/\\ud83d"}', '["logins","/x",]', '{"kind":"é😀","path":1}', '{"kind":"logins","path":"/x",}', '{"kind":"logins" "path"}', '{"kind":"logins","path":"/x"', '{"kind":"Logins","path":"/x"}', '{"kind":"a\\"\\n","path":"/x"}', '\ufeff{}']
    # A wrong kind counts before broken text behind it.
    texts += ['{"kind":"nope","path":}', '{"kind":"nope","path":"/x"', '{"kind":5,"path":nul}', '{"kind":"nope"', '{"path":5,"kind":tru}', '["nope",}', '{"kind":"nope",}', '{"x":1,"kind":"nope" "', '{"kind":"logins","kind":"nope","path":}',
              '{"a":[1,{"kind":"x"}],"kind":"nope",', '["nope"', '[5,', '[["logins"],', '[{', '{"kind":null,', '{"kind":1.5e3 x', '{"kind":[1,}', '{"kind":{"a":1},x', '{"kind":"logins","x":1,', '{"kind":true', '{"k', '{"kind":"\\ud83d",',
              '{"kind":nul,"x', '{"a":"\\x","kind":5', '{"a" 1,"kind":5', '{"k\\u0069nd":7,', ' { "kind" : "é" , ', '{"kind":"logins","kind"', '{"kind":"logins","kind":', '{"kind":5x', '{"kind":5.x', '{"kind":-x', '{"kind":1e5x', '{"path":5x,"kind":5', '{"kind":05', '{"a":[1 2],"kind":5', '{"a":{"b":tru},"kind":5,']
    out += [t.encode() for t in texts] + [b'{"kind":"logins","path":"\xff"}', b"\0"]
    long = json.dumps({"kind": "logins", "path": "/x"})
    return out + [(long + " " * (65536 - len(long))).encode(), (long + " " * (65537 - len(long))).encode(), b"x" * 70000]


def chromium_stores():
    """Name to SQL. A cookie store has a version that decides about one column."""
    logins = "CREATE TABLE logins (origin_url, action_url, signon_realm, username_value, password_value, blacklisted_by_user, x);"
    cookies = "CREATE TABLE cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, top_frame_site_key);"
    odd = ["'é😀'", "NULL", "5", "1.5", "x'00ff'", "CAST(x'61ff62' AS TEXT)", "''", "9e999", "-0.0", "9223372036854775807", "x''"]
    fill = lambda table, width: "".join(f"INSERT INTO {table} VALUES ({','.join(odd[(i + k) % len(odd)] for k in range(width))});" for i in range(len(odd)))
    out = {"logins": logins + fill("logins", 7), "empty": logins + cookies, "none": "CREATE TABLE x (y);", "few-columns": "CREATE TABLE logins (origin_url); CREATE TABLE cookies (host_key);",
           "broken-view": "CREATE VIEW logins AS SELECT 1 AS origin_url, abs(-9223372036854775808) AS action_url, 1 AS signon_realm, 2 AS username_value, 3 AS password_value, 4 AS blacklisted_by_user;",
           "large-text": logins + "INSERT INTO logins VALUES (printf('%.*c',16777217,'x'),1,1,1,1,1,1);", "large-any": logins + "INSERT INTO logins VALUES (1,1,1,1,1,printf('%.*c',16777217,'x'),1);",
           "large-blob": logins + "INSERT INTO logins VALUES (1,1,1,1,zeroblob(16777217),1,1);", "most-text": logins + "INSERT INTO logins VALUES (printf('%.*c',16777216,'x'),1,1,1,zeroblob(16777216),1,1);",
           "large-reply": logins + "WITH n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4) INSERT INTO logins SELECT printf('%.*c',16777000,'x'),1,1,1,1,1,1 FROM n;",
           "most-rows": logins + "WITH n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100000) INSERT INTO logins SELECT i,1,1,1,1,1,1 FROM n;",
           "many-rows": logins + cookies + "WITH n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100001) INSERT INTO logins SELECT i,1,1,1,1,1,1 FROM n;"
                        "WITH n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100001) INSERT INTO cookies SELECT i,1,1,1,1,1,1,1,1,1 FROM n;"}
    for i, version in enumerate(["14", "15", "'15'", "' +24\n'", "'x'", "15.0", "15.5", "-3", "'-3'", "NULL", "x'3135'", "9e999", "-1.0", "9223372036854775807", "9.3e18", "'99999999999999999999'", "'15.0'", "CAST(x'3135ff' AS TEXT)"]):
        out[f"cookies-{i}"] = cookies + fill("cookies", 10) + f"CREATE TABLE meta (key, value); INSERT INTO meta VALUES ('version', {version}), ('version', 99);"
    out["cookies-old"] = "CREATE TABLE cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite); INSERT INTO cookies VALUES (1,2,3,4,5,6,7,8,9); CREATE TABLE meta (key, value);"
    out["cookies-wrong"] = out["cookies-old"] + "INSERT INTO meta VALUES ('version', 20);"
    return out


def fresh(home):
    """An empty folder. A file that cannot be deleted is still open somewhere, and that is a mistake here."""
    if home.exists():
        shutil.rmtree(home)
    home.mkdir()


def run(rust, blood, folder):
    """{case: comparisons}. Raises when anything differs."""
    folder = Path(folder)
    (folder / "source.db").write_bytes(empty())
    problems, counts, work, today = [], {}, {}, hostdb_ops.days()

    def call(binary, home, *arguments, data=b""):
        code, out, err = hostdb_run.launch(binary, [str(a) for a in arguments], data, expect=hostdb_run.ANY, timeout=240)
        peak = PEAK.search(out)
        if peak and not (int(peak[1]) == 0 if os.name == "nt" else 1 << 20 < int(peak[1]) < 1 << 31):  # Windows has no such number
            problems.append(f"peak {peak[1]}")
        out = PEAK.sub(b'"peakRssBytes":0', out)
        return code, out, err.replace(str(home).encode(), b"<home>")

    def beside(name, act):
        seen, place = [], Path(tempfile.mkdtemp(dir=folder))
        for binary in (rust, blood):
            fresh(place / "side")
            seen.append(act(binary, place / "side"))
        shutil.rmtree(place)
        for left, right in zip(*seen):
            if left != right:
                left, right = str(left), str(right)
                at = next((i for i, (a, b) in enumerate(zip(left, right)) if a != b), 0)
                problems.append(f"{name}: at {at}\n    rust  {left[max(0, at - 200):at + 300]}\n    blood {right[max(0, at - 200):at + 300]}")
        return seen

    def later(name, act):
        kind = "arguments" if name.startswith("--") else name.split()[0]
        counts[kind] = counts.get(kind, 0) + 1
        work[name] = functools.partial(beside, name, act)

    def both(name, act):
        later(name, act)
        return work.pop(name)()

    def files(home):
        """Name, mode and digest of each file. A store is compared by its content."""
        readable = lambda p: p.is_file() and os.access(p, os.R_OK) and not p.name.startswith("state.db")
        return sorted((p.name, oct(p.lstat().st_mode), hashlib.sha256(p.read_bytes()).hexdigest() if readable(p) else "") for p in home.iterdir() if not p.name.endswith(("-wal", "-shm")))

    def store(home, change=""):
        shutil.copyfile(folder / "source.db", home / "state.db")
        with database(home / "state.db") as db:
            db.create_function("schedule_search_text", 1, lambda s: s)
            db.executescript("INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES ('p1', 'P', 'posix', '/p', 'a');"
                             "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('here', 'p1', 'T', 'claude', '{}', 'x', 'none', 'a', 'a');" + change)

    def into(binary, home, data, wanted, change=""):
        store(home, change)
        (home / "package").write_bytes(data)
        (home / "thread.json").write_bytes(wanted if isinstance(wanted, bytes) else json.dumps(wanted, ensure_ascii=False).encode())
        done = call(binary, home, "--import-transfer", home / "package", "--database", home / "state.db", "--thread-file", home / "thread.json")
        return done, hostdb_ops.plain(seed.contents(home / "state.db"), today), files(home)
    made = packages()
    for name, data in made.items():
        def check(binary, home, name=name, data=data):
            (home / "package").write_bytes(data)
            # The largest texts are read once, because they take a second each.
            plain = call(binary, home, "--import-transfer", home / "package", "--parse-only")
            if name.startswith(("json-most", "json-over", "item-", "items-")):
                return plain, files(home)
            lines = call(binary, home, "--import-transfer", home / "package", "--parse-only", "--items-out", home / "items.ndjson")
            return plain, lines, files(home)
        later(f"check {name}", check)
        if len(data) < 3_000_000 and name != "items-most":
            later(f"store {name}", lambda b, home, data=data: into(b, home, data, request()))
    good = {"good", "spaces", "strange", "images", "long-streams", "several-members", "large", "named", "checked-header", "other-parts", "part-first", "empty-parent", "attachments"}
    for name, wanted in requests().items():
        for data in ("attachments", "good"):
            later(f"request {name} {data}", lambda b, home, data=data, wanted=wanted: into(b, home, made[data], wanted))
    for raw in (b"", b"{bad", b'{"a":"\xff"}', b'{"thread":{}} x'):
        later(f"request {raw}", lambda b, home, raw=raw: into(b, home, made["good"], raw))
    deny = lambda table: f"CREATE TRIGGER deny BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT, 'refused {table}'); END;"
    # Only a complete import may leave anything behind.
    for table in ("threads", "main_created_threads", "thread_runtime_items", "thread_completed_turns", "runtime_inline_image_blobs", "thread_runtime_item_image_refs", "thread_runtime_item_stream_heads"):
        later(f"deny {table}", lambda b, home, table=table: into(b, home, made["images"], request(), deny(table)))
    # The scratch file has the whole transcript, so it must go away as well.
    later("deny context", lambda b, home: into(b, home, made["images"], request(), deny("thread_fork_contexts")))
    later("old schema", lambda b, home: into(b, home, made["good"], request(), "UPDATE app_state SET value='80' WHERE key='schema_version';"))
    later("no version", lambda b, home: into(b, home, made["good"], request(), "UPDATE app_state SET value='x' WHERE key='schema_version';"))

    def odd(arguments, prepare=lambda home: None, what=""):
        def act(binary, home):
            store(home)
            (home / "package").write_bytes(made["good"])
            (home / "thread.json").write_text(json.dumps(request()))
            prepare(home)
            try:
                return call(binary, home, *[a.replace("@", str(home)) for a in arguments]), files(home)
            finally:
                os.chmod(home / "package", 0o600)  # Windows deletes no file that is read-only
        later(" ".join(arguments) + what, act)
    base = ["--import-transfer", "@/package"]
    full = base + ["--database", "@/state.db", "--thread-file", "@/thread.json"]
    odd(base)
    odd(base + ["--database", "@/state.db"])
    odd(base + ["--thread-file", "@/thread.json"])
    odd(["--import-transfer", "@/gone", "--parse-only"])
    odd(["--import-transfer", "@", "--parse-only"])
    odd(base + ["--database", "@/new.db", "--thread-file", "@/thread.json"])
    odd(base + ["--database", "@/no/new.db", "--thread-file", "@/thread.json"])
    odd(base + ["--database", "@/package", "--thread-file", "@/thread.json"])
    odd(base + ["--database", "@/state.db", "--thread-file", "@/gone.json"])
    odd(base + ["--database", "@/state.db", "--thread-file", "@"])
    odd(base + ["--parse-only", "--items-out", "@/no/items"])
    odd(base + ["--parse-only", "--items-out", "@"])
    odd(base + ["--parse-only", "--items-out", "@/thread.json"])
    odd(full, lambda home: (home / "thread.fork-context.json").mkdir(), " context is a folder")
    odd(full, lambda home: (home / "thread.fork-context.json").write_text("old text that is longer" * 900), " context exists")
    odd(full, lambda home: os.chmod(home / "package", 0), " package is sealed")
    problems += locked(rust, blood, folder, made["good"])
    problems += exchange(rust, blood, folder, into, both)
    # The browser stores.
    place = folder / "browser"
    shutil.rmtree(place, ignore_errors=True)
    (place / "folder").mkdir(parents=True)
    for name, sql in chromium_stores().items():
        with database(place / name) as db:
            db.executescript(sql)
    if os.name != "nt":  # a link needs a privilege there
        os.symlink(place / "logins", place / "link")
    (place / "garbage").write_bytes(b"no database" * 900)
    (place / "zero").write_bytes(b"")
    asked = chromium_requests(place) + [json.dumps({"kind": "logins", "path": str(place / name)}).encode() for name in ("garbage", "zero")]
    before = files(place)
    for i, data in enumerate(asked):
        later(f"chromium {i} {data[:90]}", lambda b, home, data=data: [call(b, home, "--chromium-import-stdio", data=data)])
    done = dict(zip(work, hostdb_run.together(list(work.values()))))
    refused = [name for name in sorted(good) for kind in ("check", "store") if f"{kind} {name}" in done and done[f"{kind} {name}"][0][0][0] != 0]
    if refused:
        problems.append(f"good packages were refused: {refused}")
    left = done["deny context"][1][2]
    if [f[0] for f in left] != ["package", "state.db", "thread.json"]:
        problems.append(f"deny context left files: {left}")
    if files(place) != before:
        problems.append("a browser store was changed")
    problems += memory(rust, blood, folder)
    hostdb_run.settled(problems)
    return counts


def locked(rust, blood, folder, data):
    """Another writer holds the store for a moment. The import waits for it."""
    home = folder / "side"
    problems = []
    for binary in (rust, blood):
        fresh(home)
        shutil.copyfile(folder / "source.db", home / "state.db")
        db = sqlite3.connect(home / "state.db", isolation_level=None)
        db.execute("INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES ('p1', 'P', 'posix', '/p', 'a')")
        db.execute("BEGIN IMMEDIATE")
        (home / "package").write_bytes(data)
        (home / "thread.json").write_text(json.dumps(request()))
        with hostdb_run.Talk(binary, ["--import-transfer", home / "package", "--database", home / "state.db", "--thread-file", home / "thread.json"]) as talk:
            time.sleep(0.5)
            if talk.process.poll() is not None:
                problems.append(f"{binary} did not wait for the lock: {talk.close(hostdb_run.ANY)}")
            else:
                db.execute("COMMIT")
                talk.close()
        db.close()
    return problems


def exchange(rust, blood, folder, into, both):
    """What one writer stages, the other one imports. The threads must be equal."""
    problems, results = [], []
    shutil.copyfile(folder / "source.db", folder / "staged.db")
    transfer.fill(folder / "staged.db")
    for name, binary in (("rust", rust), ("blood", blood)):
        home = transfer.world(folder / "world", folder / "staged.db")
        for thread in ("t1", "t4", "t6"):
            path = home / transfer.STAGE / "items.json.gz"
            path.unlink(missing_ok=True)
            reply = json.loads(transfer.stage(binary, home / "state.db", {"threadId": thread, "itemsGzipPath": str(path)})[-1])["result"]
            data = package(None, packed=path.read_bytes(), last=reply["throughItemId"])
            wanted = request(turns=reply["turns"])
            seen = both(f"staged by {name}: {thread}", lambda b, side: into(b, side, data, wanted))
            if seen[1][0][0] != 0:
                problems.append(f"staged by {name}: {thread} was refused: {seen[1][0]}")
            results.append((thread, seen[1][1]))
    if results[:3] != results[3:]:
        problems.append("the two staged files give different threads")
    return problems


def memory(rust, blood, folder):
    """The size of the transcript must not show in the memory of a check. An
    import also holds the transcript as one text, because SQLite makes it so."""
    home = folder / "side"
    peaks = {}
    for count in (40, 400):
        fresh(home)
        (home / "package").write_bytes(package([item(f"a{i}", payload=message("é😀" * 60_000)) for i in range(count)]))
        (home / "thread.json").write_text(json.dumps(request()))
        for name, binary, more in (("check", blood, ["--parse-only", "--items-out", home / "lines"]), ("rust", rust, None), ("blood", blood, None)):
            if more is None:
                shutil.copyfile(folder / "source.db", home / f"{name}.db")
                with database(home / f"{name}.db") as db:
                    db.execute("INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES ('p1', 'P', 'posix', '/p', 'a')")
                more = ["--database", home / f"{name}.db", "--thread-file", home / "thread.json"]
            _, out, _ = hostdb_run.launch(binary, ["--import-transfer", home / "package", *more])
            peaks[name, count] = json.loads(out)["peakRssBytes"] / 2**20
    print("  memory in MiB:", ", ".join(f"{name} of {count} items {peak:.0f}" for (name, count), peak in peaks.items()))
    grown = peaks["check", 400] > peaks["check", 40] + 16 or peaks["blood", 400] > peaks["rust", 400] * 1.1
    return [f"memory grows: {peaks}"] if grown else []


# Every test of the reference and what covers it here: a check of `run`, or a
# test of the library.
RUST_TESTS = {
    "transfer_import.rs::imports_a_valid_package_into_the_database": ["store good", "request plain good"],
    "transfer_import.rs::imports_in_parse_only_mode_and_writes_ndjson": ["check good"],
    "transfer_import.rs::rejects_a_package_with_the_wrong_magic": ["check magic"],
    "transfer_import.rs::rejects_a_corrupt_items_part_checksum": ["check sha-wrong"],
    "transfer_import.rs::rejects_trailing_commas_and_bytes_after_the_transcript": ["check json-9", "check json-11"],
    "transfer_import.rs::rejects_duplicate_item_ids": ["check json-33"],
    "transfer_import.rs::rejects_a_missing_through_item_id": ["check last-gone"],
    "transfer_import.rs::enforces_the_decompressed_byte_cap": ["check json-over", "blood:each cap refuses what is one too much"],
    "transfer_import.rs::enforces_the_item_count_cap": ["check items-over", "blood:each cap refuses what is one too much"],
    "transfer_import.rs::refuses_a_thread_that_already_exists": ["request exists good"],
    "transfer_import.rs::rewrites_attachment_paths_like_the_service": ["request moved-files attachments"],
    "transfer_import.rs::local_file_urls_match_the_shared_helper": ["blood:local addresses are those of the shared helper"],
    "transfer_import.rs::normalize_item_strips_unknown_keys_and_keeps_zod_order": ["check strange", "blood:an item keeps its known members in order"],
    "transfer_import.rs::normalize_item_rejects_a_null_parent_and_non_string_streams": ["check json-30", "check json-31", "blood:an item keeps its known members in order"],
    "transfer_import.rs::import_error_codes_are_stable": ["blood:the codes of a failure decide about the exit status"],
    "transfer_import.rs::a_refused_fork_context_leaves_no_scratch_file": ["deny context"],
    # The parser is C in os.c. On Linux its result must be a likely size.
    "transfer_import.rs::parses_proc_status_vm_hwm_in_kib": ["check good"],
    "chromium_import.rs::reads_logins_and_base64_encodes_encrypted_password_blobs": ["chromium"],
    "chromium_import.rs::reads_cookies_with_and_without_partition_key_column": ["chromium"],
    "chromium_import.rs::refuses_relative_and_missing_paths": ["chromium"],
}
# What was changed in the library to see the comparison fail.
MUTATIONS = {
    "check wrong-sum-then-item": "the text before a wrong checksum is lost", "check json-33": "an id may repeat", "chromium": "a cookie store of version 15 has no partition key",
    "deny context": "the scratch file stays behind",
}
