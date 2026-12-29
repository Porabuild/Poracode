"""Requests for the operations that read transcripts, images and their pages."""
import base64
import json
import random

import hostdb_seed as seed
from hostdb_history_store import BLOCK, Store, message, picture

CAPS = {"maxWireBytes": 4_000_000, "maxDecodeBytes": 8_000_000, "softPackWireBytes": 500_000}
T = {"threadId": "t1"}
READS = ["read_thread_runtime_items", "read_thread_open_request_items", "read_latest_thread_goal", "read_thread_runtime_cursor",
         "read_completed_turns", "read_context_usage", "read_token_usage"]
ODD = [None, 1, 1.5, -1, True, "", "x", [], {}, 2**63, 1e30]


def bounded(thread="t1", caps=CAPS, limit=50, top=None, **given):
    return "read_bounded_history_items", {"input": {"threadId": thread, "limit": limit, **given}, "caps": caps, **(top or {})}


def snapshot(thread="t1", caps=CAPS, turns=10, top=None, **given):
    return "read_bounded_snapshot", {"threadId": thread, "input": {"caps": caps, "completedTurnsLimit": turns, **given}, **(top or {})}


def everything(thread="t1", items=()):
    """Every way to read a transcript."""
    t = {"threadId": thread}
    out = [(op, t) for op in READS]
    out += [("read_thread_runtime_items_after", dict(t, cursor=c)) for c in (-1, 2)]
    out += [("read_thread_conversation_page", dict(t, limit=n)) for n in (0, 2, 50)]
    out += [("read_thread_runtime_page", dict(t, limit=n, **more)) for n in (0, 1, 3, 50)
            for more in ({}, {"beforePosition": 4}, {"targetTimelineEntryCount": 0}, {"targetTimelineEntryCount": 2}, {"targetTimelineEntryCount": 9, "beforePosition": 7})]
    out += [("read_committed_runtime_snapshot", dict(t, options=o)) for o in (
        {}, {"runtimePage": True, "terminalScrollback": True}, {"runtimePage": True, "targetTimelineEntryCount": 2}, {"terminalScrollback": True, "omitScrollback": True})]
    out += [snapshot(thread), snapshot(thread, compactDetails=True, deferFileChangeBodies=True, targetTimelineEntryCount=3, includeTerminalScrollback=True)]
    out += [bounded(thread), bounded(thread, limit=2), bounded(thread, conversationOnly=True, limit=2),
            bounded(thread, beforePosition=5, targetTimelineEntryCount=2, top={"compactDetails": True, "deferFileChangeBodies": True}),
            bounded(thread, top={"compactDetails": True, "deferFileChangeBodies": True, "imagePreviews": []})]
    out += [("read_completed_turn_page", {"input": dict(t, caps=CAPS, limit=3)}), ("read_history_resume", dict(t, caps=CAPS, limit=3))]
    out += [("read_handoff_transcript", dict(t, maxChars=n)) for n in (150, 900, 100000)]
    for item in items:
        i = dict(t, itemId=item)
        out += [("read_thread_runtime_item", i), ("read_thread_runtime_item", dict(i, options={"includeStreams": False, "rehydrateInlineImages": False})),
                ("read_thread_runtime_item", dict(i, options={"preserveExternalizedImageStubs": True})), ("read_history_detail", dict(i, caps=CAPS))]
    return out


def parameters():
    def source(path):
        with Store(path) as s:
            s.thread()
            s.item("a", payload=message("one"))
    out = [(op, p) for op in READS + ["read_thread_runtime_items_after", "read_thread_runtime_item", "read_thread_conversation_page", "read_thread_runtime_page",
                                      "read_committed_runtime_snapshot", "read_image_reference", "read_history_detail", "read_history_resume", "read_bounded_snapshot",
                                      "read_bounded_history_items", "read_completed_turn_page", "read_conversation_search", "read_handoff_transcript"]
           for p in (None, [], {}, {"threadId": None}, {"threadId": 5}, T, {"threadId": "none"})]
    for odd in ODD:
        out += [("read_thread_runtime_items_after", dict(T, cursor=odd)), ("read_thread_runtime_item", dict(T, itemId=odd)),
                ("read_thread_runtime_item", dict(T, itemId="a", options=odd)), ("read_thread_runtime_item", dict(T, itemId="a", previewSource=odd)),
                ("read_thread_runtime_item", dict(T, itemId="a", options={"includeStreams": odd, "rehydrateInlineImages": odd, "preserveExternalizedImageStubs": odd})),
                ("read_thread_conversation_page", dict(T, limit=odd)), ("read_thread_conversation_page", dict(T, limit=1, beforePosition=odd)),
                ("read_thread_runtime_page", dict(T, limit=odd)), ("read_thread_runtime_page", dict(T, limit=1, beforePosition=odd)),
                ("read_thread_runtime_page", dict(T, limit=1, targetTimelineEntryCount=odd)), ("read_committed_runtime_snapshot", dict(T, options=odd)),
                ("read_committed_runtime_snapshot", dict(T, options={"runtimePage": odd, "targetTimelineEntryCount": odd, "omitScrollback": odd, "terminalScrollback": odd})),
                ("read_history_detail", dict(T, itemId="a", caps=odd)), ("read_history_detail", dict(T, itemId=odd, caps=CAPS)),
                ("read_history_resume", dict(T, caps=CAPS, limit=odd)), ("read_history_resume", dict(T, caps=odd, limit=2)),
                ("read_handoff_transcript", dict(T, maxChars=odd)), ("read_completed_turn_page", {"input": odd}),
                ("read_completed_turn_page", {"input": dict(T, caps=CAPS, limit=odd)}), ("read_completed_turn_page", {"input": dict(T, caps=CAPS, limit=2, cursorIdx=odd)}),
                ("read_completed_turn_page", {"input": {"threadId": odd, "caps": CAPS, "limit": 1}}),
                ("read_bounded_snapshot", dict(T, input=odd)), snapshot(turns=odd), snapshot(targetTimelineEntryCount=odd), snapshot(caps=odd),
                ("read_bounded_history_items", {"input": odd, "caps": CAPS}), bounded(odd), bounded(limit=odd), bounded(beforePosition=odd), bounded(caps=odd),
                bounded(targetTimelineEntryCount=odd), bounded(conversationOnly=odd), bounded(top={"runtimeNotice": odd, "compactDetails": odd, "threadTurnActive": odd}),
                ("read_conversation_search", {"query": odd})]
        out += [("read_conversation_search", {"query": {"query": "one", key: odd}}) for key in ("query", "projectId", "includeArchived", "limit", "cursor")]
        out += [snapshot(caps=dict(CAPS, **{key: odd})) for key in CAPS]
    # The order of the checks decides which problem the caller sees.
    out += [snapshot(caps=None, turns=None, targetTimelineEntryCount=0), snapshot(turns=0, targetTimelineEntryCount=0), snapshot("none", turns=501),
            bounded("none", limit=501), bounded("none", targetTimelineEntryCount=0), bounded(limit=501, caps=None), bounded(targetTimelineEntryCount=101),
            ("read_history_resume", {"threadId": "none", "caps": CAPS}), ("read_history_resume", {"threadId": "none", "caps": CAPS, "limit": 0}),
            ("read_handoff_transcript", dict(T, maxChars=4_000_000)), ("read_handoff_transcript", dict(T, maxChars=4_000_001)),
            ("read_handoff_transcript", dict(T, maxChars=0)), ("read_completed_turn_page", {"input": dict(T, caps=CAPS, limit=501)}),
            ("read_thread_conversation_page", dict(T, limit=2**63 - 1)), ("read_thread_runtime_page", dict(T, limit=2**63 - 1)),
            ("read_thread_runtime_page", dict(T, limit=2**63 - 1, targetTimelineEntryCount=2))]
    return source, out


def usage():
    def source(path):
        with Store(path) as s:
            for name in ("t1", "t2", "t3", "t4", "t5", "t6"):
                s.thread(name)
            for i, anchor in enumerate(["i1", None, "", "é😀"]):
                s.turn(i * 2, f"2026-01-0{i + 1}", "\"é\\\n", anchor)
            s.item("x", at=41)
            s.item("y", at=-5, thread="t2")
            for thread, usage in (("t1", '{"usedTokens":5,"cost":1e-7,"big":18446744073709551615,"z":-0.0,"a":1.0}'), ("t2", "[1,2]"), ("t3", "7"), ("t4", "{bad"), ("t5", "")):
                s.row("thread_context_usage", thread_id=thread, usage=usage)
            for member, provider, model, cost in (("b", "p", "", 0), ("", "z", "m", 1e-7), ("", "a", "é", 0.1), ("", "a", "b", 1e21), ("\0", "a", "b", 3)):
                s.row("thread_token_usage", thread_id="t1", member=member, provider=provider, model=model, input=1, output=2, cache_read=3,
                      cache_write=2**62, total=5, cost_usd=cost, priced_total=1, updated_at=9)
            s.row("thread_token_usage", thread_id="t2", member="m", provider="p", input="text", updated_at=1)
    return source, [(op, {"threadId": f"t{i}"}) for i in range(1, 8) for op in READS]


