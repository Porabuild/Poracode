"""Link the production dispatch loop exclusively to the inert test backend."""

import json
import os
import platform
import queue
import select
import subprocess as sp
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path

from fixtures import SUFFIX, workspace

PROOF = b"computer-use-mock-v1\n"
TARGET = {"id": 17, "app": "Fixture", "title": "Editor"}
OTHER = {"id": 18, "app": "Fixture", "title": "Other"}


def build(dest, patch=None):
    with tempfile.TemporaryDirectory(prefix="cu-mock-") as directory:
        root = Path(directory)
        work = root / "workspace"
        helper = workspace(work)
        if patch:
            path, original, broken = patch
            file = helper / path
            if file.read_text() != original:
                raise ValueError(f"{path} changed while running")
            file.write_text(broken)
        manifest = helper / "package.blood"
        before = manifest.read_text().split("        macos: Link {")[0]
        if "backend/darwin/" in before or "backend/windows/" in before or "backend/linux/" in before:
            raise ValueError("the mock must not contain any OS backend")
        # The only native guard code is v1 file storage, exercised under a
        # temporary state directory. No overlay or input code is linked.
        manifest.write_text(
            before
            + """
        macos: Link {
            c_sources: ["backend/mock/desktop.c", "backend/mock/guard.c", "backend/darwin/encode.c", "backend/darwin/locked/storage.c"]
            frameworks: ["CoreFoundation", "CoreGraphics", "ImageIO", "Accelerate"]
        }
        windows: Link {
            c_sources: ["backend/mock/desktop.c", "backend/mock/guard.c","backend/windows/encode.c"]
            libs: ["ole32","oleaut32","windowscodecs","uuid"]
        }
        linux: Link {
            c_sources: ["backend/mock/desktop.c", "backend/mock/guard.c","backend/linux/encode.c"]
            libs: ["jpeg","png","m"]
        }
    }
}
"""
        )
        main = helper / "main.blood"
        main.write_text(
            main.read_text().replace(
                "    let opts = arguments",
                """
    let args = std.os.args()
    if args.len() == 1 && args[0] == "--fixture-only" { return wire.emit("computer-use-mock-v1") }
    let opts = arguments""",
            )
        )
        env = dict(os.environ, BLOOD_DB=str(root / "db"))
        sp.run(
            ["blood", "build", "computer_use.main", "--release", "-o", str(dest)], cwd=work, env=env, check=True
        )


def prove_mock(binary):
    if binary.name != "mock" + SUFFIX:
        raise ValueError("unexpected mock name")
    proof = sp.run([binary, "--fixture-only"], stdin=sp.DEVNULL, capture_output=True, timeout=5, check=False)
    if proof.returncode or proof.stdout != PROOF or proof.stderr:
        raise RuntimeError("not a test-only image")


class Client:
    def __init__(self, process):
        self.p = process
        self.pending = {}
        self.replies = queue.Queue()
        self.thread = threading.Thread(target=self.reader, daemon=True)
        self.thread.start()
        self.identity = 0

    def reader(self):
        try:
            for raw in self.p.stdout:
                try:
                    self.replies.put(json.loads(raw))
                except json.JSONDecodeError:
                    self.replies.put({"invalid": True})
        finally:
            self.replies.put(None)

    def send(self, action, data=None, identity=None):
        self.identity += 1
        key = self.identity if identity is None else identity
        raw = json.dumps({"id": key, "action": action, "input": {} if data is None else data})
        self.p.stdin.write((raw + "\n").encode())
        self.p.stdin.flush()
        return key

    def reply(self, key):
        while key not in self.pending:
            reply = self.replies.get(timeout=8)
            assert reply is not None, "mock exited before reply"
            assert "id" in reply, "malformed response framing"
            assert reply["id"] not in self.pending, "duplicate response"
            self.pending[reply["id"]] = reply
        return self.pending.pop(key)

    def request(self, action, data=None):
        return self.reply(self.send(action, data))

    def result(self, action, data=None):
        reply = self.request(action, data)
        assert reply["ok"], reply
        return reply["result"]


