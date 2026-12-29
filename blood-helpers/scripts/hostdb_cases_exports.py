"""Compare the documents of `--export-session` and what is said about them."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import re

import hostdb_cases_history as history
import hostdb_run
from hostdb_fixtures import database, empty
from hostdb_history_store import Store, message

MADE = re.compile(rb'^\{"kind":"poracode-session","formatVersion":1,"scope":"persisted-thread","exportedAt":"([^"]*)"')


def export(binary, path, thread, notice=None, **options):
    more = [] if notice is None else ["--runtime-notice", notice]
    code, out, err = hostdb_run.launch(binary, ["--export-session", "--database", str(path), "--thread-id", thread, *more], expect=hostdb_run.ANY, **options)
    notes = err.decode(errors="replace").splitlines()
    problems = []
    if code == 0:
        told = json.loads(notes[-1])
        # The digest covers the time of the export, so it is checked and then hidden.
        if (told["bytes"], told["sha256"]) != (len(out), hashlib.sha256(out).hexdigest()):
            problems.append(f"{binary}: {told} does not describe the output")
        notes[-1] = notes[-1].replace(told["sha256"], "<sha>")
    made = MADE.match(out)
    if made:
        when = datetime.datetime.strptime(made[1].decode(), "%Y-%m-%dT%H:%M:%S.%f%z")
        if abs((datetime.datetime.now(datetime.timezone.utc) - when).total_seconds()) > 60:
            problems.append(f"{binary}: wrong time {made[1]}")
        out = out.replace(made[1], b"<now>", 1)
    return (code, out, notes), problems


def difference(left, right):
    if left[1] != right[1]:
        at = next((i for i, (a, b) in enumerate(zip(left[1], right[1])) if a != b), min(len(left[1]), len(right[1])))
        return f"at byte {at}: rust {left[1][max(0, at - 90):at + 160]} blood {right[1][max(0, at - 90):at + 160]}; {left[0]} {left[2]} {right[0]} {right[2]}"
    return f"rust {left[0]} {left[2]} blood {right[0]} {right[2]}"


CHANGES = [
    '{"toCursor":10,"changes":[{"fromCursor":0,"columns":20},{"fromCursor":0,"columns":null},{"fromCursor":10,"columns":400,"x":1}]}', '{"toCursor":10.0,"changes":[{"fromCursor":1.0,"columns":80.0}]}',
    '{"toCursor":9,"changes":[{"fromCursor":0,"columns":20}]}', '{"toCursor":10,"changes":[{"fromCursor":0,"columns":19}]}', '{"toCursor":10,"changes":[{"fromCursor":0,"columns":401}]}', '{"toCursor":10,"changes":[{"fromCursor":0}]}',
    '{"toCursor":10,"changes":[{"fromCursor":5,"columns":80},{"fromCursor":4,"columns":80}]}', '{"toCursor":10,"changes":[{"fromCursor":11,"columns":80}]}', '{"toCursor":10,"changes":[{"fromCursor":-1,"columns":80}]}',
    '{"toCursor":10,"changes":[{"columns":80}]}', '{"toCursor":10,"changes":[5]}', '{"toCursor":10,"changes":{}}', '{"toCursor":10,"changes":[]}', "[]", "bad", "", None,
    json.dumps({"toCursor": 10, "changes": [{"fromCursor": 1, "columns": 80}] * 2049}), json.dumps({"toCursor": 10, "changes": [{"fromCursor": 1, "columns": 80}] * 2050}), '{"toCursor":10,"changes":[{"fromCursor":1,"columns":"80"}]}']
BOUNDARIES = [
    '[{"fromCursor":0,"generation":"a"},{"fromCursor":6,"generation":"b","count":1},{"fromCursor":10,"generation":"\\ud83d","count":256},{"fromCursor":11,"generation":"late"}]', '[{"fromCursor":7,"generation":"a","count":2.0,"x":1}]',
    '[{"fromCursor":7,"generation":""}]', '[{"fromCursor":7}]', '[{"fromCursor":7,"generation":5}]', '[{"fromCursor":7,"generation":"a","count":0}]', '[{"fromCursor":7,"generation":"a","count":257}]', '[{"fromCursor":7,"generation":"a","count":null}]',
    '[{"fromCursor":8,"generation":"a"},{"fromCursor":7,"generation":"b"}]', '[{"fromCursor":-1,"generation":"a"}]', '[{"generation":"a"}]', "[5]", "{}", "[]", "bad", None, '[{"fromCursor":7,"generation":"a"},5]',
    json.dumps([{"fromCursor": 9, "generation": "g"}] * 256), json.dumps([{"fromCursor": 9, "generation": "g"}] * 257), '[{"fromCursor":1,"generation":"early"},{"fromCursor":9,"generation":"kept"}]']


def outputs(path):
    with Store(path) as s:
        for i in range(max(len(CHANGES), len(BOUNDARIES))):
            s.thread(f"t{i}")
            s.output("12345", f"t{i}", i % 2 == 1, 10, column_changes=CHANGES[i % len(CHANGES)], generation_boundaries=BOUNDARIES[i % len(BOUNDARIES)])
        for name, text in (("half", "a\ud83d"), ("low", "\udc00b"), ("private", history.PRIVATE), ("long", "x" * 70_000 + "😀" * 70_000), ("cut", "😀" * 100_000 + "z")):
            s.thread(name)
            s.output(text, name, True)
        s.thread("plain")
        s.output(history.PRIVATE + "é\x00\x1f\x7f\u2028", "plain")
        s.thread("odd")
        s.output("", "odd", True)
        s.row("thread_terminal_scrollback_chunks", thread_id="odd", seq=1, chars=1, data=b"a\0b")
        s.row("thread_terminal_scrollback_chunks", thread_id="odd", seq=2, chars=1, data=b"c\0")
        s.thread("typed")
        s.output("x", "typed")
        s.db.execute("UPDATE thread_terminal_scrollback SET transcript=x'00' WHERE thread_id='typed'")
        s.thread("bad-chunk")
        s.output("", "bad-chunk", True)
        s.row("thread_terminal_scrollback_chunks", thread_id="bad-chunk", seq=1, chars=1, data="text")


def threads(path):
    """Summaries: every field, at its limits."""
    with Store(path) as s:
        full = dict(title='T "é\n' + history.PRIVATE, agent_kind="codex", presentation_mode="gui", archived=1, done=1, session_ref="private-session", config='{"model":"private-model"}', worktree_path="/private/worktree")
        s.thread("gui", **full)
        s.thread("other", presentation_mode="GUI", archived=2, done=-1)
        s.thread("x" * 200)
        s.thread("x" * 201)
        s.thread("😀" * 100)
        s.thread("😀" * 101)
        s.thread("project", project_id="p" * 201)
        for field in ("title", "agent_kind", "status", "created_at", "updated_at", "project_id"):
            s.thread(f"no-{field}", **{field: ""})
            s.thread(f"blob-{field}", **{field: b"x"})
        s.thread("mode", presentation_mode=b"x")
        s.thread("text-archived", archived="x")
        s.thread("usage")
        s.row("thread_context_usage", thread_id="usage", usage='{"a":-0,"b":1e999,"c":"\\ud83d","a":1.50}')
        s.thread("bad-usage")
        s.row("thread_context_usage", thread_id="bad-usage", usage="5")
        s.thread("turns")
        s.turn(1, history.PRIVATE, "e", history.PRIVATE, "turns")
        s.turn(2, "s", "e", None, "turns")
        s.thread("bad-turn")
        s.turn(1, b"x", "e", None, "bad-turn")
        s.item("one", payload=message("x"), thread="bad-turn")
        # Whatever precedes a damaged item goes out before the error.
        s.thread("broken")
        for i in range(30):
            s.item(f"i{i}", payload=message("x" * 9000), thread="broken")
        s.head("i25", "text", "abc", 0, "broken", head_last_unit=1)
        s.thread("typed-item")
        s.item("i", payload=message("a"), thread="typed-item")
        s.item("j", state=b"x", thread="typed-item")
        s.thread("typed-id")
        s.item(b"x", thread="typed-id")
        s.thread("ids")
        s.item(history.PRIVATE, history.PRIVATE, {history.PRIVATE: 1}, {history.PRIVATE: history.PRIVATE}, parent=history.PRIVATE, thread="ids")
        s.item("deep", payload="[" * 400 + "]" * 400, thread="ids")
        s.item("too-deep", payload="[" * 600 + "]" * 600, thread="ids")
        s.item("lone", payload='{"\\ud83d":"\\ude00\\ud83d","n":[1e999,-0.0,1.0]}', streams='{"\\ud83d":"\\ud83d","n":[null,{"a":1},"\\ud83d"]}', thread="ids")


NOTICES = [None, '{"a":[1,1.50,-0,1e999,"\\ud83d",null],"b":true}', "null", '"text"', "5", "bad", "", '{"a":1,}', "[" * 513 + "]" * 513, "[" * 514 + "]" * 514, history.PRIVATE, json.dumps(history.PRIVATE, ensure_ascii=False)]


def run(rust, blood, folder):
    """{case: comparisons}. Raises when anything differs."""
    folder = Path(folder)
    problems, counts = [], {}

    def check(name, path, thread, notice=None, **options):
        kind = name.split()[0]
        counts[kind] = counts.get(kind, 0) + 1
        (left, bad), (right, worse) = (export(binary, path, thread, notice, **options) for binary in (rust, blood))
        problems.extend(f"{name} {p}" for p in bad + worse)
        if left != right:
            problems.append(f"{name} {thread}: {difference(left, right)}")
        return left

    def store(fill):
        path = folder / "export.db"
        path.write_bytes(empty())
        fill(path)
        with database(path) as db:
            return path, [str(t) for t, in db.execute("SELECT id FROM threads ORDER BY rowid")]
    sources = {"outputs": outputs, "threads": threads}
    for name in ("items", "plain_streams", "lone_halves", "indexed_streams", "seeds_of_heads", "stubs", "created_files", "references", *(f"transcript_{i}" for i in range(24))):
        sources[name] = history.CASES[name]()[0]
    for name, fill in sources.items():
        path, known = store(fill)
        for thread in known:
            check(name, path, thread)
        if name == "threads":
            for notice in NOTICES:
                check("notice", path, "gui", notice)
            for thread in ("gone", "", "no-title"):
                check("absent", path, thread)
                check("absent", path, thread, "bad")
    (folder / "empty.db").write_bytes(b"")
    (folder / "garbage.db").write_bytes(b"not a database" * 500)
    for name in ("gone.db", "empty.db", "garbage.db", "."):
        check("database", folder / name, "t1")
    # An older store without some of the tables.
    path, _ = store(threads)
    for table in ("thread_terminal_scrollback", "thread_context_usage", "thread_runtime_item_stream_chunks", "thread_runtime_item_stream_state", "thread_runtime_item_stream_heads", "thread_runtime_items"):
        with database(path) as db:
            db.execute("PRAGMA foreign_keys=OFF")
            db.execute(f"DROP TABLE {table}")
        check(f"without {table}", path, "ids")
        check(f"without {table}", path, "gui")
    if os.name != "nt":
        problems += closed_pipe(rust, blood, store(threads)[0])
        problems += memory(blood, folder)
    hostdb_run.settled(problems)
    return counts


def closed_pipe(rust, blood, path):
    """The reader of the document goes away before it is written."""
    seen = []
    for binary in (rust, blood):
        with hostdb_run.Talk(binary, ["--export-session", "--database", str(path), "--thread-id", "broken"]) as talk:
            talk.stop("stdout")
            seen.append(talk.close(hostdb_run.ANY))
    return [] if seen[0] == seen[1] else [f"closed pipe: rust {seen[0]} blood {seen[1]}"]


def memory(blood, folder):
    """The size of the transcript must not show in the memory of the program."""
    peaks = []
    for count in (40, 400):
        path = folder / "large.db"
        path.write_bytes(empty())
        with Store(path) as s:
            s.thread()
            for i in range(count):
                s.item(f"i{i}", payload=message("é😀" * 60_000))
        most, said = hostdb_run.peak(blood, ["--export-session", "--database", str(path), "--thread-id", "t1"])
        hostdb_run.require(b'"complete"' in said, f"{count} large items were not exported: {said[-300:]!r}")
        peaks.append(most)
    print(f"  memory of 40 and of 400 large items: {peaks[0]:.0f} and {peaks[1]:.0f} MiB")
    return [f"memory grows: {peaks}"] if peaks[1] > peaks[0] + 12 else []


# Every test of the reference and what covers it here: a check of `run`, or a
# test of the library.
RUST_TESTS = {
    "export_session.rs::exports_public_summary_items_turns_usage_and_footer": ["threads"],
    "export_session.rs::elision_keeps_a_single_line_head_even_without_a_newline": ["plain_streams", "indexed_streams"],
    "export_session.rs::assembles_stream_tails_elision_images_and_codex_projection": ["indexed_streams", "stubs", "created_files"],
    "export_session.rs::scrollback_chunked_utf16_length_and_lone_surrogate_escape": ["outputs", "blood:halves of pairs survive and join"],
    "export_session.rs::missing_thread_is_structured_not_found": ["absent"],
    "export_session.rs::schema_less_database_is_an_error_not_not_found": ["database", "without thread_runtime_items"],
    "export_session.rs::runtime_notice_is_echoed_verbatim": ["notice"],
    "export_session/projections/codex.rs::empty_diff_add_change_keeps_stored_diff_summary": ["created_files", "blood:the count of a file without text stays as it is stored"],
}
# What was changed in the library to see the comparison fail.
MUTATIONS = {"outputs": "boundaries of dropped output are written", "threads": "a project id of 201 units is accepted", "notice": "a lone half has upper-case digits"}
