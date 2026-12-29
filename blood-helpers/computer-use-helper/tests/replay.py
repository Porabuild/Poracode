"""Strict, time-bounded NDJSON exchanges with one running helper."""

import json
import queue
import subprocess as sp
import threading
import time
from contextlib import contextmanager


@contextmanager
def pipe(path, root, env, timeout):
    with sp.Popen([path], cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as child:
        rows = queue.SimpleQueue()
        errors = []

        def read():
            try:
                for line in child.stdout:
                    rows.put(line)
            finally:
                rows.put(None)

        def diagnostics():
            errors.append(len(child.stderr.read()))

        output = threading.Thread(target=read, daemon=True)
        stderr = threading.Thread(target=diagnostics, daemon=True)
        output.start()
        stderr.start()
        end = time.monotonic() + timeout

        def remaining():
            return max(0, end - time.monotonic())

        def exchange(label, chunks, count):
            for chunk in chunks:
                child.stdin.write(chunk)
                child.stdin.flush()
            replies = []
            for index in range(count):
                try:
                    line = rows.get(timeout=remaining())
                except queue.Empty as exc:
                    raise TimeoutError(
                        f"{path.parent.name} {label}: {index}/{count} replies within {timeout}s, exit={child.poll()}"
                    ) from exc
                if not line or not line.endswith(b"\n"):
                    raise AssertionError(f"{label}: missing or incomplete response {index}")
                replies.append(json.loads(line))
            return replies

        try:
            yield exchange
            child.stdin.close()
            status = child.wait(timeout=remaining())
            output.join(timeout=min(3, remaining()))
            stderr.join(timeout=min(3, remaining()))
            if output.is_alive() or stderr.is_alive():
                raise TimeoutError(f"{path.parent.name} still owns output after exit {status}")
            if status or errors != [0] or rows.get_nowait() is not None or not rows.empty():
                raise AssertionError(
                    f"{path.parent.name}: exit {status}, stderr bytes {errors} or extra responses"
                )
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def replay(image, root, env, malformed, packets):
    # The Windows reference starts a catalog process on each host startup.
    # Replay one stream as a real client would. One 15-second deadline covers
    # every group, all malformed inputs, termination and both pipe drains.
    with pipe(image, root, env, 15) as exchange:
        errors = []
        for j, raw in enumerate(malformed):
            (reply,) = exchange(f"malformed {j}", [raw + b"\n"], 1)
            assert reply["id"] is None or isinstance(reply["id"], int)
            assert reply["ok"] is False and reply["code"] == "invalid_input"
            errors.append(reply)
        responses = []
        for start in range(0, len(packets), 16):
            batch = packets[start : start + 16]
            label = f"requests {start + 1}-{start + len(batch)}"
            replies = exchange(label, [b"\n".join(batch) + b"\n"], len(batch))
            replies.sort(key=lambda reply: reply["id"])
            assert [r["id"] for r in replies] == list(range(start + 1, start + len(batch) + 1)), label
            responses.extend(replies)
        return errors, responses
