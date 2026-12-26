"""MCP scheduling, subtree shutdown, size and platform boundary cases."""
from __future__ import annotations

import contextlib
import io
import json
import os
import signal
import subprocess as sp
import sys
import time
from pathlib import Path

from lab import WINDOWS, compact, identical, require, running
from mcp_http import fixture
from verify_git_helper import alive
from verify_mcp_relay import (HTTP, STDIO, ask, encode, finish, message, network, oneshot,
                              payload, probe, proxy, proxy_config, receive, relay, send, server, stdio)


def wait_for(predicate, label):
    end = time.monotonic() + 5
    while time.monotonic() < end:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError(label)


def windows_launch(pair, root, env):
    if not WINDOWS:
        return
    base = root / "shim with space"
    shim_root = base / "node_modules/.bin"
    shim_root.mkdir(parents=True)
    args = ["a=1&echo.INJECTED", "https://host/mcp?a=1&b=2", "pipe|arg", "lt<arg", "gt>arg",
            "%TEMP%", "!bang!", "^caret", 'a"b', "tick" + chr(96) + "x", "semi;comma,", "space value",
            "star*", "question?", "[brackets]", "trailing\\", "(literal)", ""]
    echo = "import json,sys; print(json.dumps(sys.argv[1:]))\n"
    command = '@echo off\r\npython "%~dp0argv.py" %*\r\n'
    entries = {"PATHEXT": ".COM;.EXE;.BAT;.CMD", "PATH": str(base) + ";" + env["PATH"]}

    def check(label, program, cwd=base):
        launch = dict(type="stdio", command=str(program), cwd=str(cwd), env=entries, args=args)
        config = encode(dict(version=1, server=server(launch)))
        def exercise(binary):
            code, out, err = oneshot(binary, root, env, **{STDIO: config})
            require(code == 0 and not err, f"{binary}: command resolution failed for {program}: {err[:250]!r}")
            return json.loads(out)
        actual = pair.compare(label, exercise)
        identical("literal argv", args, actual)

    for shim in [shim_root / "lookup.cmd", base / "ordinary.cmd", base / "ordinary.bat"]:
        (shim.parent / "argv.py").write_text(echo)
        shim.write_bytes(command.encode())
        check("win.cmd", shim)
    for name in ("script", "script.js"):
        script = base / name
        script.write_text("#! /usr/bin/env python\n" + echo)
        check("win.shebang", script)
        check("win.shebang", ".\\" + name, base.name)
    first, second = base / "first", base / "second"
    first.mkdir()
    second.mkdir()
    (first / "ordered").write_text("not executable")
    (second / "ordered.cmd").write_bytes(command.encode())
    (second / "argv.py").write_text(echo)
    entries["PATH"] = str(first) + ";" + str(second) + ";" + env["PATH"]
    check("win.pathext", "ordered")


def subtree(pair, root, env):
    def exercise(binary):
        pid_file = root / "descendant.pid"
        pid_file.unlink(missing_ok=True)
        cfg = proxy_config(stdio("grandchild", str(pid_file)), schema=True)
        pid = None
        try:
            with proxy(binary, root, env, cfg) as child:
                wait_for(lambda: pid_file.exists() and pid_file.read_text().isdigit(), "grandchild did not start")
                pid = int(pid_file.read_text())
                require(alive(pid), "fixture child is not running")
                result = finish(child)
            wait_for(lambda: not alive(pid), "child process tree survived session closure")
            return result
        finally:
            if pid is not None and alive(pid):
                if WINDOWS:
                    sp.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, timeout=5)
                else:
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(pid, signal.SIGKILL)
    pair.compare("proxy.process-group", exercise)
    if not WINDOWS:
        def forward_signal(binary):
            marker = root / "launcher"
            marker.unlink(missing_ok=True)
            cfg = encode(dict(version=1, server=server(stdio("signals", str(marker)))))
            with running([binary], root, env | {STDIO: cfg}) as child:
                wait_for(marker.is_file, "signal handler not installed")
                child.send_signal(signal.SIGTERM)
                require(child.wait(timeout=4) == 23, "did not forward SIGTERM or preserve exit code")
                return finish(child, expected=23)
        pair.compare("launcher.signal", forward_signal)