def items():
    def source(path):
        with Store(path) as s:
            for i in range(1, 9):
                s.thread(f"t{i}")
            for i, state in enumerate(["completed", "updated", "started", "", "é"]):
                s.item(f"s{i}", payload=message("é😀"), state=state)
            for i, payload in enumerate([None, "", "{bad", "null", "5", '{"a":1.0,"b":-0.0,"c":1e21,"d":0.000001,"a":2}', "[1]", '"x"', "\t{}", "", b"\xff", 7]):
                s.item(f"p{i}", payload=payload, thread="t2" if i < 10 else f"t{i - 7}")
            s.item("child", parent="s0")
            s.item("empty-parent", parent="")
            s.item("u", "user_message", {"content": [
                {"kind": "file", "path": "C:\\a.png", "mimeType": "image/png"}, {"kind": "file", "path": "r.png"}, 5, None,
                {"kind": "file", "mimeType": "image/png", "source": None}, {"kind": "file", "mimeType": "image/png", "source": "mention"},
                {"kind": "image", "mimeType": "image/png"}, {"kind": "file", "mimeType": "text/plain"}, {"kind": "file", "mimeType": 5}]})
            s.item("u2", "user_message", {"content": {"0": {"kind": "file", "mimeType": "image/png"}}})
            s.item("not-user", "assistant_message", {"content": [{"kind": "file", "mimeType": "image/png"}]})
            for i, (kind, state) in enumerate([("pending_request", "started"), ("request", "completed"), ("a_request_b", ""), ("REQUEST", "started"), ("requests", "updated")]):
                s.item(f"r{i}", kind, {"q": i}, state=state)
            s.item("g1", "goal", {"objective": "old"})
            s.item("g2", "goal", {"objective": "new"}, {"n": "head"})
            s.tail("g2", "n", ["tail"], 3)
            # More than the 500 newest of the two kinds.
            for i in range(800):
                s.item(f"n{i}", ["assistant_message", "file_change", "reasoning"][i % 3], None, thread="t5")
            s.item("", payload={}, thread="t6")
            s.item("no-type", "", {}, thread="t7")
    out = []
    for i in range(1, 9):
        out += everything(f"t{i}", {1: ["s1", "child", "u", "u2", "g2", "gone"], 2: ["p2", "p5", "p9"], 6: [""], 7: ["no-type"]}.get(i, []))
    return source, out + [("read_thread_runtime_items_after", {"threadId": "t5", "cursor": c}) for c in (0, 119, 798, 799, -(2**63))]


# How stored JSON of a seed can look without an index.
SEEDS = ['{"text":42}', '["a",null,{"b":[1,null,"x"]},true]', "null", "bad", '"é😀z"', "", "{}", '{"a":null,"b":"x","c":[1.0,[2,null]],"d":{"e":1},"f":1e21,"g":true}',
         '{"constructor":"c"}', '{"a":"one","a":"two"}', None, "1.5", '{"a":"line\\npart"}', '{"":"empty"}']


def plain_streams():
    def source(path):
        with Store(path) as s:
            for i, raw in enumerate(SEEDS):
                s.thread(f"t{i}")
                s.item("bare", streams=raw, thread=f"t{i}")
                s.item("tail", streams=raw, thread=f"t{i}")
                s.tail("tail", "a", ["part\nnext ", "é😀"], 0, f"t{i}")
                s.tail("tail", "zz", ["only"], None, f"t{i}")
                s.item("gap", streams=raw, thread=f"t{i}")
                s.tail("gap", "a", ["part\nnext"], 7, f"t{i}")
                s.tail("gap", "b", [], 9, f"t{i}")
                s.tail("gap", "0", ["no line"], 1, f"t{i}")
                s.tail("gap", "c", ["\n"], 1, f"t{i}")
    return source, [r for i in range(len(SEEDS)) for r in everything(f"t{i}", ["bare", "tail", "gap"])]


SPLIT = "a😀b"  # Its pair is cut by a seed or a block that ends after two units.
PRIVATE = "\U0010f800\U0010ffff\U0010f7ff"
HEADS = {
    "plain": lambda s, t: s.head("i", "text", "head", thread=t),
    "seeded": lambda s, t: s.head("i", "text", "seed-block!", 5, t),
    "blocks": lambda s, t: s.head("i", "text", "é" * (BLOCK * 2 + 5), 0, t),
    "exact": lambda s, t: s.head("i", "text", "x" * BLOCK, 0, t),
    "full": lambda s, t: s.head("i", "text", "y" * 256000, 0, t),
    "over": lambda s, t: s.head("i", "text", "y" * 256001, 0, t),
    "pair": lambda s, t: s.head("i", "text", "a" * (BLOCK - 1) + "😀" + "b", 0, t),
    "half": lambda s, t: s.head("i", "text", "a\ud83d", 0, t),
    "low": lambda s, t: s.head("i", "text", "\udc00b\ud83d\ud83d\udc00", 0, t),
    "private": lambda s, t: s.head("i", "text", PRIVATE, 0, t),
    "private-half": lambda s, t: s.head("i", "text", "\udbfe", 0, t),
    "empty": lambda s, t: s.head("i", "text", "", 0, t),
    "key": lambda s, t: s.head("i", "text", "x", 0, t, key="text"),
    "key-escape": lambda s, t: s.head("i", "text", "x", 0, t, key='"t\\u0065xt"'),
    "key-private": lambda s, t: s.head("i", PRIVATE, "x", 0, t),
    "key-half": lambda s, t: s.head("i", "text", "x", 0, t, key='"\\ud83d"'),
    "key-number": lambda s, t: s.head("i", "text", "x", 0, t, key="5"),
    "bad-next": lambda s, t: s.head("i", "text", "head", 0, t, next_seq=2),
    "bad-open": lambda s, t: s.head("i", "text", "head", 0, t, open_chars=3),
    "no-open": lambda s, t: s.head("i", "text", "head", 0, t, open_seq=None, open_chars=0),
    "open-zero": lambda s, t: s.head("i", "text", "x" * BLOCK, 0, t, open_seq=0, open_chars=0),
    "open-early": lambda s, t: s.head("i", "text", "x" * (BLOCK + 3), 0, t, open_seq=0),
    "open-full": lambda s, t: s.head("i", "text", "y" * 256000, 0, t, open_seq=31, open_chars=5),
    "open-only-chars": lambda s, t: s.head("i", "text", "x" * BLOCK, 0, t, open_chars=5),
    "bad-wire": lambda s, t: s.head("i", "text", "head", 0, t, head_wire_bytes=25),
    "low-wire": lambda s, t: s.head("i", "text", "head", 0, t, head_wire_bytes=-1),
    "bad-units": lambda s, t: s.head("i", "text", "head", 0, t, head_json_units=25),
    "bad-content": lambda s, t: s.head("i", "text", "head", 0, t, head_has_content=2),
    "bad-last": lambda s, t: s.head("i", "text", "head", 0, t, head_last_unit=101),
    "no-last": lambda s, t: s.head("i", "text", "head", 0, t, head_last_unit=-1),
    "empty-last": lambda s, t: s.head("i", "text", "", 0, t, head_last_unit=5),
    "short": lambda s, t: s.head("i", "text", "head", 0, t, blocks=[]),
    "wrong-seq": lambda s, t: s.head("i", "text", "head", 0, t, blocks=[(1, 4, b"h\0e\0a\0d\0")]),
    "wrong-size": lambda s, t: s.head("i", "text", "head", 0, t, blocks=[(0, 4, b"h\0e\0")]),
    "wrong-count": lambda s, t: s.head("i", "text", "head", 0, t, blocks=[(0, 3, b"h\0e\0a\0")]),
    "small-block": lambda s, t: s.head("i", "text", "x" * (BLOCK + 3), 0, t, blocks=[(0, BLOCK - 1, b"x\0" * (BLOCK - 1)), (1, 4, b"x\0" * 4)]),
    "minus-seed": lambda s, t: s.head("i", "text", "head", 0, t, seed_chars=-1),
    "large-seed": lambda s, t: s.head("i", "text", "head", 0, t, seed_chars=5),
    "too-long": lambda s, t: s.head("i", "text", "head", 0, t, head_chars=256002),
    "large-count": lambda s, t: s.head("i", "text", "head", 0, t, head_chars=2**62, head_wire_bytes=0),
    "minus-id": lambda s, t: s.head("i", "text", "head", 0, t, head_id=-3) if False else s.db.execute(
        "INSERT INTO thread_runtime_item_stream_heads VALUES (-3,?,'i','\"text\"',0,0,0,0,NULL,0,0,0,0,-1)", (t,)),
}
HEAD_SEEDS = {"seeded": {"text": "seed-", "other": "o"}, "private": {"text": "ignored"}}


def lone_halves():
    """JSON of JavaScript with half of a pair, or with many levels."""
    deep = "[" * 200 + "1e999" + "]" * 200
    values = ['{"assistant_text":"cut \\ud83d"}', '{"\\ud83d":"key","assistant_text":"\\ude00\\ud83d\\ude00"}', '{"assistant_text":"x","n":' + deep + "}"]
    payloads = ['{"content":[{"kind":"text","text":"cut \\ud83d"}]}', '{"name":"Bash \\ud83d","\\udc00":[1.0,-0.0,1e999]}', '{"name":"Bash","result":' + deep + "}"]
    files = ['{"changeKind":"create","path":"\\ud83d","diffSummary":{"added":0,"removed":0},"result":{"changes":[{"path":"\\ud83d","kind":{"type":"add"},"diff":"a"}]}}',
             '{"changeKind":"create","path":"a","diffSummary":{"added":-0,"removed":1e999},"result":{"changes":[{"path":"a","kind":{"type":"add"},"diff":"a"}]}}']

    def source(path):
        with Store(path) as s:
            for i in range(3):
                s.thread(f"t{i}")
                for kind in ("user_message", "assistant_message", "tool_call", "command_execution"):
                    s.item(f"{kind}-s", kind, message("ok", name="x"), values[i], thread=f"t{i}")
                    s.item(f"{kind}-p", kind, payloads[i], {"assistant_text": ""}, thread=f"t{i}")
                s.item("tail", streams=values[i], thread=f"t{i}")
                s.tail("tail", "assistant_text", [" and more"], 0, f"t{i}")
            for i, file in enumerate(files):
                s.item(f"file{i}", "file_change", file, thread="t0")
                s.origin(f"file{i}", thread="t0")
            s.thread("t3")
            s.item("indexed", thread="t3")
            s.head("indexed", "other", "x", 0, "t3")
            s.item("plain", streams=values[0], thread="t3")
    return source, [r for i in range(4) for r in everything(f"t{i}", ["tail", "assistant_message-p"])]