@contextmanager
def session(binary, case="normal", guard="normal", *, state=None):
    prove_mock(binary)
    with tempfile.TemporaryDirectory(prefix="cu-memory-") as home:
        env = {
            **{k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR") if k in os.environ},
            "HOME": home,
            "USERPROFILE": home,
            "PORACODE_BASE_DIR": home,
            "CU_TEST_SCENARIO": case,
            "CU_TEST_GUARD": guard,
        }
        args = [binary] if state is None else [binary, "--state-dir", state]
        with sp.Popen(args, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, env=env, cwd=home) as p:
            client = Client(p)
            try:
                windows = client.result("list_windows")
                assert [(w["app"], w["id"]) for w in windows] == [
                    ("/Applications/Fixture.app", 17),
                    ("/Applications/Fixture.app", 18),
                ], "mock identity mismatch"
                yield client
                if not p.stdin.closed:
                    assert client.result("shutdown") == {"shuttingDown": True}
                    p.stdin.close()
                assert p.wait(timeout=5) == 0
                client.thread.join(timeout=2)
                assert not client.thread.is_alive()
                assert not client.pending and client.replies.get(timeout=1) is None
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=3)


def elements(binary):
    with session(binary) as c:
        data = {"window": TARGET}
        assert c.result("get_window", data)["id"] == TARGET["id"]
        apps = c.result("list_apps")
        assert len(apps) == 1 and apps[0]["isRunning"]
        assert [row["id"] for row in apps[0]["windows"]] == [17, 18]
        state = c.result("get_window_state", {**data, "include_text": True, "format": "png"})
        assert state["screenshots"][0]["data"].startswith("iVBOR")
        tree = state["accessibility"]
        assert tree["elementCount"] == 3 and not tree["truncated"]
        assert "Send" in tree["tree"] and "initial" in tree["tree"]
        query = {**data, "snapshot_id": tree["snapshotId"], "name": "search"}
        found = c.result("find_elements", query)
        assert len(found.get("elements", [])) == 1
        item = found["elements"][0]
        assert item["role"] == "edit" and item["automationId"] == "query"
        press = c.result("find_elements", {**query, "name": "Send"})["elements"]
        assert len(press) == 1 and "invoke" in press[0]["actions"]
        invoke = {**data, "element_id": press[0]["id"], "action": "invoke"}
        wrong = c.result("invoke_element", {**invoke, "window": OTHER})
        assert wrong.get("refused", {}).get("code") == "stale_snapshot"
        ok = c.result("invoke_element", invoke)
        assert ok.get("delivery", {}).get("route") == "accessibility"
        assert ok["delivery"]["target"]["id"] == invoke["element_id"]
        refused = c.result("invoke_element", {**invoke, "action": "set_value"})
        assert refused.get("refused", {}).get("code") == "element_action_unsupported"
        assert (
            c.result("find_elements", {**query, "window": OTHER}).get("refused", {}).get("code")
            == "stale_snapshot"
        )
        update = {**data, "element_id": item["id"], "value": "changed"}
        assert (
            c.result("set_element_value", {**update, "window": OTHER}).get("refused", {}).get("code")
            == "stale_snapshot"
        )
        result = c.result("set_element_value", update)
        assert result.get("delivery", {}).get("delivered") == "background"
        assert c.result("find_elements", query)["elements"][0]["value"] == "initial"
        assert c.result("find_elements", {**data, "text": "CHANGED"})["elements"][0]["value"] == "changed"
        for _ in range(6):
            c.result("find_elements", data)
        assert c.result("set_element_value", update).get("refused", {}).get("code") == "stale_snapshot"
        assert c.request("click", {**data, "x": 320, "y": 0}).get("code") == "invalid_input"
        assert (
            c.request("drag", {**data, "from_x": 1, "from_y": 1, "to_x": 45, "to_y": -1}).get("code")
            == "invalid_input"
        )
        for action, extra in [
            ("click", {"x": 90, "y": 4}),
            ("press_key", {"key": "ctrl++"}),
            ("drag", {"from_x": 1, "from_y": 1, "to_x": 3, "to_y": 4}),
            ("type_text", {"text": "test\n🙂"}),
            ("scroll", {"x": 17, "y": 9, "scrollX": 1, "scrollY": 4}),
        ]:
            delivery = c.result(action, {**data, **extra})["delivery"]
            assert delivery["delivered"] == "background"
        assert c.result("activate_window", data)["delivery"]["delivered"] == "foreground"


