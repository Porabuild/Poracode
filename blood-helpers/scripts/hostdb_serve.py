"""What only `--serve` does: activity patches, the runtime epoch, kept statistics, and exports beside the owner."""
import gzip
import json
import os
from pathlib import Path
import shutil
import time

import hostdb_ops
import hostdb_seed
from hostdb_fixtures import AT, database, empty
from hostdb_run import Talk

CONFIG = '{"model":"m","pluginOverrides":{"p":true}}'


def fill(path, items=40):
    with database(path) as db:
        db.execute("INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES('p','P','posix','/p',?)", [AT])
        for i in range(3):
            db.execute("INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,sort_order,created_at,updated_at) "
                       "VALUES(?,'p','T','claude',?,'idle','none',?,?,?)", [f"t{i}", CONFIG, i, AT, AT])
            for k in range(items):
                payload = json.dumps({"content": [{"kind": "text", "text": "é😀" * (k * 7)}, {"kind": "file", "path": f"/a/{k % 5}"}], "status": "completed"})
                db.execute("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES(?,?,?,?,'completed',?)",
                           [f"t{i}", f"i{k}", k, ("user_message", "assistant_message", "goal", "tool_call")[k % 4], payload])


class Server(Talk):
    """One `--serve` process on state.sqlite in a folder."""

    def __init__(self, binary, folder):
        self.folder, self.path, self.count = folder, folder / "state.sqlite", 0
        super().__init__(binary, ["--serve", "--database", str(self.path)])

    def send(self, op, params=None):
        self.count += 1
        self.tell(json.dumps({"id": self.count, "op": op, "params": params or {}}, ensure_ascii=False).encode() + b"\n")
        return self.count

    def ask(self, op, params=None):
        self.send(op, params)
        return self.hear()


def activity(server):
    """A subscriber gets the changes of every request, and nothing after a request that changed nothing."""
    yield server.ask("ping", {"activityVersion": 1})
    yield server.ask("touch_thread_updated_at", {"threadId": "t0", "updatedAt": "2026-03-01T00:00:00.000Z"})
    yield server.ask("ping", {"activityVersion": 2})
    yield server.ask("ping", {"activityVersion": 2})
    yield server.ask("touch_thread_updated_at", {"threadId": "t0", "updatedAt": "2026-03-02T00:00:00.000Z"})
    yield server.ask("set_state", {"key": "k", "value": "v"})
    yield server.ask("set_threads_done", {"threadIds": ["t0", "t1"], "done": True, "doneAt": AT})
    yield server.ask("set_threads_done", {"threadIds": 5})
    yield server.ask("delete_thread", {"threadId": "t1"})
    yield server.ask("delete_project", {"projectId": "p"})
    yield server.ask("nope")
    yield server.ask("migrate")


def epoch(server):
    """The epoch belongs to this process: armed once, and closed by its owner only."""
    gap = {"threadId": "t0", "reason": "lost", "refusedEvents": 2, "refusedBytes": 10}
    yield server.ask("touch_runtime_threads", {"currentEpoch": 1, "threadIds": ["t0"]})
    yield server.ask("close_runtime_epoch", {"currentEpoch": 1, "pending": []})
    yield server.ask("prepare_runtime_epoch")
    for number in (0, 1, 2, "1", None):
        yield server.ask("touch_runtime_threads", {"currentEpoch": number, "threadIds": ["t0", "missing"]})
        yield server.ask("record_runtime_gap", {"currentEpoch": number, **gap})
    for ids in (None, "t0", [5], [""], []):
        yield server.ask("touch_runtime_threads", {"currentEpoch": 1, "threadIds": ids})
    for change in ({"threadId": ""}, {"reason": ""}, {"refusedEvents": -1}, {"refusedBytes": 2**53}, {"refusedBytes": 1.5}, {"threadId": "missing"},
                   {"renewEpisode": True}, {"renewEpisode": 1}, {"refusedEvents": 2**53 - 1}):
        yield server.ask("record_runtime_gap", {"currentEpoch": 1, **gap, **change})
    yield server.ask("prepare_runtime_epoch")
    yield server.ask("close_runtime_epoch", {"currentEpoch": 99, "pending": []})
    yield server.ask("close_runtime_epoch", {"currentEpoch": 1})
    yield server.ask("close_runtime_epoch", {"currentEpoch": 1, "pending": [gap, {**gap, "threadId": "t1"}]})
    yield server.ask("close_runtime_epoch", {"currentEpoch": 1, "pending": []})
    yield server.ask("touch_runtime_threads", {"currentEpoch": 1, "threadIds": ["t0"]})


