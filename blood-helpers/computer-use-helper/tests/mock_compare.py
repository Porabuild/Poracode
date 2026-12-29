"""Replay a deterministic editor session through both original host loops."""

import os
import subprocess as sp
import tempfile
from contextlib import contextmanager
from pathlib import Path

from input_cases import corpus
from mock_host import OTHER, TARGET, Client, session


@contextmanager
def reference(binary):
    with tempfile.TemporaryDirectory(prefix="cu-test-") as home:
        env = {"PATH": os.environ["PATH"], "HOME": home, "PORACODE_BASE_DIR": home}
        with sp.Popen([binary, "mock"], env=env, cwd=home, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            c = Client(p)
            try:
                yield c
                assert c.result("shutdown") == {"shuttingDown": True}
                p.stdin.close()
                assert p.wait(timeout=5) == 0
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=3)


def cases():
    yield "list_windows", {}
    yield "list_apps", {}
    yield "get_window", {"window": TARGET}
    yield "get_window", OTHER
    yield "get_window", {"id": -1, "app": "not-my-app"}
    for method, data in [
        ("click", {"x": 3.5, "y": "8", "mouse_button": "l"}),
        ("click", {"x": -1, "y": 0}),
        ("scroll", {"x": 5, "y": 180, "scrollX": 1, "scrollY": 2}),
        ("drag", {"from_x": 1, "from_y": 3, "to_x": 320, "to_y": 4}),
        ("drag", {"from_x": 1, "from_y": 3, "to_x": 20, "to_y": 4}),
        ("type_text", {"text": "Sample\\\n🙂"}),
        ("press_key", {"key": "control+return"}),
        ("press_key", {"key": "shift+option+f12"}),
    ]:
        for mode in ("foreground", "background"):
            yield method, {"window": TARGET, "mode": mode, **data}
    yield "activate_window", {"window": TARGET}
    for screenshot in (True, False):
        for text in (True, False):
            yield "get_window_state", {"window": TARGET, "include_text": text, "include_screenshot": screenshot}
    yield "get_window_state", {"window": TARGET, "tree_max_nodes": 1, "include_text": True}
    for query in (
        {},
        {"name": "send"},
        {"role": "AXButton"},
        {"text": "Search initial"},
        {"automation_id": "query"},
        {"max_results": 2},
        {"max_results": 0},
        {"role": "nonexistent"},
        {"snapshot_id": "s1"},
    ):
        yield "find_elements", {"window": TARGET, **query}
    yield "find_elements", {"window": OTHER, "snapshot_id": "sb"}
    yield from corpus()


def compare(folder):
    with reference(folder / "reference") as rust, session(folder / "mock", "capture-failed") as blood:
        counts = {}
        for action, data in cases():
            a = rust.request(action, data)
            b = blood.request(action, data)
            a.pop("id")
            b.pop("id")
            if a != b:
                raise AssertionError(f"mock {action} {data}: Rust {a}, Blood {b}")
            counts[action] = counts.get(action, 0) + 1
        return counts


if __name__ == "__main__":
    import sys

    if not __debug__:
        sys.exit("assertions are required")
    print(compare(Path(sys.argv[1]).absolute()))
