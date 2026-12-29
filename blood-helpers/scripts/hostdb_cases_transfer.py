"""Compare the files that both writers stage for a move to another host."""
import gzip
import json
import os
from pathlib import Path
import random
import shutil

import hostdb_run
import hostdb_seed as seed
from hostdb_fixtures import empty
from hostdb_history_store import Store, message

STAGE = "cache/thread-transfers/owner/exports/job"


def fill(path):
    with Store(path) as s:
        for name in ("t1", "t2", "t3", "t4", "t5", "t6", "t7"):
            s.thread(name)
        blocks = [{"kind": "file", "path": "/a"}, {"kind": "file", "path": "/a"}, {"kind": "file", "path": ""}, {"kind": "file"}, {"kind": "image", "path": "/bad"},
                  {"kind": "image", "path": "/img", "mimeType": "image/png", "dataUrl": "x"}, {"kind": "file", "path": "/b", "source": "mention"}, {"kind": "file", "path": "/c", "source": "attachment"},
                  {"kind": "file", "path": "/no1", "source": "other"}, {"kind": "file", "path": "/no2", "source": None}, {"kind": "file", "path": "/no3", "mimeType": 5}, {"kind": "file", "path": "/no4", "name": None},
                  {"kind": "file", "path": "/é😀", "name": "n"}, {"kind": "text", "path": "/no5"}, 5]
        s.item("u", "user_message", {"content": blocks, "n": [1e-7, 1e21, 1.0, -0.0]})
        s.item("x", "goal", {"objective": "o"})
        s.item("child", payload=message("c"), parent="x")
        s.item("grandchild", payload=message("c"), parent="child")
        s.item("run", "command_execution", {"status": "running"})
        s.item("under-run", "file_change", {"path": "p"}, parent="run")
        s.item("ask", "pending_request", {}, state="started")
        s.item("a", payload=message("é"), streams={"assistant_text": "😊\n"}, state="started")
        s.item("tool", "tool_call", {"content": [{"kind": "file", "path": "/no6"}]}, state="updated")
        s.item("last-child", payload=message("c"), parent="a")
        s.item("empty-parent", "tool_call", {"name": "x"}, parent="")
        for i, anchor in enumerate(["run", "a", None, "gone", "", "u"]):
            s.turn(i, anchor=anchor)
        s.item("g", "goal", thread="t2")
        s.item("only-child", parent="x", thread="t3")
        stub = s.blob(seed.png(640, 480))
        s.item("image", "tool_call", {"images": [stub, stub]}, thread="t4")
        s.ref("image", ["images", 0], stub["hash"], "t4")
        s.item("seed", streams={"assistant_text": "a\n"}, thread="t4")
        s.tail("seed", "assistant_text", ["b\nc"], 7, "t4")
        s.item("bad", streams={"assistant_text": "x"}, thread="t5")
        s.head("bad", "assistant_text", "abc", 0, "t5", head_last_unit=1)
        # Same position: the id decides. Much text, which compresses badly.
        r = random.Random(1)
        for i in range(300):
            s.item(f"n{299 - i:03}", payload=message("".join(chr(r.randrange(33, 0x2000)) for _ in range(1500))), at=7, thread="t6")
        s.item("ok", payload=message("ok"), thread="t7")


def stage(binary, database, params):
    """The replies. The program has to say nothing else and to end well after them."""
    _, out, err = hostdb_run.launch(binary, ["--serve", "--database", str(database)], json.dumps({"id": 1, "op": "stage_thread_transfer", "params": params}).encode() + b"\n", replies=1)
    hostdb_run.require(not err, f"{binary} complained: {err[:300]!r}")
    return out.decode().splitlines()


def world(folder, source):
    shutil.rmtree(folder, ignore_errors=True)
    (folder / STAGE).mkdir(parents=True)
    shutil.copyfile(source, folder / "state.db")
    return folder


def shown(folder):
    """The files of a store: the text and the mode of each staged one."""
    out = {}
    for path in sorted(folder.rglob("*")):
        if path.name.startswith("state.db") or path.is_dir():
            continue
        data = os.readlink(path).encode() if path.is_symlink() else path.read_bytes()
        out[str(path.relative_to(folder))] = (oct(path.lstat().st_mode), gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data)
    return out