def lanes(binary):
    with session(binary) as c:
        slow = c.send("type_text", {"window": TARGET, "text": "wait"})
        duplicate = c.send("list_windows", identity=slow)
        assert c.reply(duplicate).get("code") == "invalid_input"
        assert c.result("hello")["protocolVersion"] == 4
        assert c.result("cancel", {"id": slow}) == {"id": slow, "cancelled": True}
        assert c.reply(slow)["code"] == "cancelled"
        assert not c.result("cancel", {"id": slow})["cancelled"]
        assert c.reply(c.send("list_windows", identity=slow))["ok"]
        for _ in range(10):
            keys = [
                c.send("type_text", {"window": TARGET, "text": str(i)}) if i % 2 else c.send("list_windows")
                for i in range(40)
            ]
            assert all(c.reply(k)["ok"] for k in keys)


def observations(binary):
    for mode, verdict in [
        ("no-baseline", "unverified"),
        ("early-missing", "confirmed"),
        ("early-change", "confirmed"),
        ("both-missing", "unverified"),
        ("distant-change", "unverified"),
        ("normal", "unchanged"),
    ]:
        with session(binary, mode) as c:
            data = {"window": TARGET, "x": 30, "y": 40, "verify": "effect"}
            result = c.result("click", data)
            assert result.get("delivery", {}).get("verified") == verdict, mode
    with session(binary, "denied") as c:
        result = c.result("click", {"window": TARGET, "x": 30, "y": 40})
        assert result.get("refused", {}).get("code") == "permission_denied"
    for case in ("capture-failed", "capture-denied", "locked"):
        with session(binary, case) as c:
            args = {"window": TARGET}
            result = c.request("get_window_state", args)
            assert result["code"] == ("permission_denied" if case == "capture-denied" else "capture_failed")
            mixed = c.result("get_window_state", {**args, "include_text": True})
            assert not mixed["screenshots"] and mixed["accessibility"]["tree"]
            assert any(n.startswith("capture_failed: ") for n in mixed["notes"])
            if case == "locked":
                assert "screen_locked" in mixed["notes"]
                assert c.result("activate_window", args)["refused"]["code"] == "screen_locked"
    for case, prefix in [
        ("timeout", "screen_capture_kit_unavailable"),
        ("fallback", "screen_capture_kit_failed"),
    ]:
        with session(binary, case) as c:
            for _ in range(2):
                result = c.result("get_window_state", {"window": TARGET})
                assert result["screenshots"][0]["captureMethod"] == "cg_window"
                assert result.get("notes") and result["notes"][0].startswith(prefix)
    with session(binary, "browser") as c:
        for extra in [{"mouse_button": "right"}, {"click_count": 2}, {"mouse_button": "middle"}]:
            result = c.result("click", {"window": TARGET, "x": 30, "y": 20, **extra})
            assert not result["ok"] and result["refused"]["code"] == "background_unavailable"
        hit = c.result("click", {"window": TARGET, "x": 30, "y": 20})["delivery"]
        assert hit["route"] == "accessibility" and hit["target"]["name"] == "Send"
        assert hit["notes"] == ["coordinate_resolved_by_tree"] and hit["verified"] == "unverified"