def indexed_streams():
    def source(path):
        with Store(path) as s:
            for i, (name, write) in enumerate(HEADS.items()):
                t = f"t{i}"
                s.thread(t)
                s.item("i", payload={"model": "m"}, streams=HEAD_SEEDS.get(name, {}), thread=t)
                write(s, t)
                if name == "seeded":
                    s.head("i", "other", "o\n", 1, t, order=1)
                    s.tail("i", "text", ["tail-", "end\nlast"], 42, t)
                    s.tail("i", "new", [PRIVATE, "\n" + PRIVATE], 2, t)
                    s.tail("i", "gone", [], 5, t)
                elif name in ("half", "private-half"):
                    s.tail("i", "text", ["\udc00".encode("utf-16", "surrogatepass").decode("utf-16", "replace"), "x"], 0, t)
                elif name in ("private", "pair", "empty"):
                    s.tail("i", "text", [PRIVATE], 0, t)
    return source, [r for i in range(len(HEADS)) for r in everything(f"t{i}", ["i"])]


# A seed beside an index: (seed, units of it that the index claims).
CLAIMS = [('{"text":"a"}', 1), ('{"text":"a"}', 2), ('{"text":5}', 0), ('{"other":"a"}', 0), ("[]", 0), ("bad", 0), ("", 0), ("{}", 1), ('{"text":"a","toString":"b"}', 0),
          ('{"text":"\\ud83d"}', 1), ('{"text":"é😀"}', 3), (json.dumps({"text": "z" * 256002}), 0), (None, 0), ('{"text":""}', 0), ('"x"', 0),
          ('{"text":"' + "\U0010f800" + '"}', 2), ('{"text":"\\udbfe\\udc00"}', 2)]


def seeds_of_heads():
    def source(path):
        with Store(path) as s:
            for i, (raw, claimed) in enumerate(CLAIMS):
                t = f"t{i}"
                s.thread(t)
                s.item("i", streams=raw, thread=t)
                known = (json.loads(raw).get("text") if claimed and raw != "{}" else "") or "é" * claimed
                s.head("i", "text", (known + "é" * claimed)[:claimed] + "\udc00!" if known[:1] == "\ud83d" else known + "!", claimed, t)
    return source, [r for i in range(len(CLAIMS)) for r in everything(f"t{i}", ["i"])]


def stubs():
    """Images outside the payload: which stubs count, and what comes back."""
    rotated = seed.jpeg(300, 200, 8)
    kinds = [("data_url", "data:image/png;base64,", "image/png", seed.png(64, 48)), ("raw_base64", "", "image/jpeg", seed.jpeg(300, 200)),
             ("raw_base64", "", "image/jpeg", rotated), ("raw_svg", "", "image/svg+xml", "<svg width='5' height='6'>é</svg>".encode()),
             ("data_url", "data:image/webp;base64,", "image/webp", seed.webp("VP8X", turn=7)), ("raw_base64", "", "image/png", b"not an image"),
             ("raw_base64", "", "image/gif", b"GIF89a\x21\0\x2c\0" + bytes(90)), ("raw_svg", "", "image/svg+xml", b"\xff<svg>"),
             ("raw_base64", "", "image/png", seed.png(640, 480, exif=seed.tiff(6)))]

    def damage(stub):
        good = dict(stub, width=300, height=769, oriented=1)
        return [good, dict(good, oriented=2), dict(good, width=0), dict(good, height="5"), dict(good, bytes=0), dict(good, bytes=2**53), dict(good, width=2**53),
                dict(good, mime=""), dict(good, hash="A" * 64), dict(good, hash="b" * 64), {k: v for k, v in good.items() if k != "height"},
                dict(good, **{"$poracodeInlineImageBlob": 2}), dict(good, bytes=1.0), dict(good, extra=1e-7), "text", None]
    paths = ['["images",0]', '["images",-1]', '["images","0"]', '["images",1.0]', "[]", "bad!", '["images",9]', '["gone",0]', '{"a":1}', '["images",[0]]', '["images",0,"hash"]']

    def source(path):
        with Store(path) as s:
            s.thread()
            s.thread("t2")
            s.thread("t3")
            for i, (encoding, header, mime, data) in enumerate(kinds):
                stub = s.blob(data, encoding, header, mime)
                for k, sized in enumerate((stub, dict(stub, width=300, height=769), dict(stub, width=300, height=769, oriented=1))):
                    s.item(f"k{i}-{k}", "tool_call", {"name": "Bash", "result": {"content": [{"image": sized}, "é"]}, "images": [sized, sized], "n": 1.0})
                    for where in ('["images",0]', '["images",1]', '["result","content",0,"image"]'):
                        s.ref(f"k{i}-{k}", where, stub["hash"])
            jpeg = s.blob(kinds[1][3], "raw_base64", "", "image/jpeg")
            for i, stub in enumerate(damage(jpeg)):
                s.item(f"d{i}", "tool_call", {"name": "Bash", "images": [stub]}, thread="t2")
                s.ref(f"d{i}", '["images",0]', jpeg["hash"], "t2")
            for i, where in enumerate(paths):
                s.item(f"p{i}", "tool_call", {"name": "Bash", "images": [jpeg]}, thread="t2")
                s.ref(f"p{i}", where, jpeg["hash"], "t2")
            lost = dict(jpeg, hash="c" * 64, width=7, height=8, oriented=1)
            s.item("lost", "tool_call", {"name": "Bash", "images": [lost]}, thread="t2")
            s.ref("lost", '["images",0]', "c" * 64, "t2")
            s.item("marker", payload={"text": "$poracodeInlineImageBlob"}, thread="t3")
    out = everything("t1", [f"k{i}-{k}" for i in range(len(kinds)) for k in range(3)])
    out += everything("t2", [f"d{i}" for i in range(16)] + [f"p{i}" for i in range(len(paths))] + ["lost"]) + everything("t3", ["marker"])
    return source, out + previews_of(out)


def previews_of(requests):
    """The same bounded reads by an owner that keeps previews."""
    return [(op, dict(p, imagePreviews=[{"key": 5}, {"key": "k", "preview": "x"}, 7])) for op, p in requests if "bounded" in op or "detail" in op]


def image_budget():
    """A reply may hold 256 MiB of images. Places that share an image count each."""
    def source(path):
        with Store(path) as s:
            for name, count in (("t1", 11), ("t2", 1)):
                s.thread(name)
                stub = s.blob(bytes(20 << 20), "raw_base64", "", "image/png")
                s.item("i", payload={"images": [stub] * count}, thread=name)
                for i in range(count):
                    s.ref("i", ["images", i], stub["hash"], name)
            s.thread("t3")
            s.db.execute("INSERT INTO runtime_inline_image_blobs VALUES (?,'raw_base64','','image/png',zeroblob(268435457),9,NULL,NULL)", ("d" * 64,))
            s.item("i", payload={"images": [{"$poracodeInlineImageBlob": 1, "hash": "d" * 64, "mime": "image/png", "bytes": 9}]}, thread="t3")
            s.ref("i", ["images", 0], "d" * 64, "t3")
    return source, [("read_thread_runtime_item", {"threadId": t, "itemId": "i"}) for t in ("t1", "t3")] + [bounded("t2")]


def huge_image_sizes():
    """The stored size of an image decides about the caps, and it can be any number."""
    def source(path):
        with Store(path) as s:
            for i, size in enumerate((1_600_000_000_000_000_000, 2**63 - 1)):
                s.thread(f"t{i}")
                stub = s.blob(seed.png(30 + i, 20), mime="image/png")
                s.item("i", "image_view", {"name": "x", "images": [stub]}, thread=f"t{i}")
                s.ref("i", ["images", 0], stub["hash"], f"t{i}")
                s.db.execute("UPDATE runtime_inline_image_blobs SET inline_utf8_bytes=? WHERE blob_hash=?", [size, stub["hash"]])
    out = [x for t in ("t0", "t1") for x in (bounded(t), ("read_history_detail", {"threadId": t, "itemId": "i", "caps": CAPS}), snapshot(t))]
    return source, [*out, *previews_of(out), ("ping", {})]


def references():
    """Resolve places of images, and ask for the sources of previews."""
    small = "iVBORw0KGgo" + "A" * 5
    svg = "<svg width='5' height='6'>é</svg>"
    texts = [picture(), small, svg, "data:image/svg+xml,%3Csvg%3E", "not an image", 5, " DATA:image/png;BASE64,AAAA", "  data:image/png", "PHN2Zw"]

    def source(path):
        with Store(path) as s:
            s.thread()
            s.item("in", "tool_call", {"name": "Bash", "images": texts})
            for i, (encoding, data) in enumerate((("raw_base64", seed.jpeg(30, 20)), ("raw_svg", svg.encode()))):
                stub = s.blob(data, encoding, "", "image/jpeg" if i == 0 else "image/svg+xml")
                s.item(f"out{i}", "tool_call", {"name": "Bash", "images": [stub, stub]})
                s.ref(f"out{i}", ["images", 0], stub["hash"])
            s.item("lost", payload={"images": [dict(stub, hash="c" * 64)]})
            s.ref("lost", ["images", 0], "c" * 64)
            s.item("none")
            s.item("bad", payload="{bad")
    import hashlib
    digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
    jpeg, drawing = digest(base64.b64encode(seed.jpeg(30, 20)).decode()), digest(svg)
    paths = [["images", i] for i in range(10)] + [["images", 0.0], ["images", -1], ["images", None], [], None, "images", ["images"], ["images", "0"], ["images", 2**64 - 1], [["images"], 0]]
    out = []
    for item in ("in", "out0", "out1", "lost", "none", "bad", "gone"):
        for p in paths:
            out += [("read_image_reference", dict(T, itemId=item, path=p, mode=mode)) for mode in ("full", "metadata")]
        for mode in ("preview", "other", None, 5):
            for sent in ({}, {"hash": jpeg, "bytes": 12092}, {"hash": drawing, "bytes": len(svg.encode())}, {"hash": jpeg, "bytes": 5}, {"hash": "c" * 64, "bytes": 34}):
                out.append(("read_image_reference", dict(T, itemId=item, path=["images", 0], mode=mode, **sent)))
        for i, text in enumerate(texts):
            if isinstance(text, str):
                sent = {"path": ["images", i], "hash": digest(text), "bytes": len(text.encode())}
                out += [("read_thread_runtime_item", dict(T, itemId=item, previewSource=dict(sent, **more))) for more in ({}, {"hash": jpeg}, {"bytes": 7})]
        for sent in ({"hash": jpeg, "bytes": 12092}, {"hash": drawing, "bytes": len(svg.encode())}, {"hash": "c" * 64, "bytes": len(svg.encode())}, {"hash": jpeg, "bytes": 0},
                     {"hash": jpeg, "bytes": 8388609}, {"hash": 5, "bytes": 5}, {"bytes": 5}, {"hash": jpeg}):
            out += [("read_thread_runtime_item", dict(T, itemId=item, previewSource=dict(sent, path=p))) for p in (["images", 0], ["images", 1], [], None, ["images", 0.0])]
    return source, out + everything("t1", ["in", "out0", "out1"])


