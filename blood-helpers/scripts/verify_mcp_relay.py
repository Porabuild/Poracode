"""Differential MCP relay fixtures on isolated stdio and loopback transports."""
from __future__ import annotations

import base64
import contextlib
import json
import os
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

import hostd
import rpc
from lab import (ROOT, WINDOWS, alive, compact, finish_input, helper_pid,
                 identical, line, require, running, sandbox, write_all)

STDIO = "PORACODE_MCP_STDIO_CONFIG"
HTTP = "PORACODE_MCP_HTTP_RELAY_CONFIG"
FILTER = "PORACODE_MCP_FILTER_CONFIG"
V3 = FILTER + "_V3"
ENVIRONMENT = {"runtime": "host", "projectScoped": False}
LATEST = "2025-11-25"
SUPPORTED = [LATEST, "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]
MOCK = str(ROOT / "scripts/fixtures/mcp_stdio.py")


def encode(value, padded=False):
    data = base64.urlsafe_b64encode(compact(value)).decode()
    return data if padded else data.rstrip("=")


def stdio(mode, *args, **opts):
    return dict(type="stdio", command=sys.executable, args=[MOCK, mode, *args], **opts)


def server(transport, timeout=6000):
    return dict(id="fixture-id", name="fixture.MCP", transport=transport, timeoutMs=timeout)


def payload(transport, timeout=6000):
    return {"server": server(transport, timeout), "environment": ENVIRONMENT}


def oneshot(binary, root, env, flags=(), stdin=b"", **extra):
    result = sp.run([binary, *flags], input=stdin, env={**env, **extra}, cwd=root,
                    capture_output=True, timeout=15)
    return result.returncode, result.stdout, result.stderr


def probe(binary, root, env, value):
    body = value if isinstance(value, bytes) else compact(value)
    with running([binary, "--probe"], root, env) as child:
        try:
            stdout, stderr = child.communicate(body, timeout=15)
        except BrokenPipeError:
            child.stdin = None
            stdout, stderr = child.communicate(timeout=10)
        require(child.returncode == 0, f"probe returned {child.returncode}: {stderr[:190]!r}")
    require(b"PRIVATE_TOKEN" not in stdout + stderr and not stderr, "sensitive or unexpected probe output")
    require(not stdout.endswith(b"\n"), "probe must emit exactly one unframed JSON value")
    result = json.loads(stdout)
    return normalize_result(result)


def normalize_result(value):
    latency = value.pop("latencyMs")
    require(type(latency) is int and latency >= 0, "missing probe latency")
    require(value["status"] in ("available", "auth-required", "unavailable"), "invalid probe result")
    require(value["toolCount"] == len(value.get("tools", [])), "incorrect tool count")
    return value


def check_config(pair, root, env):
    srv = server(stdio("env"))
    relay = dict(version=1, url="http://127.0.0.1:9", headers={}, disabledTools=[], timeoutMs=100)
    outer = dict(version=3, server=srv, disabledTools=[])
    invalid = [
        ({}, []), ({HTTP: "*"}, []), ({STDIO: "not-an-envelope"}, []),
        ({FILTER: "a"}, []), ({V3: encode(None)}, []), ({HTTP: encode([])}, []),
        ({V3: "invalid", FILTER: encode(outer), STDIO: encode({"version": 1, "server": srv})}, []),
        ({HTTP: "invalid", STDIO: "invalid"}, []), ({STDIO: encode({"version": 2})}, []),
        ({HTTP: encode(relay)}, ["--launch-unknown"]), ({}, ["--launch-file"]),
        ({}, ["--hello", "--launch-file", "relative"]), ({}, ["--launch-file", "relative"]),
        ({}, ["--launch-file", root]), ({}, ["--launch-file", root / "no-file"]),
        ({}, ["--unknown"]), ({STDIO: "invalid"}, ["--probe", "--hello"]),
    ]
    for field, variants in {
        "version": [None, 2, "1"], "url": ["", "http://", "ftp://foo", "a", "http://a b"],
        "headers": [[], {"a": 42}, None], "timeoutMs": [0, -1, 0.9, 2**53, True],
        "disabledTools": ["invalid", None],
    }.items():
        invalid.extend(({HTTP: encode({**relay, field: v})}, []) for v in variants)
    for version in [1, 2, 3]:
        key = FILTER + f"_V{version}"
        invalid.append(({key: encode({**outer, "version": version + 1})}, []))
        for bad in [{"maxSchemaDepth": 0}, {"isolateConnectionFailures": 1}, {"schemaOnly": 1},
                    {"omitInvalidSchemaPatterns": []}, {"disabledTools": None}, {"server": {}},
                    {"schemaOnly": True, "disabledTools": ["echo"]},
                    {"schemaOnly": True, "isolateConnectionFailures": True}]:
            invalid.append(({key: encode({**outer, "version": version, **bad})}, []))
    for extra, flags in invalid:
        result = pair.compare("config.invalid", lambda b: oneshot(b, root, env, flags, **extra))
        require(result[0] == (0 if flags == ["--probe", "--hello"] else 1), f"unexpected config exit {flags}")
    launch = root / "scoped"
    for blob in [b"not base64", b"\xff", b"Z" * 1048577, encode(relay).encode(),
                 encode({**relay, "kind": "other"}).encode(),
                 encode({**relay, "kind": "httpRelay", "extra": 1}).encode(),
                 encode({**relay, "kind": "httpRelay", "disabledTools": [5]}).encode(),
                 encode({**outer, "version": 2}).encode()]:
        launch.write_bytes(blob)
        code, out, err = pair.compare("config.scoped", lambda b: oneshot(
            b, root, env, ["--launch-file", launch], **{HTTP: encode(relay)}))
        require(code == 1 and not out and b"Invalid MCP launch configuration" in err, "scoped fallback")
    if not WINDOWS:
        with tempfile.TemporaryDirectory() as external:
            parent = Path(external).resolve()
            require(not parent.is_relative_to(ROOT.parent), "linked test would be inside checkout")
            child = parent / "dir"
            child.mkdir()
            (child / "scoped").write_text(encode({"version": 1, "server": srv}))
            (parent / "link").symlink_to(child)
            (parent / "file").symlink_to(child / "scoped")
            os.mkfifo(parent / "fifo")
            for path in [parent / "file", parent / "link/scoped", parent / "fifo"]:
                result = pair.compare("config.linked", lambda b: oneshot(b, root, env, ["--launch-file", path]))
                require(result[0] == 1, "unsafe scoped launch accepted")


def check_launcher(pair, root, env):
    cwd = root / "launch-cwd"
    cwd.mkdir()
    entries = {"CUSTOM_FIXTURE": "π", "PORACODE_PI_MCP": "private",
               "PORACODE_PI_MCP_FILE": "private", STDIO: "private"}
    args = ["a b", "a&b", "trailing\\", "🙂", "", 'quote"here']
    cfg = {"version": 1, "server": server(stdio("env", *args, cwd=str(cwd), env=entries))}
    for padded in [True, False]:
        code, out, err = pair.compare("launcher.stdio", lambda b: oneshot(
            b, root, env, **{STDIO: encode(cfg, padded)}))
        identical("launcher env", (17, {"cwd": cwd.name, "vars": {"CUSTOM_FIXTURE": "π"}, "args": args}, b""),
                  (code, json.loads(out), err))
    launch = root / "launch"
    launch.write_text(encode(cfg))
    result = pair.compare("launcher.scoped", lambda b: oneshot(
        b, root, env, ["--launch-file", launch], **{STDIO: "bad", V3: "outer"}))
    require(result[0] == 17 and json.loads(result[1])["vars"][V3] == "outer", "wrong envelope priority")
    bad = {"version": 1, "server": server(dict(type="stdio", command=str(root / "absent")))}
    result = pair.compare("launcher.missing", lambda b: oneshot(b, root, env, **{STDIO: encode(bad)}))
    require(result[0] == 1 and b"could not start" in result[2], "missing command not reported")


def check_probes(pair, root, env):
    for mode in [*SUPPORTED, "empty", "2026-03-15", "cycle", "invalid", "sanitize",
                 "auth", "malformed", "hang", "close"]:
        info = payload(stdio(mode), 250 if mode == "hang" else 6000)
        result = pair.compare("probe." + (mode if mode not in SUPPORTED else "versions"),
                              lambda b: probe(b, root, env, info))
        if mode in SUPPORTED:
            identical("discovered tools", ["echo", "private", "disabled", "公開"], result["tools"])
    missing = payload({"type": "stdio", "command": str(root / "missing")})
    result = pair.compare("probe.missing", lambda b: probe(b, root, env, missing))
    identical("missing command", "command-not-found", result["error"]["code"])
    template = payload(stdio("empty"))
    invalid = [b"", b"\xff", b"{bad", b" " * (2097152 + 1), {}, {"environment": ENVIRONMENT}]
    for key, value in [("id", ""), ("id", 1), ("enabled", "true"), ("timeoutMs", 2**53),
                       ("timeoutMs", 3.2), ("timeoutMs", 0), ("timeoutMs", None), ("description", None),
                       ("disabledTools", [""]), *[("name", name) for name in
                        ["Chrome", "poracode", "Browser", "CrossAgents", "computer_use", ".tool", "☃"]]]:
        invalid.append({**template, "server": {**template["server"], key: value}})
    for attr in [{"cwd": ""}, {"args": None}, {"env": None}, {"command": ""}, {"type": "other"}]:
        invalid.append(payload({**stdio("empty"), **attr}))
    for url in ["file:///tmp", "http://a/#fragment", "https://user:pass@127.0.0.1/", "http://a b"]:
        invalid.append(payload({"type": "sse", "url": url}))
    for value in invalid:
        result = pair.compare("probe.invalid-config", lambda b: probe(b, root, env, value))
        identical("invalid-config", "invalid-config", result["error"]["code"])


def network(mock, kind="http"):
    return {"type": kind, "url": mock.url, "headers": {"X-Test": "hello", "Authorization": "Bearer PRIVATE_TOKEN"}}


def check_network(pair, root, env):
    from mcp_http import fixture
    for kind, mode in [("http", "normal"), ("http", "streamable"), ("sse", "normal"), ("sse", "inline"),
                       ("http", "forbidden"), ("http", "oauth"), ("http", "bearer"), ("sse", "basic"),
                       ("sse", "auth"), ("http", "failure"), ("http", "interim")]:
        def exercise(binary):
            with fixture(mode) as mock:
                result = probe(binary, root, env, payload(network(mock, kind)))
                return result, mock.calls
        result, calls = pair.compare("probe." + kind + "." + mode, exercise)
        if mode in ("normal", "streamable", "inline", "interim"):
            identical("probe tool names", ["echo", "blocked", "app", "invalid", "second"], result["tools"])
            if kind == "http":
                require(calls[-1][0] == "DELETE", "probe did not release its session")
                identical("session termination headers", "disposable", calls[-1][2]["mcp-session-id"])
                if mode == "interim":
                    require(all(headers["mcp-session-id"] == "disposable" for _, _, headers, _ in calls[1:]),
                            "incomplete final response headers or interim session retained")
            else:
                require(calls[0][:2] == ("GET", "/mcp") and calls[-1][1] == "/post", "wrong SSE endpoints")
        elif mode in ("oauth", "basic", "bearer", "auth"):
            scheme = {"basic": "other", "auth": "unknown"}.get(mode, mode)
            identical("probe auth classification", scheme, result["error"]["authScheme"])
        else:
            identical("failure class", "connection-failed", result["error"]["code"])
    with fixture() as foreign:
        def cross_origin(binary):
            with fixture() as own:
                own.endpoint = foreign.url
                result = probe(binary, root, env, payload(network(own, "sse"), 400))
                return result, own.calls
        result, _ = pair.compare("probe.sse.cross-origin", cross_origin)
        require(not foreign.calls and result["status"] == "unavailable", "credential-bearing POST escaped origin")


def check_tls(pair, root, env):
    from mcp_http import fixture
    from tls_fixture import certificates
    from mcp_recovery import tls_sessions
    with certificates() as pki:
        tls_sessions(pair, root, env, pki)
        for kind, cert, variable in [("http", "local", "SSL_CERT_FILE"), ("sse", "local", "NODE_EXTRA_CA_CERTS"),
                                     ("http", "mismatch", "SSL_CERT_FILE"), ("http", "local", ""),
                                     ("sse", "mismatch", "NODE_EXTRA_CA_CERTS"), ("sse", "local", "")]:
            def exercise(binary):
                extra = {variable: str(pki / "ca.pem")} if variable else {}
                with fixture(pki=pki, certificate=cert) as mock:
                    result = probe(binary, root, env | extra, payload(network(mock, kind)))
                    return result, mock.calls
            trusted = cert == "local" and bool(variable)
            label = "trusted" if trusted else ("wrong-name" if variable else "untrusted")
            result, calls = pair.compare(f"tls.{kind}.{label}", exercise)
            if trusted:
                require(result["status"] == "available" and calls, "private CA was not accepted")
            else:
                require(result["status"] == "unavailable" and not calls, "sent credentials without certificate validation")


def message(method, ident=None, params=None):
    value = {"jsonrpc": "2.0", "method": method}
    if ident is not None:
        value["id"] = ident
    if params is not None:
        value["params"] = params
    return value


def send(child, data, sized=False, fragments=False):
    body = data if isinstance(data, bytes) else compact(data)
    if sized:
        frame = f"Content-Length: {len(body)}\r\n\r\n".encode() + body
    else:
        frame = body + b"\n"
    if fragments:
        for start in range(0, len(frame), 9):
            write_all(child.stdin, frame[start:start + 9])
    else:
        write_all(child.stdin, frame)


def receive(child, sized=False, raw=False, timeout=10):
    head = line(child.stdout, timeout)
    require(head, "MCP child disappeared")
    if sized:
        require(head.startswith(b"Content-Length: ") and head.endswith(b"\r\n"), "missing length header")
        size = int(head.split(b":", 1)[1])
        identical("frame boundary", b"\r\n", line(child.stdout))
        data = bytearray()
        while len(data) < size:
            chunk = child.stdout.read(size - len(data))
            require(chunk, "truncated frame")
            data.extend(chunk)
        head = bytes(data)
    else:
        require(head.endswith(b"\n"), "missing newline")
    return head if raw else json.loads(head)


def finish(child, expected=0, timeout=10):
    out, err = finish_input(child, timeout)
    require(child.returncode == expected, f"MCP exit {child.returncode}: {err[:250]!r}")
    require(b"PRIVATE_TOKEN" not in err, "error printed credentials")
    return child.returncode, out, err


def relay(mock, timeout=5000):
    return {"version": 1, "url": mock.url, "headers": network(mock)["headers"],
            "timeoutMs": timeout, "disabledTools": ["blocked"]}


def check_relay(pair, root, env):
    from mcp_http import fixture
    def exercise(binary):
        with fixture() as mock:
            settings = {HTTP: encode(relay(mock)), "HTTP_PROXY": "http://127.0.0.1:9", "NO_PROXY": ""}
            with running([binary], root, env | settings) as child:
                child.stdin.write(b"  \r\n[]\r\n{bad\nnull\n")
                send(child, message("initialize", 1, {"protocolVersion": LATEST}))
                replies = [receive(child)]
                for method, ident, args in [("tools/list", 2, {}), ("tools/call", "blocked", {"name": "blocked"}),
                                              ("tools/call", "echo", {"name": "echo"}), ("raw", "π", {}),
                                              ("batch", 3, {"ok": True}), ("stream", 4, {}),
                                              ("empty", 5, {}), ("fail", 6, {}), ("malformed", 7, {}), ("null", 8, {})]:
                    send(child, message(method, ident, args))
                    replies.append(receive(child, raw=method == "raw"))
                    if method == "batch":
                        replies.append(receive(child))
                send(child, b'{"jsonrpc":"2.0","id":1.2300,"method":"tools/call","params":{"name":"blocked"}}')
                replies.append(receive(child, raw=True))
                send(child, message("live", 9, {"stream": True}))
                replies.append(receive(child, timeout=4))
                mock.release.set()
                exit_result = finish(child)
            return replies, exit_result, mock.calls
    replies, status, calls = pair.compare("relay.http", exercise)
    identical("filtered tools", ["echo"], [tool["name"] for tool in replies[1]["result"]["tools"]])
    require(b'"id":1.2300' in replies[-2] and replies[-1]["result"]["stream"], "raw id or streaming body lost")
    require(b"1.2300" in replies[4] and b"\\u0041" in replies[4], "raw JSON reserialized")
    require(status == (0, b"", b"") and calls[-1][0] == "DELETE", "missing session cleanup")
    require(not any(item[3] and item[3].get("params", {}).get("name") == "blocked" for item in calls),
            "disabled call escaped")
    for item in calls[1:]:
        require(item[2]["mcp-session-id"] == "disposable" and item[2]["mcp-protocol-version"] == LATEST,
                "missing negotiated session headers")
    for mode in ("timeout", "cancel", "duplicate", "initialize"):
        def pending(binary):
            with fixture("hold" if mode == "initialize" else "normal") as mock:
                opts = {HTTP: encode(relay(mock, 200 if mode == "timeout" else 6000))}
                with running([binary], root, env | opts) as child:
                    method = "initialize" if mode == "initialize" else "pause"
                    send(child, message(method, 10, {}))
                    require(mock.entered.wait(5), "missing initial request")
                    replies = []
                    if mode == "timeout":
                        replies.append(receive(child))
                    if mode in ("initialize", "cancel"):
                        send(child, message("notifications/cancelled", params={"requestId": 10}))
                    if mode != "duplicate" and mode != "initialize":
                        limit = time.monotonic() + 3
                        while len(mock.calls) < 2 and time.monotonic() < limit:
                            time.sleep(0.01)
                        require(len(mock.calls) == 2, "cancellation not forwarded")
                    send(child, message("ping", 10 if mode == "duplicate" else 11, {"fresh": True}))
                    replies.append(receive(child))
                    mock.release.set()
                    send(child, message("ping", 12))
                    replies.append(receive(child))
                    status = finish(child)
                return replies, status, mock.calls
        replies, status, calls = pair.compare("relay." + mode, pending)
        require(status == (0, b"", b"") and replies[-1]["id"] == 12, "late or spurious reply")
        if mode == "timeout":
            identical("timeout error", -32001, replies[0]["error"]["code"])
    for value, name in [(b"\x80", "invalid"), (b"a", "ascii")]:
        def oversized(binary):
            with fixture() as mock:
                with running([binary], root, env | {HTTP: encode(relay(mock))}) as child:
                    chunk = value * 65536
                    for _ in range(161):
                        child.stdin.write(chunk)
                    require(child.wait(timeout=10) == 0, "oversize did not close the relay")
                    return child.returncode, child.stdout.read(), child.stderr.read(), mock.calls
        pair.compare("relay.cap." + name, oversized)


def proxy_config(transport, schema=False, version=3, isolate=False, **extra):
    options = dict(server=server(transport), disabledTools=[] if schema else ["blocked", "disabled"],
                   schemaOnly=schema, omitInvalidSchemaPatterns=True, isolateConnectionFailures=isolate, **extra)
    if version:
        options["version"] = version
    return options


@contextlib.contextmanager
def proxy(binary, root, env, cfg, scoped=False):
    key = FILTER + ("_V" + str(cfg["version"]) if "version" in cfg else "")
    if scoped:
        path = root / "outer-config"
        path.write_text(encode(cfg))
        argv = [binary, "--launch-file", path]
        overrides = {V3: "invalid"}
    else:
        argv = [binary]
        overrides = {key: encode(cfg)}
    with running(argv, root, {**env, **overrides}) as child:
        yield child


def ask(child, method, ident, params=None, *, sized=False):
    send(child, message(method, ident, params), sized, fragments=sized)
    data = receive(child, sized)
    identical("RPC id", ident, data["id"])
    return data


def check_stdio_proxy(pair, root, env):
    inherited = dict(env, CUSTOM_AMBIENT="private", CUSTOM_SHELL="() { echo hello; }",
                     PORACODE_PI_MCP="private", ELECTRON_RUN_AS_NODE="1")
    transport = stdio("normal", env={"CUSTOM_FIXTURE": "explicit", "ELECTRON_RUN_AS_NODE": "nested"})
    for schema, version in [(False, 0), (False, 1), (False, 2), (False, 3), (True, 2), (True, 3)]:
        def exercise(binary):
            cfg = proxy_config(transport, schema, version)
            with proxy(binary, root, inherited, cfg, scoped=(version == 3)) as child:
                init = ask(child, "initialize", "hello", {"protocolVersion": "2025-03-26"}, sized=schema)
                send(child, message("notifications/initialized"), schema)
                listing = ask(child, "tools/list", 2, {}, sized=schema)
                call = ask(child, "tools/call", "x", {"name": "echo"}, sized=schema)
                extra = []
                if schema:
                    extra.append(ask(child, "resources/list", 3, {"pattern": "[", "nested": [1, 2]}))
                    extra.append(ask(child, "resources/list", 4, {"blob": "收🌍" * 32769}, sized=False))
                else:
                    for idx, args in enumerate([{"name": "disabled"}, {"name": "private"}, {}, None]):
                        extra.append(ask(child, "tools/call", idx + 3, args))
                    extra.append(ask(child, "nosuch", 7))
                    extra.append(ask(child, "ping", 8))
                return init, listing, call, extra, finish(child)
        init, listing, call, extra, _ = pair.compare(
            f"proxy.{'schema' if schema else 'filter'}.v{version}", exercise)
        expected = ["echo"] if schema else ["echo", "公開"]
        identical("visible tools", expected, [item["name"] for item in listing["result"]["tools"]])
        properties = listing["result"]["tools"][0]["inputSchema"]["properties"]
        require("pattern" not in properties["value"] and properties["ok"]["pattern"] == "[a-z]+",
                "pattern normalization changed the wrong keyword")
        expected_vars = {"ELECTRON_RUN_AS_NODE": "nested",
                         "CUSTOM_AMBIENT" if schema else "CUSTOM_FIXTURE": "private" if schema else "explicit"}
        identical("filtered environment", expected_vars, call["result"]["environment"]["vars"])
        if schema:
            identical("non-schema replies", "[", extra[0]["result"]["untouched"]["pattern"])
        else:
            require(extra[0]["result"]["isError"] and extra[1]["result"]["isError"], "disabled or hidden tool ran")
            identical("negotiated initialize", "2025-03-26", init["result"]["protocolVersion"])
            identical("filter RPC error codes", [-32602, -32602, -32601],
                      [row["error"]["code"] for row in extra[2:5]])
    for mode in ("bad-frame", "unsupported", "missing", "closed"):
        def disconnected(binary):
            upstream = stdio("2026-03-26" if mode == "unsupported" else "normal")
            if mode == "missing":
                upstream = {"type": "stdio", "command": str(root / "absent")}
            if mode == "closed":
                upstream = stdio("close")
            schema = mode in ("bad-frame", "unsupported")
            cfg = proxy_config(upstream, schema, isolate=not schema)
            with proxy(binary, root, env, cfg) as child:
                if mode == "bad-frame":
                    child.stdin.write(b"Content-Length: -1\r\n\r\n")
                    require(child.wait(timeout=5) == 0, "invalid framing kept running")
                elif mode == "unsupported":
                    send(child, message("initialize", 1, {}))
                    require(child.wait(timeout=5) == 0, "unsupported upstream was retained")
                elif not schema:
                    init = ask(child, "initialize", 1, {})
                    tools = ask(child, "tools/list", 2, {})
                    call = ask(child, "tools/call", 3, {"name": "unknown"})
                    require(tools["result"]["tools"][0]["name"] == "poracode_mcp_unavailable",
                            "unavailable tool omitted")
                    return init, tools, call, finish(child)
                return finish(child)
        pair.compare("proxy." + mode, disconnected)


def check_filter(pair, root, env):
    from mcp_http import fixture
    for kind in ("http", "sse"):
        for schema in (False, True):
            def exercise(binary):
                with fixture() as mock:
                    cfg = proxy_config(network(mock, kind), schema, maxSchemaDepth=2)
                    with proxy(binary, root, env, cfg) as child:
                        init = ask(child, "initialize", 1, {"protocolVersion": "future"}, sized=schema)
                        send(child, message("notifications/initialized"), schema)
                        tools = ask(child, "tools/list", 2, {}, sized=schema)
                        result = ask(child, "tools/call", 3, {"name": "echo"}, sized=schema)
                        if not schema:
                            hidden = ask(child, "tools/call", 4, {"name": "app"})
                            require(hidden["result"]["isError"], "hidden tool ran")
                        final = finish(child)
                    return init, tools, result, final, mock.calls
            init, tools, result, final, calls = pair.compare(
                f"proxy.{kind}.{'schema' if schema else 'filter'}", exercise)
            identical("negotiated version", LATEST, init["result"]["protocolVersion"])
            require(len(tools["result"]["tools"]) == (4 if schema else 2), "unexpected number of tools")
            if kind == "http":
                require(calls[-1][0] == "DELETE", "open proxy session leaked")
    patterns = [r"^(?<word>\w+)\s+\k<word>$", r"^(?:(?<x>a)|(?<x>b))\k<x>$",
                r"\p{sc=Latin}", r"\p{gc=Nd}", r"(?i-m:a{1,2})", r"[\u{1F600}-\u{1F64F}]",
                r"\p{Basic_Emoji}", r"[\d-z]", r"\01", r"\k<absent>", r"(?=a)*", r"(a)\2", r"\-"]
    schema = {"type": "object", "$defs": {"d": {"type": "array", "items": {"type": "object"}},
                                          "a/b": {"type": "number", "pattern": "["}},
              "properties": {"x": {"$ref": "#/$defs/d"}, "b": {"$ref": "#/$defs/a~1b"},
                             "z": {"$ref": "#"}, "dyn": {"$dynamicRef": "#node"},
                             "tuple": {"items": [{"pattern": "["}, True, {"type": "string"}]},
                             **{f"case{i}": {"pattern": pat} for i, pat in enumerate(patterns)}},
              "examples": [{"pattern": "["}], "anyOf": [True, {"pattern": "["}]}
    def limit(binary):
        with fixture() as mock:
            mock.schema = schema
            with proxy(binary, root, env, proxy_config(network(mock), True, maxSchemaDepth=2)) as child:
                ask(child, "initialize", 1, {})
                result = ask(child, "tools/list", 2, {})
                return result, finish(child)
    result, _ = pair.compare("proxy.depth-patterns", limit)
    tool = result["result"]["tools"][0]
    require("Original input JSON schema" in tool["description"], "original schema lost")
    props = tool["inputSchema"]["properties"]
    identical("valid patterns", patterns[:6], [props[f"case{i}"]["pattern"] for i in range(6)])
    require(all("pattern" not in props[f"case{i}"] for i in range(6, len(patterns))), "invalid pattern survived")


def check_host(pair, root, env):
    from concurrent.futures import ThreadPoolExecutor
    from mcp_http import fixture
    def exercise(binary):
        with sandbox("mcp-owner") as (private, config), fixture("hold") as mock:
            owner = []
            config["PORACODE_MCP_RELAY_BIN"] = str(binary)
            with hostd.serve(private, config, {"mcp-relay": binary}, ("--mint-pairing-token",), owner_pids=owner) as ready:
                client = rpc.Client(ready)
                with ThreadPoolExecutor(max_workers=1) as pool:
                    work = pool.submit(client.rpc, "probeMcpServer", server=server(network(mock), 20000))
                    try:
                        if not mock.entered.wait(timeout=6):
                            raise AssertionError(f"probe missing: {work.result(timeout=3)!r}")
                        pid = helper_pid(owner[0], binary, "--probe")
                    finally:
                        mock.release.set()
                    result = normalize_result(work.result(timeout=8))
                require(result["status"] == "available" and not alive(pid), "probe did not release its child")
                local = normalize_result(client.rpc("probeMcpServer", server=server(stdio("normal"))))
                require(local["toolCount"] == 4, "stdio probe failed")
            require(not alive(owner[0]), "isolated host left running")
            return result, local, mock.calls
    pair.compare("hostd.mcp-probe", exercise)


def benchmark(binary, root, env):
    from mcp_http import fixture
    with fixture() as mock:
        value = payload(network(mock))
        start = time.perf_counter_ns()
        result = probe(binary, root, env, value)
        elapsed = (time.perf_counter_ns() - start) / 1e6
        require(result["toolCount"] == 5 and mock.calls[-1][0] == "DELETE", "incomplete probe")
        return "http_probe_ms", elapsed


def run(pair):
    from mcp_edges import windows_launch, subtree, bounds, scheduling, isolation, reverse, sequences
    from mcp_recovery import transport_recovery
    with sandbox("mcp") as (root, env):
        for check in [check_config, check_launcher, check_probes, check_network, check_tls, check_relay,
                      check_stdio_proxy, check_filter, windows_launch, subtree, bounds, scheduling, isolation, transport_recovery, reverse, sequences, check_host]:
            check(pair, root, env)
    hostd.check_slot(pair)