def statistics(server):
    """Kept statistics continue after new events, and start again after `migrate`."""
    ask = {"offset": 0, "todayIndex": 20800, "windowDays": 7}
    for turn in range(3):
        yield server.ask("read_profile_core_stats", ask)
        yield server.ask("read_profile_token_stats", ask)
        with database(server.path, timeout=10) as db:
            db.execute("INSERT INTO usage_events(ts,kind,provider,model,name,value) VALUES(?,'message','claude','m','x',1)", [1797120000000 + turn])
    reply = server.ask("migrate")
    assert b'"ok":true' in reply, reply
    yield reply
    yield server.ask("read_profile_core_stats", ask)


def exports(server):
    """Exports answer twice, the second time when they are done, while the owner goes on."""
    base = server.folder / "cache/thread-transfers/one/exports"
    wanted = {}
    for i, thread in enumerate(("t0", "t1", "t2", "missing")):
        target = base / f"e{i}"
        target.mkdir(parents=True)
        wanted[server.send("stage_thread_transfer", {"threadId": thread, "itemsGzipPath": str(target / "items.json.gz")})] = target
    # Requests that are refused before anything is written.
    refused = [server.send("stage_thread_transfer", {"threadId": "t0", "itemsGzipPath": str(p)}) for p in
               (base / "e0/other.gz", server.folder / "items.json.gz", base / "missing/items.json.gz")] + [server.send("stage_thread_transfer", {})]
    # The snapshot is pinned, so this change is not in it.
    server.send("delete_thread", {"threadId": "t2"})
    server.send("ping")
    replies = [json.loads(server.hear()) for _ in range(len(wanted) * 2 + len(refused) + 2)]
    for number in wanted:
        first = [r for r in replies if r["id"] == number]
        assert first[0] == {"id": number, "snapshotReady": True} and len(first) == 2, first
    yield json.dumps(sorted(replies, key=lambda r: (r["id"], "ok" in r)), sort_keys=False, ensure_ascii=False).encode()
    for target in wanted.values():
        files = sorted(target.iterdir())
        yield repr([(f.name, oct(f.stat().st_mode & 0o777) if os.name != "nt" else "", gzip.decompress(f.read_bytes())) for f in files]).encode()
    # An export that exists is never replaced.
    server.send("stage_thread_transfer", {"threadId": "t0", "itemsGzipPath": str(base / "e0/items.json.gz")})
    yield server.hear()
    yield server.hear()


def export_at_end(server):
    """The end of the input waits for exports that are still running."""
    target = server.folder / "cache/thread-transfers/one/exports/last"
    target.mkdir(parents=True)
    server.send("stage_thread_transfer", {"threadId": "t0", "itemsGzipPath": str(target / "items.json.gz")})
    server.stop("stdin")
    yield server.hear()
    yield server.hear()
    yield gzip.decompress((target / "items.json.gz").read_bytes())


CASES = {f.__name__: f for f in (activity, epoch, statistics, exports, export_at_end)}


def exercise(binary, folder, case):
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir()
    path = folder / "state.sqlite"
    path.write_bytes(empty())
    fill(path)
    with Server(binary, folder) as server:
        replies = list(case(server))
        status = server.close()
    assert sorted(p.name for p in folder.glob("state.sqlite*")) == ["state.sqlite"], "a clean end leaves no sidecar"
    return replies, status, hostdb_seed.contents(path)


def compare(rust, blood, folder):
    """{case: comparisons}. Raises at the first difference."""
    today = hostdb_ops.days()
    counts = {}
    for name, case in CASES.items():
        results = []
        for binary, arm in ((rust, "rust"), (blood, "blood")):
            start = time.time_ns() // 1_000_000
            replies, status, rows = exercise(binary, Path(folder) / "serve", case)
            end = time.time_ns() // 1_000_000 + 1
            hide = lambda value: hostdb_ops.within_run(hostdb_ops.plain(value, today), start, end)
            results.append((hide(replies), status, hide(rows)))
        for i, (a, b) in enumerate(zip(results[0][0], results[1][0])):
            assert a == b, f"{name} #{i}\n  rust  {a[:600]!r}\n  blood {b[:600]!r}"
        assert results[0][1] == results[1][1], f"{name}: {results[0][1]} {results[1][1]}"
        for a, b in zip(results[0][2], results[1][2]):
            assert a == b, f"{name}: stored {str(a)[:500]}\n  blood {str(b)[:500]}"
        counts[name] = len(results[0][0]) + 2
    return counts


if __name__ == "__main__":
    import sys
    import tempfile
    with tempfile.TemporaryDirectory() as place:
        print(compare(sys.argv[1], sys.argv[2], place))
