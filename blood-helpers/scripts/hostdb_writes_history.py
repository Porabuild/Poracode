"""Cases for transcripts, runtime events, streams, images, token use and profile counts."""
import datetime
import json
import random

import hostdb_seed
from hostdb_fixtures import AT, BIG, Cases, LATER, PAIR, SVG, item, project, store, thread
from hostdb_writes_lab import WRONG, variants

PNG = hostdb_seed.url("image/png", hostdb_seed.png(64, 48))
CASES = case = Cases()


def fixture(more=None):
    def fill(insert, db):
        project(insert, "p1")
        thread(insert, "t1")
        thread(insert, "t2", presentation_mode="gui", config='{"model":"gpt-5.5","fast":true,"effort":"high"}', agent_kind="codex:work")
        if more:
            more(insert, db)
    return store(fill)


def batch(*events, thread="t1", **more):
    return ("apply_runtime_event_batches", {"batches": [{"threadId": thread, "events": list(events)}], **more})


def start(id, kind="assistant_message", **more):
    return {"type": "item.started", "itemId": id, "itemType": kind, **more}


def update(id, **more):
    return {"type": "item.updated", "itemId": id, **more}


def done(id, **more):
    return {"type": "item.completed", "itemId": id, **more}


def delta(id, text, stream="assistant_text", **more):
    return {"type": "content.delta", "itemId": id, "stream": stream, "delta": text, **more}


def shown(thread="t1"):
    return ("read_thread_runtime_items", {"threadId": thread})


ITEMS = [{"id": "a", "type": "user_message", "state": "completed", "payload": {"content": [1.0]}, "streams": {}}, {"id": "b", "type": "assistant_message", "state": "started", "payload": None, "streams": {"assistant_text": "hé" + PAIR, "n": 5, "x": ""}, "parentItemId": "a"}]


@case
def replaced_items():
    out = variants("replace_thread_runtime_items", {"threadId": "t1", "items": ITEMS})
    for key in ITEMS[1]:
        out += [("replace_thread_runtime_items", {"threadId": "t1", "items": [ITEMS[0], {**ITEMS[1], key: bad}]}) for bad in (*WRONG, SVG, {"p": PNG})]
        out += [("replace_thread_runtime_items", {"threadId": "t1", "items": [ITEMS[0], {k: v for k, v in ITEMS[1].items() if k != key}]}), shown()]
    out += [("replace_thread_runtime_items", {"threadId": "t1", "items": bad}) for bad in ([ITEMS[0], ITEMS[0]], [5], [None], list(reversed(ITEMS)), ITEMS[1:])] + [shown(), ("replace_thread_runtime_items", {"threadId": "none", "items": ITEMS})]
    # Names of Object.prototype keep the old form with one JSON text.
    for streams in ({"constructor": "c", "assistant_text": "a"}, {"toString": "x" * 255_999 + PAIR + "tail"}, {"assistant_text": "back"}):
        out += [("replace_thread_runtime_items", {"threadId": "t1", "items": [{**ITEMS[1], "streams": streams}]}), shown()]
    out += variants("clear_thread_runtime_items", {"threadId": "t1"}) + [shown()]
    return fixture(), out


@case
def replacement_clears_gaps():
    def more(insert, db):
        for t in ("t1", "t2"):
            insert("thread_runtime_gaps", thread_id=t, reason="r", refused_events=1, refused_bytes=2, epoch=1, created_at=5, episode_id="e")
            insert("thread_runtime_epoch_touches", thread_id=t, epoch=1, touched_at=5)
    return fixture(more), [("replace_thread_runtime_items", {"threadId": "t1", "items": ITEMS}), ("clear_thread_runtime_items", {"threadId": "t2"}), ("replace_thread_runtime_items", {"threadId": "t1", "items": []}), shown()]


@case
def turns_and_usage():
    turn = {"startedAt": AT, "endedAt": LATER, "anchorItemId": "a"}
    out = variants("append_thread_completed_turn", {"threadId": "t1", "turn": turn}) + [("append_thread_completed_turn", {"threadId": "t1", **turn, "endedAt": "z"}), ("append_thread_completed_turn", {"threadId": "none", "turn": turn})]
    out += variants("replace_thread_completed_turns", {"threadId": "t1", "turns": [turn, {**turn, "anchorItemId": 5}, {}]})
    out += [("replace_thread_completed_turns", {"threadId": "t1", "turns": bad}) for bad in ([turn, 5], [turn], [turn, turn, turn])] + [("replace_thread_completed_turns", {"threadId": "none", "turns": [5]}), ("read_completed_turns", {"threadId": "t1"})]
    out += variants("replace_thread_context_usage", {"threadId": "t1", "usage": {"usedTokens": 5, "x": 1.0}}) + [("replace_thread_context_usage", {"threadId": "none", "usage": {}}), ("read_context_usage", {"threadId": "t1"})]
    return fixture(), out


