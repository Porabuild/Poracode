"""Interleaved timings of real work in both storage writers: hostdb_benchmark.py [runs]

Every sample is one process on its own copy of one store. The order alternates,
and the table has medians. Memory is the peak of that process.
"""
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess as sp
import sys
import tempfile
import time

from hostdb_fixtures import database
from hostdb_history_store import Store, message
from lab import BIN, RUST, SYSTEM, executable, require

THREADS, ITEMS, EVENTS = 2000, 6000, 4000


def request(op, params):
    return {"op": op, "params": params}


def event(kind, item, **more):
    return {"type": kind, "threadId": "t1", "itemId": item, **more}


def writing(replies=EVENTS // 20):
    """Turns of an agent as the host stores them: an item, its text in pieces, and the end of it."""
    out = []
    for i in range(replies):
        events = [event("item.started", f"w{i}", itemType="assistant_message", payload={"content": []})]
        events += [event("content.delta", f"w{i}", stream="assistant_text", delta=f"piece {n} of the reply é😀 ") for n in range(18)]
        events.append(event("item.completed", f"w{i}", itemType="assistant_message", payload=message(f"reply {i}")))
        out.append(request("apply_runtime_event_batches", {"batches": [{"threadId": "t1", "events": events}], "origins": [[0, 0, "claude"]]}))
    return out


def settings():
    return [request("set_state", {"key": f"k{i % 50}", "value": f"value {i}"}) for i in range(3000)]


READING = {
    "thread list, 2,000 threads": [request("read_threads", {})] * 5,
    "transcript, 6,000 items": [request("read_thread_runtime_items", {"threadId": "t1"})] * 3,
    "transcript pages": [request("read_thread_runtime_page", {"threadId": "t1", "limit": 100, "beforePosition": p}) for p in range(200, ITEMS, 100)],
    "conversation search": [request("read_conversation_search", {"query": {"query": q, "limit": 50}}) for q in ("reply", "number 77", "é", "missing words")] * 10,
}


INDEXING = [request("index_pending_conversations", {})] * 260


def big(path):
    with Store(path) as s:
        s.thread("t1")
        for i in range(THREADS):
            s.thread(f"x{i}", sort_order=i)
        for i in range(ITEMS):
            if i % 3 == 2:
                s.item(f"i{i}", "command_execution", {"command": f"run {i}", "exitCode": 0}, {"output": f"line {i}\n" * 40})
            else:
                s.item(f"i{i}", ("user_message", "assistant_message")[i % 3], message(f"message number {i} " * 12), {"assistant_text": f"reply number {i} " * 20})


def timed(argv, data=b""):
    with tempfile.TemporaryFile() as source, open(os.devnull, "wb") as nowhere:
        source.write(data)
        source.seek(0)
        start = time.perf_counter()
        child = sp.Popen(list(map(str, argv)), stdin=source, stdout=nowhere, stderr=sp.PIPE)
        problem = child.stderr.read()
        _, status, usage = os.wait4(child.pid, 0)
        took = (time.perf_counter() - start) * 1000
        child.returncode = os.waitstatus_to_exitcode(status)
        child.stderr.close()
    require(child.returncode == 0 and (not problem or b'"complete"' in problem), f"{argv[1]} failed: {problem[:200]!r}")
    return took, usage.ru_maxrss * (1 if SYSTEM == "darwin" else 1024) / 2**20


def answers(binary, path, requests):
    lines = "".join(json.dumps({"id": i, **r}, ensure_ascii=False) + "\n" for i, r in enumerate(requests)).encode()
    out = sp.run([binary, "--batch", "--database", path], input=lines, capture_output=True, check=True).stdout.splitlines()
    require(len(out) == len(requests) and all(json.loads(line)["ok"] and b'"outcome":"rolled-back"' not in line and b'"outcome":"failed"' not in line for line in out), f"{requests[0]['op']} was refused: {out[0][:300]!r}")
    return lines


def workloads(rust, folder):
    """{name: (store to copy, arguments, standard input)}"""
    empty, store, old = folder / "empty.db", folder / "store.db", folder / "old.db"
    sp.run([rust, "--migrate", "--database", empty], check=True, capture_output=True)
    shutil.copyfile(empty, store)
    big(store)
    # Every message waits for the search index at first. The store to read from has all of them in it.
    shutil.copyfile(store, old)
    answers(rust, store, INDEXING)
    with database(store) as db:
        waiting, found = (db.execute(f"SELECT count(*) FROM conversation_search_{name}").fetchone()[0] for name in ("pending", "documents"))
    require(not waiting and found == ITEMS // 3 * 2, f"{found} messages are indexed, {waiting} wait")
    out = {"handshake": (None, ["--hello"], b""), "new database, 83 migrations": (None, ["--migrate"], b""), "open a current database": (store, ["--migrate"], b""),
           "index 4,000 messages for search": (old, ["--batch"], INDEXING), "4,000 runtime events": (store, ["--batch"], writing()), "3,000 settings": (store, ["--batch"], settings())}
    out |= {name: (store, ["--batch"], requests) for name, requests in READING.items()}
    out["export a session"] = (store, ["--export-session", "--thread-id", "t1"], b"")
    for name, (source, arguments, data) in out.items():
        if isinstance(data, list):
            trial = folder / "trial.db"
            shutil.copyfile(source, trial)
            out[name] = (source, arguments, answers(rust, trial, data))
    return out


def measure(rust, blood, runs, folder):
    rows = {}
    for name, (source, arguments, data) in workloads(rust, folder).items():
        samples = {"rust": [], "blood": []}
        for turn in range(runs + 1):
            for side, binary in (("rust", rust), ("blood", blood)) if turn % 2 else (("blood", blood), ("rust", rust)):
                path = folder / "run.db"
                for old in folder.glob("run.db*"):
                    old.unlink()
                if source:
                    shutil.copyfile(source, path)
                sample = timed([binary, *arguments, *([] if arguments == ["--hello"] else ["--database", path])], data)
                if turn:  # the first one only warms the caches
                    samples[side].append(sample)
        rows[name] = {side: {"ms": statistics.median(ms for ms, _ in got), "mib": statistics.median(mib for _, mib in got)} for side, got in samples.items()}
    return rows


def main():
    runs = int(sys.argv[1]) if len(sys.argv) > 1 else 9
    rust, blood = executable(RUST, "hostdb-writer"), executable(BIN, "hostdb-writer")
    with tempfile.TemporaryDirectory(prefix="hostdb-bench-") as directory:
        rows = measure(rust, blood, runs, Path(directory))
    print(f"Medians of {runs} runs. Size in bytes: Rust {rust.stat().st_size:,}, Blood {blood.stat().st_size:,}\n")
    print("| Work | Rust ms | Blood ms | Blood / Rust | Rust MiB | Blood MiB |\n| --- | ---: | ---: | ---: | ---: | ---: |")
    for name, row in rows.items():
        r, b = row["rust"], row["blood"]
        print(f"| {name} | {r['ms']:,.1f} | {b['ms']:,.1f} | {b['ms'] / r['ms']:.2f} | {r['mib']:.0f} | {b['mib']:.0f} |")


if __name__ == "__main__":
    main()