def jpeg_bytes():
    return len(base64.b64encode(seed.jpeg(30, 20)))


def inline_previews():
    """Large images inside payloads become references, with previews if known."""
    pictures = [p for p in seed.images()] + [picture(size=8 << 20), "iVBORw0KGgo" + "A" * 8181, "iVBORw0KGgo" + "A" * 8180]

    def source(path):
        with Store(path) as s:
            s.thread()
            s.thread("t2")
            for i, p in enumerate(pictures):
                s.item(f"i{i}", "tool_call", {"name": "Bash", "result": {"content": [{"image": p}]}, "x": {"deep": [[p]]}})
            for i in range(40):
                s.item(f"m{i}", payload={"a": picture(i + 1, 9), "k\0" + "é" * (3000 if i == 3 else 1): picture(i + 1, 9)}, thread="t2")
            # Requests for previews have a budget of 8 MiB. A small one still fits.
            s.thread("t3")
            s.item("b", payload={"a": [picture(i + 1, 9, size) for i, size in enumerate((2_300_000, 2_300_000, 2_300_000, 9000))]}, thread="t3")
    import hashlib
    known = [{"key": f"t2\0m{i}\0[\"a\"]\0" + hashlib.sha256(picture(i + 1, 9).encode()).hexdigest(), "preview": f"small {i}"} for i in range(5, 40, 3)]
    out = everything("t1", ["i0", "i5"]) + everything("t2")
    out += [bounded("t2", top={"imagePreviews": known}), snapshot("t2", top={"imagePreviews": known}), bounded("t2", limit=500, top={"imagePreviews": []}),
            bounded("t3", dict(CAPS, maxWireBytes=30_000_000, maxDecodeBytes=60_000_000), top={"imagePreviews": []})]
    return source, out + previews_of(out)


def created_files():
    """The line counts of files that were created, in every shape of the payload."""
    def change(path="a", diff="one\ntwo\n", kind="add", **more):
        return {"path": path, "kind": {"type": kind}, "diff": diff, **more}

    def payload(changes, added=0, removed=5, **more):
        return {"changeKind": "create", "path": "a", "diffSummary": {"added": added, "removed": removed, "x": 1.0}, "result": {"changes": changes}, **more}
    base = payload([change()])
    shapes = [base, payload([change()], 2, 0), payload([change(diff="one")]), payload([change(), change("b", "x\n\ny")]), payload([]), payload([change()] * 64), payload([change()] * 65),
              payload([change(kind="update")]), payload([change(diff="")]), payload([change("b")]), payload([change("\ufeff a \n")]), payload([change("\x85a")]), payload([change("\u00a0a")]),
              payload([change(" ")]), dict(base, path=" a"), dict(base, path=""), payload([change(truncated=True)]), payload([change(elided=True)]), payload([change(omitted=True)]),
              dict(base, truncated=True), dict(base, omitted=True), dict(base, elided=False), payload([change()], -1), payload([change()], 1.0), payload([change()], 1.5), payload([change()], 2**60),
              payload([change()], None), payload([change()], 2.0, 0.0), dict(base, changeKind="edit"), dict(base, diffSummary=5), dict(base, diffSummary={"added": 1}), dict(base, args={"changes": [change()]}),
              dict(base, args={"changes": [change(diff="other")]}), dict(base, args=None), dict(base, args={"changes": [change(), change()]}),
              {k: v for k, v in dict(base, args={"changes": [change()]}).items() if k != "result"}, dict(base, result=None), dict(base, result={"changes": [change()], "omitted": True}),
              payload([change(diff="x" * 262142)]), payload([change(diff="x" * 262143)]), payload([change(diff="x" * 250000)], pad="y" * 300000), [1], "text", payload([change(diff="é😀\n", more=-0.0)], y=1e21),
              payload([dict(change(), kind="add")]), payload([5]), payload([change(PATH := "\U0010f800/é", "d")], path="x") | {"path": PATH}]
    odd = ['{"changeKind":"create","path":"a","path":"b","diffSummary":{"added":-0,"removed":0},"args":{"changes":[{"path":"b","kind":{"type":"add"},"diff":"a\\u000a"}]}}']

    def source(path):
        with Store(path) as s:
            s.thread()
            for i, shape in enumerate(shapes + odd):
                s.item(f"f{i}", "file_change", shape)
                s.origin(f"f{i}")
            for name in ("owner", "version", "kind", "gap", "none", "zero-gap"):
                s.item(name, "tool_call" if name == "kind" else "file_change", base)
                if name != "none":
                    s.origin(name, "example.owner" if name == "owner" else "codex.file-change/v1", version=2 if name == "version" else 1)
            s.tail("gap", "text", [], 10)
            s.tail("zero-gap", "text", [], 0)
            stub = s.blob(seed.png(64, 48))
            s.item("image", "file_change", dict(base, images=[stub]))
            s.origin("image")
            s.ref("image", ["images", 0], stub["hash"])
    names = [f"f{i}" for i in range(len(shapes) + len(odd))] + ["owner", "version", "kind", "gap", "none", "zero-gap", "image"]
    return source, everything("t1", names)


TOOLS = [
    {}, {"name": " \ufeff"}, {"name": "Bash"}, {"name": "Bash", "isSubAgent": True}, {"name": "Bash", "isSubAgent": True, "isCrossagent": True}, {"name": "Workflow"},
    {"name": "Bash", "serverId": "x", "isSubAgent": True}, {"name": "Bash", "serverId": "", "isSubAgent": True}, {"name": "mcp__a__b", "isSubAgent": True}, {"name": "mcp____b", "isSubAgent": True},
    {"name": "mcp_____b", "isSubAgent": True}, {"name": "mcp__a__", "isSubAgent": True}, {"name": "x-mcp-server-y", "isSubAgent": True}, {"name": "-mcp-server-y", "isSubAgent": True},
    {"name": "é-mcp-server-", "isSubAgent": True}, {"name": "T", "args": {"subagent_type": "x"}}, {"name": "T", "args": {"agent_type": ""}}, {"name": "T", "args": {"agentType": "x"}}, {"name": 5}]
READ_IMAGE = "iVBORw0KGgoAAAA"
ATTACHED = "/home/me/.poracode/attachments/1.png"
CARDS = [
    {"images": [READ_IMAGE]}, {"images": ["text"]}, {"images": READ_IMAGE}, {"result": READ_IMAGE}, {"result": {"image": READ_IMAGE}}, {"result": {"other": READ_IMAGE}}, {"result": {"data": [READ_IMAGE]}},
    {"result": {"output": [{"src": READ_IMAGE}]}}, {"result": {"output": [[READ_IMAGE]]}}, {"result": {"text": READ_IMAGE}, "status": "error"}, {"result": [READ_IMAGE]}]
VIEWS = [
    {"name": "Read", "path": ATTACHED}, {"name": "Read", "path": "/home/me/a.png"}, {"name": "read_file", "args": {"file_path": ATTACHED}}, {"name": "Read"}, {"name": "x", "kind": "READ", "path": ATTACHED},
    {"name": "x", "path": ATTACHED}, {"name": "View: it", "path": ATTACHED}, {"name": "viewing\u00a0it", "path": ATTACHED}, {"name": "viewer", "path": ATTACHED}, {"name": "x", "title": "Reading it", "path": ATTACHED},
    {"name": "read screenshot", "kind": "read", "path": ATTACHED}, {"name": "mcp__poracode__read_project_file", "path": ATTACHED}, {"name": "Read", "args": {"paths": [ATTACHED, 5]}},
    {"name": "Read", "args": {"files": [ATTACHED, "/tmp/x"]}}, {"name": "Read", "args": {"uri": "https://a/.poracode/attachments/x"}}, {"name": "Read", "args": {"uri": "file:///a/.poracode/attachments/x%20y"}},
    {"name": "Read", "args": {"path": "https://a/.poracode/attachments/x"}}, {"name": "Read", "args": {"source": "poracode-local://local/a/.poracode-dev/attachments/x"}}, {"name": "Read", "args": {"target": "name"}},
    {"name": "Read", "locations": [{"path": ATTACHED}, {"path": " "}]}, {"name": "Read", "locations": [{"path": ".poracode/attachments/x"}, {"path": "/tmp/x"}]},
    {"name": "Read", "locations": [{"path": "/tmp/x"}, {"path": ".poracode/attachments/x"}]}, {"name": "Read", "locations": [{"path": "x"}, {"path": ATTACHED}]}, {"name": "Read", "title": ATTACHED},
    {"name": "Read", "locations": [{"path": ATTACHED}, {"path": "x"}]}, {"name": "Read", "locations": [{"path": ATTACHED}, {"path": "/tmp/x"}, {"path": "x"}]},
    {"name": "Read", "result": f"Read image file `{ATTACHED}` ok"}, {"name": "Read", "result": f"Read image file `{ATTACHED}"}, {"name": "Read", "path": "C:\\Users\\me\\.PORACODE.x_1\\attachments\\a"},
    {"name": "Read", "path": "/a/.poracode-/attachments/x"}, {"name": "Read", "path": "/a/.poracode./attachments/x"}, {"name": "Read", "path": "/a/.poracodex/attachments/x"}, {"name": "Read", "path": "/a/.poracode-é/attachments/x"},
    {"name": "Read", "path": "/a/.poracode/attachments"}, {"name": "Read", "path": "/a/.poracode//attachments//x"}, {"name": "Read", "path": "~/.poracode/attachments/x"}, {"name": "Read", "path": "file:///a/%2Eporacode/attachments/%zz%ff"},
    {"name": "read", "title": "generate"}, {"name": "Re-ad", "path": ATTACHED}, {"name": "readé", "path": ATTACHED}]