def bounds(pair, root, env):
    for method in ["oversize-json", "oversize-sse", "large-sse", "partial"]:
        def response(binary):
            with fixture() as mock, running([binary], root, env | {HTTP: encode(relay(mock, 10000))}) as child:
                child.stdout = io.BufferedReader(child.stdout, buffer_size=65536)
                send(child, message(method, 11))
                result = receive(child)
                if method.startswith("oversize"):
                    identical("rejected body", -32603, result["error"]["code"])
                elif method == "large-sse":
                    require(result["result"] == "x" * (10 * 1024 * 1024 + 1), "large SSE was truncated")
                    result = len(result["result"])
                else:
                    require(result["result"]["last"], "trailing SSE event lost")
                return result, finish(child)
        pair.compare("relay." + method, response)
    def unicode_line(binary):
        with fixture() as mock, running([binary], root, env | {HTTP: encode(relay(mock))}) as child:
            data = "😀".encode() * 3000000 + b"\x80\xc2\x20"
            send(child, data)
            output = ask(child, "ping", 42, {})
            require(output["id"] == 42, "valid astral characters counted as bytes")
            return output, finish(child)
    pair.compare("relay.cap.units", unicode_line)


def scheduling(pair, root, env):
    def gate(binary):
        with fixture("hold") as mock, running([binary], root, env | {HTTP: encode(relay(mock))}) as child:
            send(child, message("initialize", 1, {}))
            require(mock.entered.wait(timeout=4), "initialize not held")
            send(child, message("tools/call", 2, {"name": "stale"}))
            send(child, message("tools/call", 2, {"name": "new"}))
            send(child, message("tools/call", 3, {"name": "cancelled"}))
            send(child, message("notifications/cancelled", params={"requestId": 3}))
            send(child, message("tools/call", 4, {"name": "blocked"}))
            local = receive(child)
            require(local["id"] == 4 and len(mock.calls) == 1, "premature forwarding")
            mock.release.set()
            replies = [local, receive(child), receive(child)]
            wait_for(lambda: len(mock.calls) >= 3, "missing post-initialize traffic")
            end = finish(child)
            traffic = sorted((entry[3] for entry in mock.calls if entry[3]), key=compact)
            require(len(traffic) == 3, "settled request escaped gate")
            return replies, traffic, end
    pair.compare("relay.gate", gate)

    def overload(binary):
        with fixture("saturate") as mock, running([binary], root, env | {HTTP: encode(relay(mock))}) as child:
            for i in range(17):
                send(child, message("notifications/tick", params={"i": i}))
            wait_for(lambda: len(mock.calls) >= 4, "notification slots were not populated")
            immediate = ask(child, "server/discover", "a", {"fast": True})
            require(immediate["result"]["fast"] and len(mock.calls) == 5, "workers starved or quota exceeded")
            mock.release.set()
            wait_for(lambda: len(mock.calls) == 18, "notification queue stalled")
            return immediate, finish(child), sorted((call[3] for call in mock.calls), key=compact)
    pair.compare("relay.workers", overload)

    def upstream(binary):
        with fixture("notify") as mock, running([binary], root, env | {HTTP: encode(relay(mock))}) as child:
            send(child, message("notifications/tick"))
            question = receive(child)
            require(question["id"] == 4001 and question["method"] == "ping", "missing upstream request")
            send(child, dict(jsonrpc="2.0", id=4001, result={}))
            wait_for(lambda: len(mock.calls) == 2, "server reply not forwarded")
            send(child, message("notifications/cancelled", params={"requestId": "unknown"}))
            wait_for(lambda: len(mock.calls) == 3, "unknown cancellation not forwarded")
            return question, finish(child), mock.calls
    pair.compare("relay.reverse", upstream)

    def scoped(binary):
        with fixture() as mock:
            path = root / "explicit"
            config = dict(relay(mock), kind="httpRelay", disabledTools=[])
            path.write_text(encode(config))
            with running([binary, "--launch-file", path], root, env | {HTTP: "ignored"}) as child:
                send(child, message("initialize", 1, {}))
                init = receive(child)
                data = {"content": [{"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo="}]}
                result = ask(child, "echo.image", "image", data)
                identical("image payload", data, result["result"])
                return init, result, finish(child), mock.calls
    pair.compare("relay.scoped", scoped)


def isolation(pair, root, env):
    for mode in ["failure", "list-fail", "call-fail", "connect-required"]:
        def exercise(binary):
            with fixture("failure" if mode == "connect-required" else mode) as mock:
                config = proxy_config(network(mock), isolate=mode != "connect-required")
                with proxy(binary, root, env, config) as child:
                    if mode == "connect-required":
                        require(child.wait(timeout=5) == 1, "failure did not terminate")
                        return finish(child, expected=1)
                    init = ask(child, "initialize", 1, {})
                    listing = ask(child, "tools/list", 2, {})
                    call = ask(child, "tools/call", 3, {"name": "echo"})
                    require(call["result"]["isError"], "failure not isolated")
                    if mode == "call-fail":
                        later = ask(child, "tools/call", 4, {"name": "echo"})
                        require("isError" not in later["result"], "upstream poisoned by one failure")
                    else:
                        later = ask(child, "ping", 4)
                        require(listing["result"]["tools"][0]["name"] == "poracode_mcp_unavailable",
                                "diagnostic tool not exposed")
                    return init, listing, call, later, finish(child), mock.calls
        pair.compare("isolation." + mode, exercise)