@case
def truncation():
    def more(insert, db):
        for t, status in (("t1", "inactive"), ("busy", "working"), ("late", "launching"), ("fork", "idle")):
            if t != "t1":
                thread(insert, t, status=status, interrupted_turn="restart")
            for i in range(5):
                item(insert, t, f"i{i}", i * 2)
                insert("thread_completed_turns", thread_id=t, idx=i, started_at=f"{i}", ended_at="x", anchor_item_id=f"i{i % 4}")
            for i, phase in enumerate(("none", "restored", "none")):
                insert("checkpoint_repositories", thread_id=t, checkpoint_item_id=f"i{i + 2}", repository_id="", location_kind="posix", checkout_path="/c", git_dir="/g", snapshot_ref=f"refs/{t}/{i}", captured_at=AT, restore_phase=phase, created_at=AT, updated_at=AT)
        insert("thread_fork_contexts", thread_id="fork", version=1, content='[{"id":"i0"},{"id":"i1"}]')
        db.execute("UPDATE threads SET interrupted_turn='error' WHERE id='t1'")
    out = [("truncate_thread_runtime_after", {"threadId": t, "itemId": i}) for t, i in (("busy", "i1"), ("late", "i1"), ("fork", "i1"), ("fork", "i3"), ("t1", "none"), ("none", "i1"), ("t1", "i4"), ("t1", "i1"), ("t1", "i1"))]
    return fixture(more), [*variants("truncate_thread_runtime_after", {"threadId": "t2", "itemId": "x"}), *out, ("read_checkpoint_ref_cleanup", {}), ("read_threads", {})]


@case
def trailing_reasoning():
    def more(insert, db):
        for t, kinds in (("t1", "user_message reasoning assistant_message reasoning plan reasoning error"), ("t2", "reasoning reasoning")):
            for i, kind in enumerate(kinds.split()):
                item(insert, t, f"i{i}", i, type=kind)
        item(insert, "t1", "child", 9, type="reasoning", parent_item_id="i0")
        item(insert, "t1", "tool", 10, type="tool_call", parent_item_id="i0")
    return fixture(more), [*variants("prune_trailing_interrupted_reasoning_items", {"threadId": "t1"}), ("prune_trailing_interrupted_reasoning_items", {"threadId": "t2"}), shown(), shown("t2")]


@case
def event_requests():
    out = variants("apply_runtime_event_batches", {"batches": [{"threadId": "t1", "events": [start("a")]}], "origins": [[0, 0, "codex"]], "usageTimes": [[1]]})
    out += [("apply_runtime_event_batches", {"batches": [bad]}) for bad in (*WRONG, {"threadId": "t1"}, {"events": []}, {"threadId": "t1", "events": {}})]
    out += variants("apply_thread_runtime_events", {"threadId": "t1", "events": [start("b")]})
    for event in (start("c"), update("c"), done("c"), delta("c", "x"), {"type": "request.opened", "requestId": "r"}, {"type": "request.resolved", "requestId": "r"}):
        for key in event:
            for bad in ("missing", *WRONG):
                changed = {k: v for k, v in event.items() if k != key} if bad == "missing" else {**event, key: bad}
                out += [batch(changed), ("apply_thread_runtime_events", {"threadId": "t1", "events": [start(f"n{len(out)}"), changed]})]
    out += [batch(event) for event in WRONG] + [batch(start("z"), thread="none"), shown()]
    return fixture(), out


@case
def item_life():
    """Payloads merge like Object.assign, and a completed item stays completed."""
    payloads = [None, "text", 5, [1, 2], {"a": 1.0, "b": {"c": 1}}, {"b": 2, "z": "é"}, {"0": "zero"}, [], {}]
    out = []
    for i, first in enumerate(payloads):
        for k, second in enumerate(payloads):
            id = f"m{i}_{k}"
            out.append(batch(start(id, "tool_call", payload=first), update(id, payload=second), *([done(id)] if k % 2 else [done(id, payload=first)]), update(id, payload=second)))
    out += [batch(start("dup", payload={"a": 1}), start("dup", payload={"a": 2}), start("next")), batch(update("none", payload={})), batch(done("none")), batch(start("bare")), batch(update("bare")), batch(done("bare")), batch(start("kid", parentItemId="bare"))]
    out += [batch({"type": "context.updated", "usage": u}) for u in ({"a": 1.0, "b": 2}, {"b": [1]}, [7], None, 5, "x")] + [batch({"type": "context.updated"}), ("read_context_usage", {"threadId": "t1"})]
    return fixture(), [*out, shown()]