def tools():
    """How the timeline shows a tool call. `keptMeta` has the answer for each."""
    shown = TOOLS + [dict({"name": "Bash"}, **c) for c in CARDS] + [dict({"images": [READ_IMAGE]}, **v) for v in VIEWS]
    kinds = ["tool_call", "mcp_tool_call", "image_view", "dynamic_tool_call", "command_execution", "file_change", "web_search", "reasoning", "assistant_message", "plan", "error", "goal", "pending_request", "x"]

    def source(path):
        with Store(path) as s:
            for i in range(5):
                s.thread(f"t{i}")
            for i, payload in enumerate(shown):
                s.item(f"v{i}", "tool_call", payload, thread="t0")
            for i, kind in enumerate(kinds):
                s.item(f"k{i}", kind, {"name": "Bash"}, thread="t1")
                s.item(f"n{i}", kind, None, thread="t1")
                s.item(f"c{i}", kind, {"name": "Bash"}, parent=f"k{i}", thread="t1")
            for i, (seeded, tail) in enumerate((({}, []), ({"reasoning_text": " \n\ufeff"}, []), ({"reasoning_text": "x"}, []), ({}, [" ", "x"]), ({}, [" "]), ({"other": "x"}, []), ("bad", []), ("[]", ["x"]), ("null", [" "]))):
                # A page with a damaged seed is refused, so that has its own thread.
                name = "t4" if isinstance(seeded, str) else "t2"
                for state in ("completed", "started"):
                    s.item(f"r{i}{state[0]}", "reasoning", None, seeded, state, thread=name)
                    s.tail(f"r{i}{state[0]}", "reasoning_text", tail, None, name)
            for i, (text, tail) in enumerate((("x", []), (" ", []), (" ", ["y"]))):
                s.item(f"h{i}", "reasoning", None, "{}", thread="t2")
                s.head(f"h{i}", "reasoning_text", text, 0, "t2")
                s.tail(f"h{i}", "reasoning_text", tail, None, "t2")
            s.item("other-head", "reasoning", None, "{}", thread="t2")
            s.head("other-head", "x", "y", 0, "t2")
            stub = s.blob(seed.png(64, 48))
            places = [["images", 0], ["images", 0, "x"], ["result", "image"], ["result", "other"], ["result", "data", 0], ["result", "data", 0, "src"], ["result", "data", 0, "other"],
                      ["result", "data", "0"], ["result", "data", 0, "src", "text"], ["other", 0], ["result"], ["result", "other", 0]]
            for i, place in enumerate(places):
                payload = stub
                for step in reversed(place):
                    payload = [payload] if isinstance(step, int) else {step: payload}
                s.item(f"s{i}", "tool_call", dict({"name": "Read", "path": ATTACHED}, **payload), thread="t3")
                s.ref(f"s{i}", place, stub["hash"], "t3")
    out = []
    for i, count in enumerate((len(shown), 60, 30, 20, 9)):
        out += [snapshot(f"t{i}"), snapshot(f"t{i}", targetTimelineEntryCount=5)]
        out += [("read_thread_runtime_page", {"threadId": f"t{i}", "limit": 1, "beforePosition": n, "targetTimelineEntryCount": 1}) for n in range(1, count + 2)]
    return source, out + everything("t2") + everything("t3") + everything("t4")


ROUTES = ["Task — Codex · gpt-5 · gpt-5 · high", "Codex · gpt-5 · gpt-5 · high · Fast", "Codex · gpt-5 · gpt-5 · Fast", "a — b — Codex · m · m · low", "Codex · m · n · low", "Codex ·  ·  · low",
          "Codex · m · m · ", "Codex · m · m", "Codex · m · m · a · b · c", "Codex · m · m · low · Slow", "é — · · · ·", "Codex · m · m · low · Fast — x"]


def routes():
    def source(path):
        with Store(path) as s:
            s.thread()
            for i, name in enumerate(ROUTES):
                s.item(f"sub:{i}", "tool_call", {"name": name, "isCrossagent": True, "z": 1})
            s.item("other", "tool_call", {"name": ROUTES[0], "isCrossagent": True})
            s.item("sub:x", "command_execution", {"name": ROUTES[0], "isCrossagent": True})
            s.item("sub:y", "tool_call", {"name": ROUTES[0], "isCrossagent": 1})
            s.item("sub:z", "tool_call", {"isCrossagent": True})
            s.item("sub:none", "tool_call")
    return source, everything("t1", ["sub:0"])


def groups():
    """Pages that end inside a long group, and pages of many rows."""
    def source(path):
        with Store(path) as s:
            for name, run in (("t1", 450), ("t2", 198), ("t3", 199), ("t4", 200)):
                s.thread(name)
                s.item("first", "user_message", message("hi"), thread=name)
                for i in range(run):
                    s.item(f"g{i}", ["tool_call", "plan", "command_execution"][i % 3], {"name": "Bash", "command": "ls"}, thread=name)
                s.item("last", "user_message", message("bye"), thread=name)
            # What makes a tool call a parent can lie outside of the page.
            s.thread("t6")
            for i in range(3):
                s.item(f"tool{i}", "tool_call", {"name": "tool"}, thread="t6")
            s.item("child", parent="tool1", thread="t6")
            for i in range(900):
                s.item(f"x{i}", parent=f"unrelated-{i}", thread="t6")
            s.thread("t5")
            for i in range(5600):
                s.item(f"h{i}", "plan", thread="t5")
    out = []
    for name in ("t1", "t2", "t3", "t4"):
        for limit in (1, 2, 5, 197, 200, 201, 500):
            for more in ({}, {"targetTimelineEntryCount": 1}, {"targetTimelineEntryCount": 2}, {"targetTimelineEntryCount": 3}):
                out.append(("read_thread_runtime_page", {"threadId": name, "limit": limit, **more}))
            out.append(bounded(name, limit=limit, targetTimelineEntryCount=2))
            out.append(bounded(name, limit=limit))
    out += [bounded("t6", limit=1, beforePosition=n) for n in range(5)] + [snapshot("t6")]
    return source, out + [("read_thread_runtime_page", {"threadId": "t5", "limit": n, "targetTimelineEntryCount": 1}) for n in (999, 1000, 2500)]


def shared_positions():
    """Two items at one position, with and without older ones, at the end of a page."""
    def source(path):
        with Store(path) as s:
            for name, places in (("t1", (1, 1)), ("t2", (0, 1, 1)), ("t3", (1, 1, 2)), ("t4", (0, 0))):
                s.thread(name)
                for i, at in enumerate(places):
                    s.item("abc"[i - len(places)], payload=message(f"text {i}"), at=at, thread=name)
    pages = [{"limit": limit, **({} if count is None else {"targetTimelineEntryCount": count})} for limit in (1, 2, 3) for count in (None, *range(6))]
    return source, [x for t in ("t1", "t2", "t3", "t4") for page in pages for x in (("read_thread_runtime_page", {"threadId": t, **page}), bounded(t, **page))]


def budgets():
    """Pages that are trimmed to the caps, whole or in the middle of a group."""
    big = "é\"😀" * 3000

    def source(path):
        with Store(path) as s:
            for name in ("t1", "t2", "t3", "t4", "t5", "t6", "t7"):
                s.thread(name, status="working" if name == "t3" else "inactive")
            for i in range(30):
                s.item(f"a{i}", ["user_message", "tool_call", "tool_call", "assistant_message", "command_execution"][i % 5],
                       {"name": "Bash", "content": [{"kind": "text", "text": big[: 700 * (i % 7)]}], "command": "ls"}, {"output": big[: 90 * i]})
            # One group that is larger than the page, before and behind a message.
            for i in range(12):
                s.item(f"b{i}", "tool_call", {"name": "Bash", "x": "y" * 300_000}, thread="t2")
            s.item("m", "user_message", message("now"), thread="t2")
            for i in range(9):
                s.item(f"c{i}", "tool_call", {"name": "Bash", "x": "y" * 1_100_000}, thread="t2")
            for i in range(12):
                s.item(f"f{i}", "file_change", {"path": f"/a/{i}", "diffSummary": {"added": 1, "removed": 0.5 if i % 2 else "x"}, "result": "z" * (400 * i), "name": "n" * (6000 * (i % 4)),
                                                "status": {"a": ["é" * 1500] * (i % 3)}, "small": 1, "edge": "v" * 2046, "over": "v" * 2047}, {"output": "o" * (900 * (i % 4)), "b": "é"}, "completed" if i % 3 else "started", thread="t3")
                if i == 6:
                    s.item("ask", "user_message", message("q"), thread="t3")
            for i in range(9):
                s.item(f"o{i}", "command_execution", {"command": "ls", "x": 1}, [{}, "null", {"output": "x"}, None, "bad", {}, {}, {}, ""][i], "completed" if i != 2 else "started", thread="t4")
            s.head("o5", "output", "x", 0, "t4")
            s.head("o6", "output", "", 0, "t4")
            s.tail("o7", "output", ["x"], None, "t4")
            # Escapes make the exact size much larger than the stored one.
            s.item("e0", payload=message("\x01" * 400), streams={"assistant_text": "x"}, thread="t5")
            s.tail("e0", "assistant_text", ["\x02" * 60_000], None, "t5")
            s.item("e1", payload=message("x"), thread="t5")
            for i in range(20):
                s.item(f"g{i}", "file_change", {"path": "p", "diffSummary": {"added": 1, "removed": 1}, "result": "r" * 200_000, "keep": [[], {}, None, True, 1.5]}, thread="t6")
            for i in range(20):
                s.item(f"g{i}", "file_change", {"path": "p", "result": "r" * 200_000}, thread="t7")
    out = []
    for name in ("t1", "t2", "t3", "t4", "t5", "t6", "t7"):
        for wire, decode in ((100, 100), (400, 900), (2500, 10**7), (10**7, 6000), (30_000, 60_000), (250_000, 500_000), (3_000_000, 6_000_000), (32 << 20, 64 << 20), (0, 0)):
            if name in ("t2", "t6", "t7") and wire in (400, 2500, 30_000):
                continue  # Their items are large, and small caps refuse them all alike.
            caps = {"maxWireBytes": wire, "maxDecodeBytes": decode, "softPackWireBytes": wire}
            for top in ({}, {"compactDetails": True, "deferFileChangeBodies": True, "runtimeNotice": {"a": 1e-7}}, {"compactDetails": True}, {"deferFileChangeBodies": True}):
                out += [bounded(name, caps, 500, top), bounded(name, caps, 500, top, beforePosition=9)]
                out.append(snapshot(name, caps, deferUnsettledFileChanges="compactDetails" in top, **{k: v for k, v in top.items() if k != "runtimeNotice"}))
            out += [bounded(name, caps, 500, {"compactDetails": True, "deferFileChangeBodies": True, "threadTurnActive": active}, beforePosition=before)
                    for active in (True, False) for before in (None, 7, 8)]
            out += [bounded(name, caps, 3, conversationOnly=True), ("read_history_detail", {"threadId": name, "itemId": {"t5": "e0", "t1": "a6", "t3": "f4"}.get(name, "g1"), "caps": caps})]
    return source, out