def reverse(pair, root, env):
    for style in ["filter", "schema", "inline", "upstream-error"]:
        def exercise(binary):
            with fixture(style) as mock:
                schema = style == "schema"
                with proxy(binary, root, env, proxy_config(network(mock, "sse"), schema)) as child:
                    init = ask(child, "initialize", "hello", {})
                    send(child, message("notifications/initialized"))
                    tools = ask(child, "tools/list", 2, {})
                    if style in ("schema", "filter"):
                        mock.events.put(message("notifications/tools/list_changed", params={}))
                        mock.events.put(message("ping", "reverse"))
                        if schema:
                            notice = receive(child)
                            identical("list invalidation", "notifications/tools/list_changed", notice["method"])
                            question = receive(child)
                            identical("server ping", "reverse", question["id"])
                            send(child, {"jsonrpc": "2.0", "id": "reverse", "result": {}})
                        wait_for(lambda: any(d and d.get("id") == "reverse" and "result" in d
                                             for _, _, _, d in mock.calls), "ping unanswered")
                    reply = ask(child, "tools/call", 4, {"name": "echo"})
                    status = finish(child)
                    recorded = [d for _, _, _, d in mock.calls if d]
                    return init, tools, reply, status, recorded
        init, tools, reply, status, recorded = pair.compare("reverse." + style, exercise)
        if style == "upstream-error":
            identical("upstream error propagated", -32000, reply["error"]["code"])
        elif style == "filter":
            require(sum(1 for item in recorded if item.get("method") == "tools/list") == 4,
                    "invalidated cache still used")

    def unreachable(binary):
        with fixture() as mock:
            cfg = proxy_config(network(mock, "sse"), isolate=True)
        cfg["server"]["timeoutMs"] = 300
        with proxy(binary, root, env, cfg) as child:
            init = ask(child, "initialize", 1, {})
            tools = ask(child, "tools/list", 2, {})
            return init, tools, finish(child)
    pair.compare("isolation.sse", unreachable)


def sequences(pair, root, env):
    def double_initialize(binary):
        with fixture("hold-first") as mock, running([binary], root, env | {HTTP: encode(relay(mock))}) as child:
            send(child, message("initialize", 1, {}))
            require(mock.entered.wait(timeout=4), "missing first initialize")
            send(child, message("tools/list", 2))
            send(child, message("initialize", 3, {}))
            later = receive(child)
            require(later["id"] == 3 and len(mock.calls) == 2, "wrong generation released")
            mock.release.set()
            replies = [later, receive(child), receive(child)]
            return replies, finish(child), mock.calls
    pair.compare("relay.generations", double_initialize)

    def expire_init(binary):
        with fixture("hold") as mock, running([binary], root, env | {HTTP: encode(relay(mock, 250))}) as child:
            send(child, message("initialize", 11, {}))
            require(mock.entered.wait(timeout=4), "missing initialize")
            expired = receive(child)
            require(expired["error"]["code"] == -32001, "initialize not timed out")
            mock.release.set()
            output = ask(child, "ping", 12, {})
            require(len(mock.calls) == 2 and "mcp-session-id" not in mock.calls[-1][2], "late session id")
            return expired, output, finish(child), mock.calls
    pair.compare("relay.init-timeout", expire_init)

    def errors(binary):
        with fixture() as mock:
            options = {**relay(mock), "disabledTools": [False, {}, 10, "blocked"]}
            with running([binary], root, env | {HTTP: encode(options, True)}) as child:
                child.stdin.write(b'{"jsonrpc":"2.0","id":11,"method":"note"}\r\n')
                note = receive(child)
                missing = receive(child)
                require(missing["error"]["message"] == "MCP server returned no response", "missing no-response error")
                send(child, b'{"jsonrpc":"2.0","id":2.000,"method":"fail"}')
                error = receive(child, raw=True)
                require(b'"id":2.000' in error, "error lost the raw id")
                return note, missing, error, finish(child)
    pair.compare("relay.raw-errors", errors)

    def unavailable(binary):
        with fixture() as mock:
            options = relay(mock)
        with running([binary], root, env | {HTTP: encode(options)}) as child:
            error = ask(child, "initialize", 9, {})
            require(error["error"]["code"] == -32603, "wrong transport error")
            return error, finish(child)
    pair.compare("relay.refused", unavailable)