@case
def damaged_items():
    def more(insert, db):
        for i, payload in enumerate(("{broken", "", None, '"text"', "[1]", "5")):
            item(insert, "t1", f"d{i}", i, type="tool_call", payload=payload)
        insert("thread_context_usage", thread_id="t1", usage="{broken")
        insert("thread_context_usage", thread_id="t2", usage="[1,2]")
    out = []
    for i in range(6):
        out += [batch(update(f"d{i}", payload={"n": 1})), batch(done(f"d{i}")), batch(update(f"d{i}"))]
    return fixture(more), [*out, *[batch({"type": "context.updated", "usage": {"b": 1}}, thread=t) for t in ("t1", "t2")], ("!look", "SELECT * FROM thread_context_usage"), ("!sql", "UPDATE thread_context_usage SET usage='\"text\"'"), batch({"type": "context.updated", "usage": {"b": 1}}), shown()]


@case
def extreme_numbers():
    """Counts at the end of the 64-bit range. Rust wraps them, and the host must survive that too."""
    def more(insert, db):
        item(insert, "t1", "far", BIG - 1)
        item(insert, "t1", "s", 0)
        insert("thread_runtime_item_stream_state", thread_id="t1", item_id="s", stream="assistant_text", next_seq=BIG, tail_chars=BIG, elided_chars=BIG)
    total = lambda n, **m: spent(n, counterKind="cumulative", scopeId="s", epoch=0, **m)
    return fixture(more), [batch(start("a")), batch(start("b"), start("c")), batch(delta("s", "a" * 300_000)), batch(delta("s", "b" * 10)), total(-BIG - 1, fresh=True), total(BIG, tokens=tokens(BIG, BIG)), spent(-BIG - 1, sampleId="n"), spent(BIG, sampleId="n", tokens=tokens(-BIG, 5)),
                           ("replace_thread_context_usage", {"threadId": "t1", "usage": {"n": 2**64 - 1, "m": -BIG - 1}})]


@case
def user_requests():
    def ask(id, **more):
        return {"type": "request.opened", "requestId": id, "requestType": "approval", **more}
    out = [batch(ask("a", payload={"q": 1.0})), batch(ask("b")), batch(ask("a", payload={"q": 2, "i": SVG})), batch({"type": "request.resolved", "requestId": "a"}), batch({"type": "request.resolved", "requestId": "zz"}), batch(ask("a")), shown(),
           batch({"type": "turn.completed", "state": "completed"}), shown(), batch(start("r", "reasoning"), ask("c"), {"type": "turn.completed", "state": "interrupted"}), batch(start("r2", "reasoning"), {"type": "turn.completed", "state": "cancelled"}),
           batch(start("r3", "reasoning"), {"type": "turn.completed", "state": "failed"}), batch(ask("d", requestType=5, payload=None)), shown()]
    return fixture(), out


@case
def payload_origins():
    """Who wrote a payload survives only as long as one writer owns it."""
    own = lambda *events, origins, **more: batch(*events, origins=origins, **more)
    out = [own(start("a", "tool_call", payload={"x": 1}), start("u", "user_message", payload={"x": 1}), start("n", "tool_call"), origins=[[0, 0, "codex"], [0, 1, "codex"], [0, 2, "codex"]])]
    out += [own(update("a", payload={"y": 1}), origins=[[0, 0, "codex"]]), own(update("a", payload={"y": 2}), origins=[[0, 0, "claude/x.y"]]), own(update("a", payload={"y": 3}), origins=[[0, 0, "codex"]]), own(update("a", payload="text"), origins=[[0, 0, "codex"]]),
            own(done("a"), origins=[[0, 0, "claude"]]), own(done("a", payload={"z": 1}), origins=[[0, 0, "claude"]]), own(update("a"), origins=[[0, 0, "claude"]]), own(done("a"), origins=[])]
    out += [own(start(f"b{i}", "tool_call", payload={}), origins=o) for i, o in enumerate(([[0, 0, "Bad"]], [[0, 0, ""]], [[0, 0, "a" * 129]], [[0, 0, "a" * 128]], [[1, 0, "x"]], [[0, 9, "x"]], [[-1, 0, "x"]], [[0.0, 0, "x"]], [[0, 0]], [5], "x", [[0, 0, "x"], [0, 0, "y"]], [[0, 0, "-x"]]))]
    out += [own(start("c", "tool_call", payload={"i": SVG}), done("c"), delta("c", "x"), origins=[[0, 0, "codex"], [0, 1, "codex"], [0, 2, "codex"]]), ("apply_runtime_event_batches", {"batches": [{"threadId": "t1", "events": [update("c", payload={"k": 1})]}, {"threadId": "t2", "events": [start("c", "tool_call", payload={})]}], "origins": [[1, 0, "codex"]]})]
    return fixture(), [*out, shown()]