def page_polling(binary):
    data = {"window": TARGET}
    context = {**data, "x": 20, "y": 15, "mouse_button": "right"}
    with session(binary, "page-shell") as c:
        rows = c.result("find_elements", data)["elements"]
        assert [node["name"] for node in rows] == ["walk-3", "Send", "Search", "Loaded page"]
    with session(binary, "page-arrives") as c:
        rows = c.result("find_elements", data)["elements"]
        assert [node["name"] for node in rows] == ["walk-3", "Send", "Search", "Loaded page"]
        rows = c.result("find_elements", data)["elements"]
        assert rows[0]["name"] == "walk-4"
        # A successful bundle inspection is cached even if the directory
        # changes while this process is running.
        assert c.result("click", context).get("refused", {}).get("code") == "background_unavailable"
    with session(binary, "page-retry") as c:
        assert c.result("click", context).get("ok")
        assert c.result("click", context).get("refused", {}).get("code") == "background_unavailable"
    with session(binary, "page-empty") as c:

        def walks():
            return int(c.result("find_elements", data)["elements"][0]["name"].removeprefix("walk-"))

        before = walks()
        assert before > 1
        # Known absent page content allows one refresh, without polling.
        assert walks() == before + 2


def cancel_observation(binary):
    for mode, expected in (("cancel-observed", "confirmed"), ("cancel-watch", "unverified")):
        with session(binary, mode) as c:
            (button,) = c.result("find_elements", {"window": TARGET, "name": "Send"})["elements"]
            key = c.send("invoke_element", {"window": TARGET, "action": "invoke", "element_id": button["id"]})
            pipe = c.p.stderr
            assert select.select([pipe], [], [], 5)[0] and pipe.readline() == b"mock-action-pending\n"
            assert c.result("cancel", {"id": key})["cancelled"]
            answer = c.reply(key)
            assert answer["ok"] and answer["result"]["delivery"]["verified"] == expected, answer


def action_errors(binary):
    for mode, code, error in (
        ("uia-read-only", "permission_denied", "SetValue failed: Read only (0x80070005)"),
        ("uia-pattern", "internal", "ValuePattern unavailable: Missing (0x80004002)"),
        ("atspi-error", "internal", "AT-SPI set text: offline"),
    ):
        with session(binary, mode) as c:
            data = {"window": TARGET}
            (edit,) = c.result("find_elements", {**data, "role": "edit"})["elements"]
            reply = c.request("set_element_value", {**data, "element_id": edit["id"], "value": "new"})
            assert reply == {"id": c.identity, "ok": False, "code": code, "error": error}, reply
    with session(binary, "number-only") as c:
        (edit,) = c.result("find_elements", {"window": TARGET, "role": "edit"})["elements"]
        reply = c.result("set_element_value", {"window": TARGET, "element_id": edit["id"], "value": "0x10"})
        assert reply["refused"]["code"] == "capability_unavailable"
        assert "non-numeric value assignment" in reply["refused"]["reason"]
    with session(binary, "uia-error") as c:
        (button,) = c.result("find_elements", {"window": TARGET, "role": "button"})["elements"]
        reply = c.result("invoke_element", {"window": TARGET, "element_id": button["id"]})
        assert reply["refused"] == {
            "code": "element_action_unsupported",
            "reason": "UI Automation could not perform Invoke: Unavailable (0x80004005)",
            "hint": "Refresh the accessibility tree and check the element's actions, or use a coordinate click.",
        }


def test(binary):
    elements(binary)
    action_errors(binary)
    lanes(binary)
    if platform.system() == "Darwin":
        observations(binary)
        cancel_observation(binary)
        page_polling(binary)
        import guard_cases

        guard_cases.guard_lifetime(binary)
        guard_cases.unexpected_unlock(binary)
        guard_cases.limits(binary)
        guard_cases.persistent_pause(binary)


if __name__ == "__main__":
    import sys

    if not __debug__:
        sys.exit("assertions are required")
    target = Path(sys.argv[1]).absolute() / ("mock" + SUFFIX)
    build(target)
    test(target)
    print("mock host, focus, cancellation, tree and applicable guard scenarios passed")