def too_large():
    """Items that no page can hold. Some only may be too large, and are read."""
    def source(path):
        with Store(path) as s:
            for i in range(8):
                s.thread(f"t{i}")
            # The index says that the text takes 80 MB in UTF-16.
            s.item("units", payload=message("x" * 5_600_000), thread="t7")
            s.head("units", "assistant_text", "x", 0, "t7", head_json_units=40_000_000)
            s.item("may", payload=message("x" * 6_000_000), thread="t0")
            s.item("tail", thread="t1")
            s.tail("tail", "assistant_text", ["\x01" * 1_000_000] * 6, 0, "t1")
            s.item("elided", thread="t2")
            s.tail("elided", "assistant_text", ["\x01" * 1_000_000] * 6, 5, "t2")
            s.item("seed", streams={"assistant_text": "\x01" * 5_700_000}, thread="t3")
            s.item("heads", payload=message("x" * 5_600_000), thread="t4")
            s.head("heads", "assistant_text", "\x01" * 200_000, 0, "t4", head_wire_bytes=1_200_000, head_json_units=1_200_000)
            s.item("decode", streams={"assistant_text": "x" * 34_000_000}, thread="t5")
            for i in range(9):
                s.item(f"big{i}", "file_change", {"path": "p", "diffSummary": {"added": 1, "removed": 1}, "result": "r" * 1_500_000}, thread="t6")
    caps = {"maxWireBytes": 32 << 20, "maxDecodeBytes": 64 << 20, "softPackWireBytes": 1}
    out = []
    for i, item in enumerate(["may", "tail", "elided", "seed", "heads", "decode", "big1", "units"]):
        out += [bounded(f"t{i}", caps), snapshot(f"t{i}", caps), ("read_history_detail", {"threadId": f"t{i}", "itemId": item, "caps": caps}),
                bounded(f"t{i}", caps, top={"compactDetails": True, "deferFileChangeBodies": True})]
    return source, out


def turns():
    def source(path):
        with Store(path) as s:
            for name in ("t1", "t2", "t3", "t4", "t5", "none"):
                s.thread(name)
            s.turn(1, "😀" * 8_400_000, thread="t5")
            for i in range(25):
                s.turn(i * 3, f"s{i}", "é\"\n😀" * (i % 4), [None, "", "a", "ü"][i % 4])
            for i in range(5):
                s.turn(i, "x" * 30_000, "y", thread="t2")
            s.turn(7, "\x01" * 6_000_000, "y", thread="t3")
            s.turn(8, "x" * 6_000_000, "y", thread="t4")
            s.turn(2**53 - 1, thread="t4", start="z" * 5)
    out = []
    for name in ("t1", "t2", "t3", "t4", "t5", "none", "gone"):
        for limit in (1, 2, 7, 25, 26, 500) if name in ("t1", "t2") else (1, 2):
            for wire, decode in ((0, 0), (90, 180), (200, 10**6), (600, 1000), (10**6, 900), (100_000, 10**6), (10**6, 10**7), (32 << 20, 64 << 20)):
                caps = {"maxWireBytes": wire, "maxDecodeBytes": decode, "softPackWireBytes": 0}
                for cursor in ({}, {"cursorIdx": 0}, {"cursorIdx": 10}, {"cursorIdx": 2**53 - 1}):
                    out.append(("read_completed_turn_page", {"input": {"threadId": name, "limit": limit, "caps": caps, **cursor}}))
                out += [snapshot(name, caps, limit), ("read_history_resume", {"threadId": name, "caps": caps, "limit": limit})]
    return source, out + [bounded("none"), bounded("none", dict(CAPS, maxWireBytes=30)), bounded("none", dict(CAPS, maxWireBytes=30), top={"runtimeNotice": {"a": 1}})]


def exact_caps():
    """A reply that just fits, and the next smaller cap, in bytes and in units."""
    def source(path):
        with Store(path) as s:
            s.thread()
            s.item("u1", "user_message", {}, {"text": "é🙂"})
            s.turn(1, "é🙂", "e", "u1")
    out = []
    for n in range(40, 340):
        for caps in (dict(CAPS, maxWireBytes=n), dict(CAPS, maxDecodeBytes=2 * n - n % 2)):
            out += [("read_history_detail", dict(T, itemId="u1", caps=caps)), bounded(caps=caps), ("read_completed_turn_page", {"input": dict(T, caps=caps, limit=1)})]
    return source, out


def old_snapshots():
    """The whole history in one reply, up to 64 MiB of stored bytes."""
    def source(path):
        with Store(path) as s:
            for i in range(9):
                s.thread(f"t{i}")
                s.item("a", payload=message("one"), thread=f"t{i}")
                s.item("goal", "goal", {"objective": "x"}, thread=f"t{i}")
                s.turn(1, thread=f"t{i}", anchor=[None, "é"][i % 2])
                s.row("thread_context_usage", thread_id=f"t{i}", usage='{"a":1}')
            s.output("é😀 plain", "t0")
            s.output("x😀" * 90_000, "t1", True)
            s.output("a\ud83d", "t2", True)
            large = lambda table, *row: s.db.execute(f"INSERT INTO {table} VALUES ({','.join('?' * (len(row) - 1))},zeroblob(?))", row)
            s.output("", "t3", True)
            large("thread_terminal_scrollback_chunks", "t3", 1, 5, 67_108_900)
            # A refusal tells the reservation, so this thread has some of everything.
            stub = s.blob(seed.png(64, 48), header="data:image/png;base64,")
            for i in range(60):
                name = f"m{i}"
                s.item(name, "file_change", {"path": "é" * i}, {} if i % 2 else {"a": "😀"}, thread="t3", parent=None if i % 3 else "é")
                s.head(name, "é", "text" * i, 0, "t3")
                s.tail(name, "é", ["tail😀"] * (i % 4), [None, 0, 5][i % 3], "t3")
                s.ref(name, ["images", i], stub["hash"], "t3")
                s.origin(name, "codex.file-change/v1" if i % 4 else "other", "t3")
            s.item("typed", 5, 7.5, b"xyz", thread="t3")
            s.head("a", "text", "", 0, "t4")
            large("thread_runtime_item_stream_head_blocks", s.head_id, 1, 5, 67_108_900)
            s.db.execute("INSERT INTO runtime_inline_image_blobs VALUES (?,'raw_base64','h','image/png',zeroblob(67108900),9,NULL,NULL)", ("e" * 64,))
            s.ref("goal", ["x"], "e" * 64, "t5")
            s.tail("a", "text", ["é" * 100], 5, "t6")
            s.item("n", "file_change", {}, thread="t6")
            s.origin("n", thread="t6")
            s.output("", "t7")
            s.db.execute("UPDATE thread_terminal_scrollback SET transcript=5 WHERE thread_id='t7'")
            for i in range(700):
                s.item(f"r{i}", "assistant_message", {"content": "x" * 100}, thread="t8", at=1000 + i)
            # Exactly at the limit, and one byte above it.
            for name, extra in (("e0", 0), ("e1", 1)):
                s.thread(name)
                s.output("", name, True)
                large("thread_terminal_scrollback_chunks", name, 1, 5, 67_108_864 + extra)
    out = []
    for name in [f"t{i}" for i in range(9)] + ["e0", "e1"]:
        for options in ({"omitScrollback": True}, {"runtimePage": True}, {"runtimePage": True, "targetTimelineEntryCount": 1}, {"runtimePage": True, "targetTimelineEntryCount": -1, "omitScrollback": True},
                        {"runtimePage": True, "targetTimelineEntryCount": 0}):
            out.append(("read_committed_runtime_snapshot", {"threadId": name, "options": dict(options, terminalScrollback=name not in ("t3", "e0"))}))
        if name not in ("t3", "e0", "e1"):
            out.append(snapshot(name, includeTerminalScrollback=True))
    return source, out


WORDS = ["hello", "world", "Straße", "naïve", "résumé", "ﬁne", "x_y", "日本語", "ａｂｃ", "foo-bar", "Ⅷ", "½", "ok", "a\u0301b", "क्षि", "😀"]