@case
def inline_images():
    pictures = hostdb_seed.images()[:16]
    out = [batch(start(f"i{n}", "tool_call", payload={"a": [p, {"b": p}], "t": "x"})) for n, p in enumerate(pictures)]
    out += [batch(update("i0", payload={"t": "y"})), batch(update("i0", payload={"a": "gone"})), batch(update("i1", payload={"c": pictures[0]})), batch(update("i1", payload={"a": [pictures[2]]})), batch(done("i1")), batch(done("i2", payload={"a": 5})), batch(done("i3", payload={"a": {"b": pictures[3]}}))]
    out += [batch(start("same", "tool_call", payload=[pictures[0], pictures[0]])), batch(start("root", "tool_call", payload=pictures[0])), ("reclaim_database_space", None), ("replace_thread_runtime_items", {"threadId": "t1", "items": [{**ITEMS[0], "payload": {"p": pictures[0]}}, {**ITEMS[0], "id": "i3", "payload": {"p": 1}}]})]
    out += [batch({"type": "request.opened", "requestId": "q", "payload": {"p": SVG}}), batch({"type": "request.opened", "requestId": "q", "payload": {"p": PNG}}), batch({"type": "request.opened", "requestId": "q", "payload": {}}), shown()]
    return fixture(), out


@case
def streamed_text():
    r = random.Random(5)
    parts = ["a", "é", PAIR, "\n", '"', "\\", "\u2028", "x" * 5000, PAIR * 2500, "\t\x01", "", " \ufeff", "é" * 8191, "z" * 8192, "q" * 60_000]
    out = [batch(start("s"), start("w", "reasoning"), start("e"))]
    for _ in range(90):
        out.append(batch(*[delta(r.choice(["s", "s", "w"]), r.choice(parts), r.choice(["assistant_text", "assistant_text", "reasoning_text", "command_output"])) for _ in range(r.randint(1, 5))]))
    return fixture(), [*out, batch(delta("e", "")), batch(done("s")), batch(delta("s", "after")), batch(done("w")), batch(delta("none", "x")), shown()]


@case
def stream_limits():
    """The head ends after 256000 units and never inside of a pair."""
    out = [batch(*[start(f"h{i}") for i in range(6)])]
    for i, (first, second) in enumerate((("a" * 255_999, PAIR + "tail"), ("a" * 256_000, PAIR), ("a" * 255_998 + PAIR, "x"), ("a" * 300_000, "b" * 300_000), ("é" * 255_999 + PAIR * 2, "y"), ("a" * 100, "b" * 256_000 + PAIR * 130_000))):
        out += [batch(delta(f"h{i}", first)), batch(delta(f"h{i}", second)), batch(delta(f"h{i}", "z"))]
    out += [batch(delta("h0", "new", replace=True)), batch(delta("h3", "", replace=True)), batch(delta("h1", "x", "other", replace=True))]
    return fixture(), [*out, shown()]


@case
def full_tail():
    """The oldest chunks go once the tail holds more than 4000000 units."""
    out = [batch(start("s"))] + [batch(delta("s", chr(97 + i) * 900_000)) for i in range(7)] + [batch(delta("s", "Z" * 5_000_000)), batch(delta("s", "end"))]
    return fixture(), out


@case
def old_streams():
    def more(insert, db):
        for i, streams in enumerate(('{"assistant_text":"old","b":""}', '{"assistant_text":5}', "{broken", "[1]", "null", "", None, '{"constructor":"c"}', json.dumps({"assistant_text": "a" * 256_002}), '{"reasoning_text":" \\ufeff"}', '{"reasoning_text":null}', '{"reasoning_text":5}', '"x"')):
            item(insert, "t1", f"o{i}", i, type="reasoning", streams=streams, state="started")
            item(insert, "t2", f"o{i}", i, type="reasoning", streams=streams, state="started")
        insert("thread_runtime_item_stream_chunks", thread_id="t1", item_id="o9", stream="reasoning_text", seq=0, chars=1, text="x")
    out = []
    for i in range(13):
        out += [batch(delta(f"o{i}", "")), batch(delta(f"o{i}", "new")), batch(delta(f"o{i}", "more"), delta(f"o{i}", "y", "b")), batch(delta(f"o{i}", "all", replace=True)), batch(done(f"o{i}")), batch(done(f"o{i}"), thread="t2")]
    return fixture(more), [*out, shown(), shown("t2")]


@case
def odd_stream_names():
    """A name of Object.prototype turns the indexed form back into JSON."""
    out = [batch(start("s"), start("t"), start("v")), batch(delta("s", "one"), delta("s", "two", "second")), batch(delta("s", "x", "constructor")), batch(delta("s", "y", "constructor"), delta("s", "three")), batch(delta("s", "", "toString")), batch(delta("s", "", "toString", replace=True)),
           batch(delta("t", "a", "valueOf")), batch(delta("t", "b")), batch(delta("t", "c", "valueOf", replace=True), delta("t", "d", "valueOf")), batch(delta("v", "a" * 256_000, "valueOf"), delta("v", "tail", "valueOf")), batch(delta("v", "", "valueOf"))]
    return fixture(), [*out, shown()]


