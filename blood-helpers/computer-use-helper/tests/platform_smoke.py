"""Hosted-only background event tests against a window owned by this run."""

import os
import platform
import shlex
import subprocess as sp
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

import rust_suite
from mock_host import Client

ROOT = Path(__file__).resolve().parent
WIN = platform.system() == "Windows"


def linux_session(work, env):
    flags = sp.check_output(["pkg-config", "--cflags", "--libs", "gio-2.0", "json-c"], text=True)
    test = work / "session"
    sources = [
        "tests/linux/session.c",
        "backend/linux/atspi/tree.c",
        "backend/linux/portal/token.c",
        "backend/linux/portal/input.c",
        "backend/linux/portal/request.c",
        "host/tokens.c",
        "elements/tree.c",
    ]
    sp.run(
        [
            "cc",
            "-std=c11",
            "-D_GNU_SOURCE",
            "-Wall",
            "-Wextra",
            "-Werror",
            *(ROOT.parent / source for source in sources),
            *shlex.split(flags),
            "-lm",
            "-o",
            test,
        ],
        cwd=work,
        check=True,
    )
    sp.run([test], env=env, cwd=work, timeout=5, check=True)


@contextmanager
def isolated_platform(work):
    env = dict(os.environ, HOME=str(work), USERPROFILE=str(work), PORACODE_BASE_DIR=str(work))
    if WIN:
        program = work / "desktop-fixture.exe"
        sp.run(
            [
                "cl",
                "/nologo",
                "/W3",
                "/WX",
                str(ROOT / "windows/window.c"),
                "user32.lib",
                "gdi32.lib",
                "/Fe" + str(program),
            ],
            cwd=work,
            check=True,
        )
        yield program, env
        return
    program = work / "desktop-fixture"
    sp.run(
        [
            "cc",
            "-Wall",
            "-Wextra",
            "-Werror",
            str(ROOT / "linux/window.c"),
            "-lX11",
            "-lXcomposite",
            "-lXfixes",
            "-o",
            str(program),
        ],
        cwd=work,
        check=True,
    )
    env.pop("DBUS_SESSION_BUS_ADDRESS", None)
    env.pop("XDG_RUNTIME_DIR", None)
    env.pop("XAUTHORITY", None)
    env.pop("DISPLAY", None)
    linux_session(work, env)
    with sp.Popen(
        [
            "Xvfb",
            "-displayfd",
            "1",
            "-screen",
            "0",
            "1024x768x24",
            "-nolisten",
            "tcp",
            "+extension",
            "Composite",
        ],
        stdout=sp.PIPE,
        cwd=work,
        env=env,
    ) as server:
        try:
            display = int(server.stdout.readline())
            env.update(DISPLAY=f":{display}", WAYLAND_DISPLAY="isolated-xwayland", CU_XVFB_ISOLATED="1")
            yield program, env
        finally:
            server.terminate()
            server.wait(timeout=5)


def exercise(program, env, image):
    with sp.Popen([program], stdin=sp.PIPE, stdout=sp.PIPE, env=env) as window:
        try:
            target, other, overlay = map(int, window.stdout.readline().split())
            with sp.Popen([image], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, env=env) as helper:
                try:
                    c = Client(helper)
                    hello = c.result("hello", {"protocolVersion": 4})
                    assert hello["capabilities"]["backgroundPointer"]
                    rows = {w["id"]: w for w in c.result("list_windows")}
                    assert target in rows and other in rows and overlay not in rows
                    if WIN:
                        assert rows[target]["pid"] == window.pid
                    else:
                        assert rows[target]["source"] == "x11" and hello["displayServer"] == "wayland"
                    data = {"window": rows[target]}
                    assert c.result("get_window", data)["id"] == target
                    state = c.result("get_window_state", {**data, "format": "png"})
                    capture = state["screenshots"][0]
                    assert capture["width"] == 240 and capture["height"] == 160
                    assert capture["captureMethod"] in (
                        ("print_window", "windows_graphics_capture") if WIN else ("x_composite",)
                    )
                    click = c.result("click", {**data, "x": 30, "y": 40})
                    assert click["delivery"]["delivered"] == "background"
                    assert click["delivery"]["route"] == ("message" if WIN else "event")
                    key = c.result("press_key", {**data, "key": "a"})
                    assert key["delivery"]["delivered"] == "background"

                    def expect(presses, x, y, buttons):
                        until = time.monotonic() + 2
                        while True:
                            window.stdin.write(b"?")
                            window.stdin.flush()
                            observed = list(map(int, window.stdout.readline().split()))
                            if observed == [presses, 1, x, y, 1, buttons]:
                                return
                            assert time.monotonic() < until, observed
                            time.sleep(0.02)

                    expect(1, 30, 40, 0)
                    drag = c.result(
                        "drag", {**data, "from_x": 30, "from_y": 40, "to_x": 140, "to_y": 20, "steps": 4}
                    )
                    assert drag["delivery"]["delivered"] == "background"
                    # Win32 starts a drag with MK_LBUTTON in the down message.
                    expect(2, 140, 20, 1 if WIN else 0)
                    if not WIN:
                        wheel = c.result(
                            "scroll", {**data, "x": 20, "y": 30, "scrollX": 120.25, "scrollY": -0.25}
                        )
                        assert wheel["delivery"]["delivered"] == "background"
                        # X11 emits a detent for each started 120-unit interval, vertical first.
                        expect(5, 20, 30, 477)
                    response = c.result("click", {"window": rows[other], "x": 30, "y": 40})
                    if WIN:
                        assert "chromium_synthetic_input_may_be_ignored" in response["delivery"]["notes"]
                        assert (
                            c.result("press_key", {**data, "key": "control+a"})["refused"]["code"]
                            == "background_unavailable"
                        )
                        from windows_session import controls

                        native_failure = controls(window, c, rows[target], rows[other])
                    else:
                        assert response["refused"]["code"] == "background_unavailable"
                        # The fixture has no executable bits and cannot launch an app.
                        blocked = program.parent / "non-executable"
                        blocked.write_bytes(b"")
                        blocked.chmod(0o600)
                        error = c.request("launch_app", {"app": str(blocked)})
                        assert not error["ok"] and error["code"] == "internal", error
                        native_failure = error["error"]
                        assert native_failure == f"Failed to launch {blocked}: Permission denied (os error 13)"
                    assert c.result("shutdown") == {"shuttingDown": True}
                    helper.stdin.close()
                    assert helper.wait(timeout=5) == 0
                    return capture["captureMethod"], click["delivery"]["route"], native_failure
                finally:
                    if helper.poll() is None:
                        helper.kill()
                        helper.wait(timeout=5)
        finally:
            window.stdin.close()
            try:
                window.wait(timeout=5)
            except sp.TimeoutExpired:
                window.kill()
                window.wait()
                raise


def compare(images, reference=None):
    if not __debug__ or not rust_suite.hosted():
        sys.exit("requires a disposable GitHub-hosted runner")
    if len(images) != 2 or platform.system() not in ("Linux", "Windows"):
        sys.exit("expected the Rust and Blood helper paths")
    with (
        tempfile.TemporaryDirectory(prefix="cu-display-") as directory,
        isolated_platform(Path(directory)) as pair,
    ):
        result = [exercise(*pair, image) for image in images]
        assert result[0] == result[1], result
        print("matched background clicks, drag coordinates, keyboard, capture, overlay exclusion and focus")
        if reference:
            return rust_suite.run(reference, pair[1], directory, smoke=True)
    return []


if __name__ == "__main__":
    compare(sys.argv[1:])