def search():
    def source(path):
        with Store(path) as s:
            r = random.Random(5)
            s.row("projects", id="p2", name="Second " + "é" * 300, location_kind="posix", location_path="/2", created_at="2026-01-01T00:00:00.000Z")
            for i in range(6):
                s.thread(f"t{i}", project_id=f"p{1 + i % 2}", archived=int(i == 3), title="😀" * 200 if i == 1 else f"T{i}", parent_thread_id="t0" if i == 4 else None,
                         active_turn_started_at="x" if i == 5 else None)
                for k in range(24):
                    s.item(f"i{k}", r.choice(["user_message", "assistant_message", "assistant_message", "plan", "tool_call", "model_switch"]), None,
                           state=r.choice(["completed"] * 5 + ["started"]), parent=r.choice([None] * 6 + ["x"]), thread=f"t{i}")
            s.db.execute("DELETE FROM conversation_search_pending WHERE revision > 1")
            # Without the current generation a writer empties the index when it starts.
            s.db.execute("UPDATE conversation_search_meta SET generation = '4.visual2'")
            for i in range(130):
                s.row("conversation_search_documents", id=i + 1, thread_id=f"t{i % 6}", item_id=f"i{i // 6}",
                      text=" ".join(r.choice(WORDS) for _ in range(r.choice([3, 8, 60]))) + " 😀" * r.choice([0, 0, 300]))
            s.thread("other", project_id="gone")
    queries = WORDS + ["", "   ", "hello world", "HEL", "wor hel", "\"hello\" OR world", "hello*", "col:hello", "_", "ＨＥＬＬＯ", "strasse", "Straß", "nai\u0308ve", "½ Ⅷ", "\0", "a\0b", "ﬁ", "NOT", "्", "\U00033480x"]
    out = [("read_conversation_search", {"query": {"query": q, "limit": n}}) for q in queries for n in (1, 7, 50)]
    for project in ("p1", "p2", "", "none"):
        out += [("read_conversation_search", {"query": {"query": "hello", "projectId": project, "includeArchived": a, "limit": 5}}) for a in ("true", "false", "", None)]

    def cursor(query, identity, project=None, archived="true", raw=None, prefix="cs1."):
        import hashlib
        b64 = lambda data: base64.urlsafe_b64encode(data).decode().rstrip("=")
        parts = json.dumps(["4.visual2", query, project, archived], ensure_ascii=False, separators=(",", ":"))
        q = b64(hashlib.sha256(parts.encode()).digest())
        return prefix + b64((raw or json.dumps({"q": q, "id": identity})).encode())
    for identity in (1, 2, 60, 131, 0, -1, 1.0, "5", None, 2**63):
        out.append(("read_conversation_search", {"query": {"query": "hello", "limit": 4, "cursor": cursor("hello", identity)}}))
    out += [("read_conversation_search", {"query": {"query": "hello", "cursor": c}}) for c in (
        "", "cs1.", "cs2.AAAA", cursor("world", 60), cursor("hello", 60, "p1"), cursor("hello", 60, prefix="tp1."), cursor("hello", 60, raw="[]"), cursor("hello", 60, raw="{bad"),
        cursor("hello", 60) + "=", cursor("hello", 60) + "é", cursor("hello", 60)[:-1], "cs1.!!")]
    out += [("read_conversation_search", {"query": {"query": "hello", "includeArchived": "false", "cursor": cursor("hello", 60, None, "false")}}),
            ("read_conversation_search", {"query": {"query": "é\"\n", "cursor": cursor("é\"\n", 60)}})]
    return source, out