@case
def damaged_streams():
    broken = ["UPDATE thread_runtime_item_stream_heads SET stream_key='x' WHERE item_id='a'", "UPDATE thread_runtime_item_stream_heads SET seed_chars=3 WHERE item_id='b'", "DELETE FROM thread_runtime_item_stream_head_blocks WHERE head_id=(SELECT head_id FROM thread_runtime_item_stream_heads WHERE item_id='c')",
              "UPDATE thread_runtime_item_stream_head_blocks SET chars=1,data=x'4100' WHERE head_id=(SELECT head_id FROM thread_runtime_item_stream_heads WHERE item_id='d')"]
    out = [batch(*[start(i) for i in "abcde"], *[delta(i, "text") for i in "abcde"])] + [("!sql", sql) for sql in [*broken, broken[-1].replace("'d'", "'e'")]]
    return fixture(), [*out, *[batch(delta(i, "x", s)) for s in ("constructor", "assistant_text") for i in "abcd"], batch(delta("e", "x")), shown()]


@case
def empty_reasoning():
    out = []
    for i, text in enumerate((None, "", " \n\u2028\ufeff", "\u0085", "x", " " * 256_000 + "y", " " * 256_000 + "  ")):
        out += [batch(start(f"r{i}", "reasoning"), *([] if text is None else [delta(f"r{i}", text, "reasoning_text")])), batch(done(f"r{i}"))]
    return fixture(), [*out, batch(start("a"), done("a")), shown()]


@case
def rolled_back_batches():
    def more(insert, db):
        db.execute("CREATE TRIGGER no BEFORE INSERT ON thread_runtime_items WHEN NEW.item_id='bad' BEGIN SELECT RAISE(ABORT,'refused item'); END")
    two = ("apply_runtime_event_batches", {"batches": [{"threadId": "t1", "events": [start("ok", payload={"i": SVG}), delta("ok", "text")]}, {"threadId": "t2", "events": [start("bad")]}]})
    return fixture(more), [two, ("apply_thread_runtime_events", {"threadId": "t1", "events": [start("ok"), start("bad")]}), batch(start("ok"), {"type": "content.delta", "itemId": "ok"}), batch(start("ok"), {"type": "usage.spent", "usage": {"counter": "x"}}), shown(), batch(start("ok")), shown()]


# --- Token use.

def spent(counter, thread="t1", **usage):
    return batch({"type": "usage.spent", "usage": {"counter": counter, "occurredAt": 1_795_000_000_000, **usage}}, thread=thread)


def tokens(a, b=0, c=0, d=0, **more):
    return {"input": a, "output": b, "cacheRead": c, "cacheWrite": d, **more}


USAGE_READS = [("read_token_usage", {"threadId": "t1"}), ("read_token_usage", {"threadId": "t2"})]


@case
def usage_totals():
    total = lambda n, scope="s", **m: spent(n, counterKind="cumulative", scopeId=scope, epoch=0, **m)
    money = lambda n, c="USD": {"amount": n, "currency": c}
    out = [total(100, fresh=True, tokens=tokens(100), cost=money(1.5)), total(100), total(150, tokens=tokens(120, 30), cost=money(2)), total(140), total(200, tokens=tokens(100, 100)), total(260, tokens=tokens(160, 100), cost=money(1)), total(300, cost=money(2.25, "EUR")),
           total(400, tokens=tokens(300, 100, cacheWrite1h=0)), total(500, tokens=tokens(400, 100, cacheWrite1h=5)), total(50, "other"), total(80, "other", tokens=tokens(1)), total(-5, "neg", fresh=True), total(0, "zero", fresh=True, cost=money(1))]
    out += [total(n, "s", helper=h) for n, h in ((600, {"agentKind": "codex"}), (700, {"agentKind": "claude:x", "crewRoleId": "r"}), (800, {}))]
    out += [("!sql", f"UPDATE usage_token_ledger SET cost_details='{raw}' WHERE scope_id='other'") if i % 2 == 0 else total(100 + i, "other", tokens=tokens(50 + i)) for i, raw in
            enumerate(x for raw in ("{broken", "[1]", '{"version":2}', '{"version":1,"tokens":5}', '{"version":1,"tokens":{"input":-1,"output":0,"cacheRead":0,"cacheWrite":0}}', '{"version":1,"observed":{"amount":1,"currency":"usd"}}', '{"version":1}', "null") for x in (raw, raw))]
    return fixture(), [*out, *USAGE_READS]