def paths(folder):
    """Where a caller may ask for the file. Only the first two are right."""
    good = folder / STAGE
    return [good / "items.json.gz", f"{good}/../job/./items.json.gz", folder / "items.json.gz", good / "other.gz", good.parent / "items.json.gz", good / "deep/items.json.gz",
            folder / "cache/thread-transfers/owner/imports/job/items.json.gz", folder / "gone/items.json.gz", "items.json.gz", "", "/", folder / "outside/items.json.gz", f"{good}/items.json.gz/", f"{good}/items.json.gz/.",
            f"{good}/", folder / "link/items.json.gz", folder / "cache/thread-transfers-x/owner/exports/job/items.json.gz", folder / "file/items.json.gz", f"{good}/..", 5, None]


def prepare(folder):
    good = folder / STAGE
    (good / "deep").mkdir()
    for extra in ("cache/thread-transfers/owner/imports/job", "cache/thread-transfers-x/owner/exports/job", "elsewhere"):
        (folder / extra).mkdir(parents=True)
    (folder / "file").write_text("x")
    if os.name != "nt":  # a link needs a privilege there
        os.symlink(good, folder / "link")
        os.symlink(folder / "elsewhere", folder / "outside")


def run(rust, blood, folder):
    """{case: comparisons}. Raises when anything differs."""
    folder = Path(folder)
    (folder / "source.db").write_bytes(empty())
    fill(folder / "source.db")
    problems, count = [], 0

    def check(name, act):
        nonlocal count
        count += 1
        seen = []
        for side, binary in (("rust", rust), ("blood", blood)):
            home = world(folder / "side", folder / "source.db")
            seen.append((act(binary, home), shown(home)))
        if seen[0] != seen[1]:
            problems.append(f"{name}\n    rust  {str(seen[0])[:600]}\n    blood {str(seen[1])[:600]}")
        return seen[0]
    for thread in ("t1", "t2", "t3", "t4", "t5", "t6", "t7", "gone", 5, None):
        replies, files = check(f"thread {thread}", lambda b, home: stage(b, home / "state.db", {"threadId": thread, "itemsGzipPath": str(home / STAGE / "items.json.gz")}))
        if (len(files) == 1) != (thread in ("t1", "t3", "t4", "t6", "t7")) and thread != "t3":
            problems.append(f"thread {thread}: unexpected files {list(files)} {replies}")
    for i in range(len(paths(folder))):
        def ask(b, home):
            prepare(home)
            where = paths(home)[i]
            return stage(b, home / "state.db", {"threadId": "t7", "itemsGzipPath": str(where) if isinstance(where, Path) else where})
        check(f"path {i}", ask)

    def twice(b, home):
        ask = {"threadId": "t7", "itemsGzipPath": str(home / STAGE / "items.json.gz")}
        return stage(b, home / "state.db", ask) + stage(b, home / "state.db", dict(ask, threadId="t1"))
    check("an existing file stays", twice)

    def dangling(b, home):
        os.symlink(home / "elsewhere", home / STAGE / "items.json.gz")
        return stage(b, home / "state.db", {"threadId": "t7", "itemsGzipPath": str(home / STAGE / "items.json.gz")})
    if os.name != "nt":
        check("a link in the place of the file", dangling)

    def sealed(b, home):
        os.chmod(home / STAGE, 0o500)
        try:
            return stage(b, home / "state.db", {"threadId": "t7", "itemsGzipPath": str(home / STAGE / "items.json.gz")})
        finally:
            os.chmod(home / STAGE, 0o700)
    if os.name != "nt":
        check("a folder that cannot be written", sealed)
    hostdb_run.settled(problems)
    return {"staged": count}


RUST_TESTS = {"reader.rs::transfer_anchors_snapshot_before_late_writes_and_filters_descendants": [
    "thread t1", "path 2", "an existing file stays", "blood:a staged export does not see what is written after its pin"]}
# What was changed in the library to see the comparison fail.
MUTATIONS = {"thread t2": "an empty export leaves a file", "thread t1": "children of a skipped item are staged", "thread t7": "others may read the staged file"}