def handoff():
    """Every kind of item as text, clipped and packed into the budget."""
    long = "é😀x\n" * 4000

    def source(path):
        with Store(path) as s:
            for name in ("t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "empty"):
                s.thread(name)
            s.item("u0", "user_message", {"content": []})
            s.item("u1", "user_message", {"content": [
                {"kind": "text", "text": "go"}, {"kind": "file", "path": "/a"}, {"kind": "file"}, {"kind": "mcp", "name": "m"}, {"kind": "thread", "threadId": "i", "title": ""}, {"kind": "thread", "threadId": "i"},
                {"kind": "thread", "threadId": "i", "title": "T"}, {"kind": "image", "path": "/p", "name": "n"}, {"kind": "image", "name": "n"}, {"kind": "image"}, {"kind": "other"}, {"text": "x"}, 5, {"kind": "text", "text": ""}]})
            for i, (payload, stream) in enumerate([(None, {"assistant_text": "one"}), (message("p"), {}), (message("p"), {"assistant_text": ""}), (message("p", displayAuthoritative=True), {"assistant_text": "s"}),
                                                   (message(" \ufeff", displayAuthoritative=True), {"assistant_text": "s"}), (message("", displayAuthoritative=True), {"assistant_text": "s"}),
                                                   ({"content": [], "displayAuthoritative": True}, {"assistant_text": "s"}), ({"content": [{"kind": "file", "path": "/f"}]}, {"assistant_text": "s"}),
                                                   (message("p"), "not-json"), (None, {"assistant_text": 123}), (None, {"assistant_text": None}), (message("q"), {"assistant_text": {"a": 1}}), ("{bad", {"assistant_text": "z"}),
                                                   (None, None), ({"content": [{"kind": "text", "text": "a"}, {"kind": "text", "text": ""}, {"kind": "text", "text": "b"}]}, {})]):
                s.item(f"a{i}", payload=payload, streams=stream, state="completed" if i != 3 else "started")
                s.item(f"b{i}", payload=payload, streams=stream)
            for i, (kind, payload) in enumerate([
                    ("plan", {"steps": [{"step": "a"}, {"step": "b", "status": "done"}, {"status": "x"}, 5, {"step": ""}]}), ("plan", {"steps": []}), ("plan", {}), ("goal", {"objective": "o", "status": "s"}),
                    ("goal", {"objective": "o"}), ("goal", {"objective": ""}), ("error", {"message": "m"}), ("error", {}), ("provider_handoff", {"fromAgentKind": "a", "toAgentKind": "b"}),
                    ("provider_handoff", {"fromAgentKind": "a", "toAgentKind": ""}), ("model_switch", {"fromModel": "a", "toModel": "b"}), ("model_switch", {"toModel": "b"}),
                    ("command_execution", {"command": "ls " + long}), ("command_execution", {}), ("file_change", {"path": "/p"}), ("file_change", {"path": "/p" + long, "changeKind": "edit"}),
                    ("file_change", {"changeKind": "edit"}), ("tool_call", {"name": "x"}), ("reasoning", None)]):
                s.item(f"k{i}", kind, payload)
            s.item("child", "user_message", message("hidden"), parent="u1")
            for i in range(40):
                kind = ["user_message", "assistant_message", "command_execution", "file_change", "plan"][i % 5]
                s.item(f"x{i}", kind, {"content": [{"kind": "text", "text": f"m{i} " + "w" * (i * 37 % 400)}], "command": f"c{i} " + "z" * (i * 53 % 300), "path": f"/f{i}", "steps": [{"step": f"s{i}"}]}, thread="t2")
            for name, text in (("t3", long), ("t4", "x" * 7000), ("t5", "é" * 6001), ("t6", "😀" * 3001)):
                s.item("u", "user_message", message(text), thread=name)
                s.item("a", payload=message(text), thread=name)
                s.item("p", "plan", {"steps": [{"step": text}]}, thread=name)
            s.item("i", payload={"model": "m"}, streams={"assistant_text": "seed-", "other": 5}, thread="t7")
            s.head("i", "assistant_text", "seed-block!", 5, "t7")
            s.head("i", "raw", "second \ud83d", 0, "t7", order=1, key="assistant_text_not")
            s.tail("i", "assistant_text", ["tail-", "end"], 42, "t7")
            s.tail("i", "z", ["zz"], 1, "t7")
            for i, (seeded, tail) in enumerate((({"assistant_text": "s"}, []), ({}, ["t"]), ({}, []), ("bad", ["t"]))):
                s.item(f"j{i}", payload=message("fallback"), streams=seeded, thread="t7")
                s.head(f"j{i}", "other", "x\ud83d", 0, "t7")
                s.tail(f"j{i}", "assistant_text", tail, None, "t7")
            s.item("no-heads", payload=message("fallback"), streams={"assistant_text": "plain"}, thread="t7")
            s.tail("no-heads", "assistant_text", ["ignored"], 0, "t7")
            # A damaged index stops a page but not this text.
            s.item("broken", payload=message("x"), thread="t7")
            s.head("broken", "assistant_text", "abc", 0, "t7", head_last_unit=1, key="assistant_text")
            # Only a reply, so that all of the budget is for its clipped end.
            s.item("a", payload=message("😀" * 3001), thread="t9")
    out = [("read_handoff_transcript", {"threadId": t, "maxChars": n}) for t in ("t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "empty", "gone")
           for n in (1, 28, 99, 100, 101, 110, 150, 200, 333, 500, 700, 1000, 1500, 2000, 3000, 6099, 6100, 6101, 6127, 6200, 9000, 12000, 12500, 20000, 100000)]
    return source, out + [("read_handoff_transcript", {"threadId": "t2", "maxChars": n}) for n in range(200, 9000, 97)]


def transcripts(number):
    """A random transcript with everything in it, read in every way."""
    r = random.Random(900 + number)
    texts = ["", "x", "é😀", "a\nb", "\x01\x02", PRIVATE, " \ufeff", "w" * 3000, "[... poracode elided 5 characters", '"q"\\']
    kinds = ["user_message"] * 3 + ["assistant_message"] * 4 + ["tool_call"] * 5 + ["mcp_tool_call", "image_view", "command_execution", "command_execution", "file_change", "file_change", "reasoning",
                                                                                   "reasoning", "web_search", "plan", "goal", "error", "pending_request", "model_switch", "sub"]

    def payload():
        pick = r.choice
        return pick([None, "{bad", "[]", message(pick(texts)), message(pick(texts)), {
            "name": pick(["Bash", "", "Read", "mcp__a__b", ROUTES[0]]), "isCrossagent": pick([True, False]), "content": [{"kind": pick(["text", "file", "image"]), "text": pick(texts), "path": pick(texts)}],
            "images": pick([[], [picture()], [READ_IMAGE]]), "command": pick(texts), "path": pick(["a", ATTACHED]), "changeKind": "create", "status": pick(["running", "error", "ok"]), "cost": pick([1.0, 1e-7, 2**64 - 1]),
            "diffSummary": {"added": pick([0, 1, "x"]), "removed": 0}, "result": {"changes": [{"path": "a", "kind": {"type": "add"}, "diff": pick(texts)}]}, "objective": pick(texts), "steps": [{"step": pick(texts)}]}])

    def source(path):
        with Store(path) as s:
            s.thread(status=r.choice(["working", "inactive"]))
            count = r.choice([5, 25, 60])
            for i in range(count):
                body, kind = payload(), r.choice(kinds)
                name = ("sub:" if kind == "sub" else "i") + str(i)
                kind = "tool_call" if kind == "sub" else kind
                refs = []
                if isinstance(body, dict) and r.random() < .3:
                    stub = s.blob(seed.png(r.randrange(1, 90), 20), mime="image/png")
                    body["images"], refs = [stub, r.choice([stub, "x"])], [stub["hash"]]
                indexed = r.random() < .3
                text = r.choice(texts)
                s.item(name, kind, body, {} if indexed else r.choice(["{}", {"assistant_text": text}, {"reasoning_text": text, "output": 5}, "null" if r.random() < .1 else "{}"]),
                       r.choice(["completed", "completed", "completed", "started"]), r.choice([None] * 7 + [f"i{r.randrange(count)}"]), r.choice([None, None, i * 2 + 1]))
                if indexed:
                    s.head(name, r.choice(["assistant_text", "reasoning_text"]), text, 0)
                if r.random() < .3:
                    s.tail(name, r.choice(["assistant_text", "reasoning_text", "output"]), [r.choice(texts) for _ in range(r.randrange(3))], r.choice([None, 0, 0, 9]))
                if r.random() < .5:
                    s.origin(name)
                for digest in refs:
                    s.ref(name, ["images", 0], digest)
            for i in range(r.randrange(6)):
                s.turn(i, r.choice(texts), "e", r.choice([None, "i1"]))
            s.output(r.choice(texts), chunked=r.random() < .5)
    small = {"maxWireBytes": r.choice([500, 5000, 50_000]), "maxDecodeBytes": r.choice([2000, 100_000]), "softPackWireBytes": 1}
    out = everything("t1", [f"i{i}" for i in range(0, 25, 3)] + ["sub:4"])
    for _ in range(25):
        top = {k: r.choice([True, False]) for k in ("compactDetails", "deferFileChangeBodies", "threadTurnActive") if r.random() < .6}
        given = {k: v for k, v in (("beforePosition", r.randrange(60)), ("targetTimelineEntryCount", r.randrange(1, 9)), ("conversationOnly", r.choice([True, False]))) if r.random() < .5}
        caps = r.choice([CAPS, small])
        out += [bounded("t1", caps, r.randrange(1, 40), top, **given), snapshot("t1", caps, r.randrange(1, 9), deferUnsettledFileChanges=r.choice([True, False]), **{k: v for k, v in {**top, **given}.items() if k[0] in "cdt"}),
                ("read_thread_runtime_page", dict(T, limit=r.randrange(30), **{k: v for k, v in given.items() if k != "conversationOnly"})), ("read_handoff_transcript", dict(T, maxChars=r.randrange(9000)))]
    return source, out + previews_of(out)


CASES = {f.__name__: f for f in (parameters, usage, items, plain_streams, lone_halves, indexed_streams, seeds_of_heads, stubs, image_budget, huge_image_sizes, references, inline_previews, created_files, tools, routes, groups, shared_positions,
                                 budgets, too_large, turns, exact_caps, old_snapshots, search, handoff)}
CASES.update({f"transcript_{n}": (lambda n=n: transcripts(n)) for n in range(24)})

# Every test of the reference and what covers it here: a case, or a test of the
# library with this title.
RUST_TESTS = {
    "reader.rs::empty_or_excluded_thread_has_no_handoff": ["handoff"],
    "reader.rs::transcript_includes_only_visible_content_in_order": ["handoff"],
    "reader.rs::preserves_task_and_recent_conversation_ahead_of_large_tools": ["handoff"],
    "reader.rs::activity_keeps_a_contiguous_suffix_with_gaps_for_omissions": ["handoff"],
    "reader.rs::stream_head_tail_and_elision_are_included": ["handoff"],
    "reader.rs::handoff_fast_path_ignores_malformed_or_non_string_streams": ["handoff"],
    "reader.rs::handoff_clip_ascii_fast_path_matches_non_ascii_boundaries": ["handoff", "blood:clipping never cuts a character"],
    "reader.rs::rejects_invalid_handoff_parameters": ["parameters"],
    "reader.rs::read_thread_runtime_cursor_returns_max_position_or_minus_one": ["usage"],
    "reader.rs::read_completed_turns_matches_db_get_thread_completed_turns_shape": ["usage"],
    "reader.rs::read_context_usage_returns_the_stored_object_or_null": ["usage"],
    "reader.rs::read_token_usage_matches_db_get_thread_token_usage_shape": ["usage"],
    "reader.rs::read_user_message_recovers_legacy_image_attachments": ["items"],
    "reader.rs::read_thread_runtime_items_matches_transcript_shape_and_order": ["items"],
    "reader.rs::read_thread_runtime_items_assembles_heads_and_elided_tails": ["plain_streams", "indexed_streams"],
    "reader.rs::legacy_stream_shapes_preserved_and_indexed_corruption_rejected": ["plain_streams", "indexed_streams", "seeds_of_heads"],
    "reader.rs::stored_halves_of_surrogate_pairs_do_not_close_a_thread": ["lone_halves"],
    "reader.rs::request_previews_exclude_completed_and_non_request_rows": ["items"],
    "reader.rs::read_thread_runtime_items_after_returns_newer_evidence_ascending": ["items"],
    "reader.rs::read_thread_runtime_item_honors_include_streams_and_missing_rows": ["items"],
    "reader.rs::runtime_reads_apply_only_proved_complete_payloads": ["created_files", "old_snapshots"],
    "reader.rs::runtime_reads_preserve_unknown_origins_and_rehydrate_verified_images": [
        "created_files", "stubs", "image_budget", "blood:images come back only within the budget and for the right hash"],
    "reader.rs::read_latest_thread_goal_returns_newest_goal_without_tails": ["items"],
    "reader.rs::read_thread_conversation_page_pages_top_level_messages": ["items", "transcript_1"],
    "reader.rs::runtime_page_pages_groups_and_projects_crossagent_routes": ["groups", "routes"],
    "reader.rs::committed_runtime_snapshot_bundles_the_legacy_history": ["old_snapshots", "transcript_1"],
    "reader.rs::conversation_search_batch_extracts_index_text": [
        "blood:the search index gets the text of finished messages", "blood:code blocks stay in the index and visuals leave their title"],
    "reader.rs::conversation_search_pages_fts_results_and_validates_cursors": ["search"],
    "reader.rs::legacy_reservation_excludes_unselected_stream_tails": ["old_snapshots"],
    "reader.rs::completed_turn_page_paginates_with_exact_cursor": ["turns"],
    "reader.rs::bounded_snapshot_empty_thread_returns_control_plane": ["turns"],
    "reader.rs::bounded_history_classifies_parents_outside_the_selected_window": ["groups"],
    "reader.rs::bounded_history_items_empty_window_builds_page": ["turns"],
    "reader/history.rs::detail_enforces_negotiated_wire_and_decode_caps": ["exact_caps"],
    "reader/history.rs::json_size_check_matches_serialized_bytes": ["blood:a limit on JSON counts the escapes"],
    "reader/history.rs::borrowed_body_matches_page_serialization": ["blood:a page has its items oldest first and the cursor behind them"],
    "reader/inline_images.rs::a_wrong_stored_size_is_corrected_from_the_image": ["stubs"],
}
# What was changed in the library to see each case fail.
MUTATIONS = {
    "parameters": "a null position is refused; an entry target of zero is accepted; the transcript budget has another limit",
    "usage": "an empty model is written; a usage list reads as null",
    "items": "a source that is present is replaced; an updated item reads as started; 499 newer items instead of 500",
    "plain_streams": "a null head joins as the word null; the second half of a pair is no stream",
    "lone_halves": "stored JSON is parsed strictly",
    "indexed_streams": "the last unit of a head is not checked; a character of the reserved range is joined; the size of the open block is not checked",
    "seeds_of_heads": "the length of the seed is not checked; names of Object.prototype are allowed",
    "stubs": "a stored size of a JPEG is trusted; a stub with an unsafe number counts",
    "image_budget": "images do not use up the budget; an image over the budget keeps its stub",
    "references": "the hash of a preview source is not checked; an SVG gets a preview",
    "inline_previews": "one more preview is asked for; previews have no budget",
    "created_files": "a last line without a break is not counted; the read limit is one unit lower; U+0085 is trimmed",
    "tools": "a relative path counts beside an absolute one; an MCP tool can be an agent; an indexed head without content counts",
    "routes": "a route may have six parts",
    "groups": "a group is split between pages; a page may have one more row",
    "budgets": "a unit over the budget is added; a page ends inside a group; deferred members may be one byte shorter; a prompt at the page start does not settle it; "
               "the latest turn has no larger budget",
    "too_large": "an elided stream counts in the lower bound; heads count half in it",
    "turns": "the lower bound of a turn is rounded down; a page has at most eight turns when it is cut",
    "exact_caps": "the caps are exclusive; the UTF-16 length is not doubled",
    "old_snapshots": "the largest reservation is refused; too little of the output is dropped; tails of the newest items are not reserved",
    "search": "only ASCII letters make words; a cursor may have the id zero",
    "handoff": "tool calls are not paid for; a cut pair stays at the start of a tail",
    **{f"transcript_{n}": "images do not come back" for n in range(24)},
}