@case
def usage_calls():
    call = lambda n, id="a", **m: spent(n, counterKind="per-call", sampleId=id, **m)
    out = [call(10, tokens=tokens(10)), call(10), call(5), call(30, tokens=tokens(20, 10), cost={"amount": 3, "currency": "USD"}), call(40), call(50, tokens=tokens(50)), call(0, "z"), call(0, "y", cost={"amount": 0.5, "currency": "USD"}), call(-1, "n"), call(7, "s", tokens=tokens(3, 3))]
    out += [call(9, f"c{i}", cost=c) for i, c in enumerate(({"amount": -1, "currency": "USD"}, {"amount": 1, "currency": "usd"}, {"amount": 1, "currency": "US"}, {"amount": "1", "currency": "USD"}, {"currency": "USD"}, 5, None, {"amount": 1e300, "currency": "USD"}, {"amount": 2, "currency": "EUR"}))]
    out += [call(9, f"t{i}", tokens=t) for i, t in enumerate((tokens(9.0), tokens("9"), {"input": 9}, None, tokens(9, cacheWrite1h="x"), tokens(-1, 10), tokens(BIG, 1, 0, 0)))]
    out += [("!sql", "UPDATE usage_token_samples SET counted=NULL WHERE sample_id='a'"), call(90), ("!sql", "UPDATE usage_token_samples SET counted_tokens='{bad' WHERE sample_id='s'"), call(90, "s", tokens=tokens(90)), call(BIG, "big"), call(5, helper={"agentKind": "codex", "crewRoleId": "x"}, model="gpt-5.5")]
    out += [spent(1), spent(1, sampleId=5, scopeId=5, epoch="x", fresh="y", model=5), batch({"type": "usage.spent"}), batch({"type": "usage.spent", "usage": 5}), batch({"type": "usage.spent", "usage": {"counter": 1.5}}), batch({"type": "usage.spent", "usage": {"counter": 3, "sampleId": "now"}})]
    return fixture(), [*out, *USAGE_READS]


MODELS = ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5-20250929", "Claude-Sonnet-4-6", "anthropic/claude-opus-4-6", "us.anthropic.claude-sonnet-4-6-v1:0", "gpt-5.5", "gpt-5-5", "openai/gpt-5.5-high-fast", "cursor-claude-sonnet-4-6-thinking", "gemini-3.1-pro",
          "gemini-3.1-pro-preview[1m]", '["antigravity","gemini-3.1-pro"]', '["a"," "]', '["a","b","c"]', "[x]", "opus", "auto", "<synthetic>", "", "  ", "\ufeffgpt-5.5\u0085", "muse-spark-1.0", "muse-spark-full-1.0", "openrouter/x-ai/grok-4.5", "foo/bar", "foo/bar/baz", "/x", "x/",
          "aion-2.0", "aion-labs/aion-2.0", "kimi-k2.5", "qwen/qwen3-max", "glm-5.1", "deepseek-chat", "minimax-m2.5", "mistral-large-latest", "-fast", "-v1:0", "x-v:0", "x-v1:", "grok-4.5-low-fast", "gpt-5.1-codex-max-xhigh-fast", "GPT-5.5 ", "kimi/kimi-k2-5-thinking-none", "claude-opus-4-6[1m]", "claude-opus-4-6-thinking-high", "xai/grok-4[effort=high,fast=true]", "opencode-go/deepseek-reasoner", "cursor-grok-4-high-fast",
          '["deepseek-official","deepseek-flash"]', "github-copilot/gpt-5.4-mini", "antigravity/gemini-3.6-flash-medium", "minimax/MiniMax-M3.1-Flash", "minimax-m3", "gemini-2.5-pro", "gpt-6.2-sol", "claude-fable-5-2", "grok-4-fast", "opencode-go/qwen4-max", "claude-haiku-5.5", "seed-2.0-lite",
          "google-ai-plan/gemini-4-neon", "zai-coding-plan/glm-5.4", "gpt-6-2-astra-medium", "muse-wonder-full-1.0", "claude-opus-5-6", "gpt-6.3-astra", "gemini-helium", "gpt-5.3-codex"]


@case
def usage_prices():
    """List prices over models, days, contexts and cache lifetimes."""
    from hostdb_pricing import SOURCE
    data = json.loads(SOURCE.read_text())
    r = random.Random(11)
    models = MODELS + [p["model"] for p in r.sample(data["prices"], 60)] + [p["key"] for p in r.sample(data["openRouterRates"], 60)]
    # 2026-10-01, 10-20, 11-05, 11-21, 12-20, and a year that has five digits.
    days = [1_790_812_800_000, 1_792_454_400_000, 1_793_836_800_000, 1_795_219_200_000, 1_797_724_800_000, 300_000_000_000_000, -5]
    counts = [tokens(1000, 500, 20), tokens(150_000, 1, 100_000), tokens(300_000, 7), tokens(10, 5, 0, 100), tokens(10, 5, 0, 100, cacheWrite1h=40), tokens(10, 5, 0, 10, cacheWrite1h=11), tokens(0, 0, 0, 5, cacheWrite1h=0), tokens(10**15, 3), tokens(272_001), tokens(272_000), tokens(200_001), tokens(200_000), tokens(128_000), tokens(3, cacheWrite1h=-4)]
    out = []
    for i, model in enumerate(models):
        events = []
        for k in range(4 if i >= len(MODELS) else len(counts)):
            t = counts[(i + k * 5) % len(counts)] if i >= len(MODELS) else counts[k]
            n = t["input"] + t["output"] + t["cacheRead"] + t["cacheWrite"]
            events.append({"type": "usage.spent", "usage": {"counter": n, "sampleId": f"{i}-{k}", "model": model, "occurredAt": days[(i + k) % 6] if k else days[4], "tokens": t}})
        out.append(batch(*events))
    out += [batch({"type": "usage.spent", "usage": {"counter": 5, "sampleId": "first", "model": "gpt-5.5", "occurredAt": days[-1], "tokens": tokens(5)}})]
    return fixture(), [*out, USAGE_READS[0]]


# --- Counts for the profile page.

def tool(id, name=None, kind="tool_call", **payload):
    return [start(id, kind, payload={**({"name": name} if name else {}), **payload}), done(id)]


@case
def profile_counts():
    calls = [("Bash", {}), ("Skill", {"args": {"skill": " tidy "}}), ("skill", {}), ("Read", {"args": {"file_path": "/a/skills/x/SKILL.md"}}), ("Read", {"args": {"path": "C:\\u\\Skills\\y\\skill.MD"}}), ("Read", {"args": {"path": "/a/skills/.hid/SKILL.md"}}), ("Read", {"args": {"path": "/skills/skills/SKILL.md"}}),
             ("View 12:30: `/x/skills/z/SKILL.md`", {}), ("x", {"title": "Reading skills/r/SKILL.md"}), ("x", {"title": "Loaded skill: deep"}), ("x", {"title": "using skills"}), ("x", {"title": "Skill: named"}), ("x", {"title": "Loaded skill"}), ("Workflow", {"args": {"description": "d"}}), ("workflow", {}),
             ("Task", {"args": {"subagent_type": "explore"}}), ("Agent", {"args": {"prompt": "do"}}), ("task", {}), ("collab agent tool call", {}), ("Other", {"isSubAgent": True}), ("mcp__srv__tool", {}), ("mcp____tool", {}), ("mcp__srv", {}), ("Z", {"serverId": "s1"}), ("Z", {"args": {"server": "s2"}}), (None, {"server": " "}),
             ("Skill", {"args": {"skill": "Skill"}}), ("Agent", {"args": {"description": " Agent "}}), ("mcp__MCP__x", {})]
    out = []
    for i, (name, payload) in enumerate(calls):
        for kind in ("tool_call", "mcp_tool_call", "dynamic_tool_call"):
            out.append(batch(*tool(f"{kind}{i}", name, kind, **payload), usageTimes=[[1000 + i, 2000 + i]], thread="t2"))
    out += [batch(start("late", "tool_call", payload={"name": "Task"}), usageTimes=[[5]]), batch(update("late", payload={"args": {"subagent_type": "found"}}), usageTimes=[[6]]), batch(done("late"), usageTimes=[[7]]),
            batch(start("vague", "tool_call", payload={"name": "skill"}), usageTimes=[[5]]), batch(update("vague"), usageTimes=[[6]]), batch(done("vague"), usageTimes=[[7]]), batch(done("vague"), usageTimes=[[8]]),
            batch(start("u", "user_message"), start("g", "goal", payload={"action": "set"}), start("g2", "goal", payload={"action": "clear"}), start("as"), usageTimes=[[1, 2, 3, 4]]), batch(update("g2", payload={"action": "set"}), usageTimes=[[9]])]
    turn = lambda kind, id, **m: {"type": f"turn.{kind}", "turnId": id, **m}
    out += [batch(turn("started", "a"), usageTimes=[[100]]), batch(turn("completed", "a", state="completed"), usageTimes=[[400]]), batch(turn("completed", "a", state="completed"), usageTimes=[[900]]), batch(turn("completed", "b", state="completed"), usageTimes=[[50]], thread="t2"),
            batch(turn("started", "c"), turn("completed", "c", state="failed"), usageTimes=[[1, 9]]), batch(turn("started", "d"), usageTimes=[[900]]), batch(turn("completed", "d", state="completed"), usageTimes=[[100]]), batch(turn("started", 5), usageTimes=[[1]]), batch(turn("started", "min"), usageTimes=[[-BIG]]), batch(turn("completed", "min", state="completed"), usageTimes=[[BIG]])]
    out += [batch(start(f"x{i}", "user_message"), usageTimes=t) for i, t in enumerate((None, 5, [], [5], [["x"]], [[1.5]], [[1, 2, 3]], [[]]))]
    return fixture(), out


@case
def price_table():
    """Every listed model on a late day, with and without its long context, and on the day before its first price."""
    from hostdb_pricing import SOURCE
    data = json.loads(SOURCE.read_text())
    late, day = 1_798_200_000_000, 86_400_000
    models = [(p["model"], p["effectiveFrom"], p.get("longContext") or {}) for p in data["prices"]] + [(p["key"], data["openRouterReviewed"], p.get("longContext") or {}) for p in data["openRouterRates"]]
    events, out = [], []
    for i, (model, since, long) in enumerate(models):
        first = int(datetime.datetime.fromisoformat(since + "T12:00:00+00:00").timestamp() * 1000)
        for k, (at, t) in enumerate(((late, tokens(1001, 503, 77)), (late, tokens(long.get("thresholdTokens", 100) + 1, 7, 3)), (first, tokens(10, 5, 1, 9, cacheWrite1h=4)), (first - day, tokens(10, 5)))):
            events.append({"type": "usage.spent", "usage": {"counter": sum(t[x] for x in ("input", "output", "cacheRead", "cacheWrite")), "sampleId": f"{i}-{k}", "model": model, "occurredAt": at, "tokens": t}})
    for i in range(0, len(events), 200):
        out.append(batch(*events[i:i + 200]))
    return fixture(), [*out, USAGE_READS[0]]


@case
def failed_counts():
    """The transcript is stored even when its counts are not."""
    out = [batch(start("a", "user_message"), usageTimes=[[1]]), ("!sql", "CREATE TRIGGER no BEFORE INSERT ON usage_events BEGIN SELECT RAISE(ABORT,'stats rejected'); END"), batch(start("b", "user_message"), usageTimes=[[2]]), ("apply_thread_runtime_events", {"threadId": "t1", "events": [start("c", "user_message")], "usageTimes": [[3]]}),
           ("!sql", "DROP TRIGGER no"), batch(start("d", "user_message"), usageTimes=[[4]])]
    return fixture(), [*out, shown()]


@case
def busy_batches():
    """A held write lock gives a certified rollback, and the batch can be sent again."""
    return fixture(), [("!lock",), batch(start("a")), ("apply_thread_runtime_events", {"threadId": "t1", "events": [start("a")]}), ("!unlock",), batch(start("a")), shown()]


@case
def random_events():
    r = random.Random(23)
    text = ["", "a", "é" * 40, PAIR * 30, "x" * 9000, "\u2028\n"]
    out = []
    for n in range(320):
        events = []
        for _ in range(r.randint(1, 6)):
            id = f"i{r.randint(0, 12)}"
            payload = r.choice([{}, {"payload": {"a": r.choice([1, "x", 2.5]), r.choice("bcd"): r.choice([None, [1], SVG])}}, {"payload": [r.choice(text)]}, {"payload": r.choice(text)}])
            events.append(r.choice([lambda: start(id, r.choice(["assistant_message", "reasoning", "tool_call", "user_message", "goal"]), **payload), lambda: update(id, **payload), lambda: done(id, **payload), lambda: delta(id, r.choice(text), r.choice(["assistant_text", "reasoning_text"]), **r.choice([{}, {}, {"replace": True}])),
                                    lambda: {"type": "turn.completed", "state": r.choice(["completed", "interrupted"]), "turnId": f"n{n}"}, lambda: {"type": "context.updated", "usage": {r.choice("ab"): r.random()}}, lambda: {"type": "request.opened", "requestId": id, "requestType": "t", **payload}, lambda: {"type": "request.resolved", "requestId": id},
                                    lambda: {"type": "usage.spent", "usage": {"counter": r.randint(0, 50), "sampleId": f"s{r.randint(0, 20)}", "occurredAt": 5, "tokens": tokens(r.randint(0, 50))}}])())
        out.append(batch(*events, thread=r.choice(["t1", "t2"]), origins=[[0, k, r.choice(["codex", "claude"])] for k in range(len(events)) if r.random() < .5], usageTimes=[[n * 10 + k for k in range(len(events))]]))
    return fixture(), [*out, shown(), shown("t2"), *USAGE_READS]


# writes-1: a pair across two blocks was decoded in halves. Fixed in both writers.
@case
def pair_across_blocks():
    return fixture(), [batch(start("s"), delta("s", "a" * 8191 + PAIR + "z")), batch(delta("s", "c", "constructor")), shown()]


# writes-2: a failed read counted as a missing row, and the batch as stored. Fixed in both writers.
@case
def failed_reads():
    out = [batch(start("s")), batch({"type": "context.updated", "usage": {"a": 1}}), ("append_thread_completed_turn", {"threadId": "t1", "startedAt": "a", "endedAt": "b"}), ("!sql", "UPDATE thread_runtime_items SET streams=x'00'; UPDATE thread_context_usage SET usage=CAST(usage AS BLOB)"),
           batch(delta("s", "text")), batch({"type": "context.updated", "usage": {"b": 2}}), ("!sql", "ALTER TABLE threads RENAME COLUMN id TO gone"), batch(start("lost")), ("replace_thread_runtime_items", {"threadId": "t1", "items": []}), ("append_thread_completed_turn", {"threadId": "t1", "startedAt": "c", "endedAt": "d"})]
    return fixture(), out


@case
def unset_streams():
    """NULL streams are normal. They mean that nothing is stored, and never fail a batch."""
    def more(insert, db):
        for t in ("t1", "t2"):
            item(insert, t, "n", 0, type="reasoning", state="started", streams=None)
    return fixture(more), [batch(delta("n", "text", "reasoning_text")), batch(delta("n", "c", "constructor")), batch(done("n")), batch(done("n"), thread="t2"), batch(delta("n", "late"), thread="t2"), shown(), shown("t2")]
