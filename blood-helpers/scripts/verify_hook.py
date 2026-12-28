"""Compare hook mapping, bounded input, exact ingress requests and static replies."""
from __future__ import annotations

import json
import os
import random
import re
import shutil
import subprocess as sp
import time

from lab import NATIVE, NAMES, EXT, compact, identical, invoke, require, sandbox
from loopback import Peer, closed_port, status

PROVIDERS = NATIVE.parent / "src/supervisor/agents"
STDIN_LIMIT = 2 * 1024 * 1024
MASK = re.compile(rb'"ts":(\d+)')


def settings(**values):
    names = dict(url="URL", secret="SECRET", nonce="NONCE", debug="DEBUG", version="PROTOCOL_VERSION")
    result = {}
    for key, value in values.items():
        name = {"thread": "PORACODE_THREAD_ID", "agent": "PORACODE_AGENT_KIND"}.get(key)
        result[name or "PORACODE_HOOK_" + names[key]] = value
    return result


def masked(requests, started):
    result = []
    for head, body in requests:
        stamp = MASK.search(body)
        require(stamp and abs(int(stamp[1]) / 1000 - started) < 60, "envelope timestamp is not the current time")
        # The digits have a fixed width until the year 2286.
        text = MASK.sub(b'"ts":0', body)
        result.append((head, json.loads(text), text))
    return result


class Fixture:
    def __init__(self, pair, root, env):
        self.pair, self.root, self.env = pair, root, env
        self.path = root / "hook spec 中文.json"

    def forward(self, name, spec, args, payload, *, replies=(), secret="secret", peer=None, **values):
        self.path.write_bytes(spec if isinstance(spec, bytes) else compact(spec))

        def exercise(binary):
            with Peer(replies, **(peer or {})) as server:
                url = values.get("url", f"http://127.0.0.1:{server.port}/v1/agent-event")
                extra = settings(**{"thread": "thread-1", **values, "url": url, "secret": secret})
                env = self.env | {k: v for k, v in extra.items() if v is not None}
                started = time.time()
                code, out, err = invoke(binary, [*args, "--config", str(self.path)], payload, self.root, env)
                port = str(server.port).encode()
            return code, out, err.replace(port, b"PORT"), masked(server.requests, started)
        try:
            return self.pair.compare(name, exercise)
        except AssertionError as error:
            raise AssertionError(f"{name}: args={args!r} payload={payload[:300]!r} spec={str(spec)[:300]}") from error


def cli(pair):
    with sandbox("hook-cli") as (root, env):
        for args in ([], ["--hello", "Stop"], ["Stop", "--hello"], ["--unknown"], ["--config"], ["Stop", "--config"],
                     ["--config=/missing", "Stop"], ["Stop", "--config", "/nope/missing.json"], ["Stop", "extra", "--config="]):
            for debug in ("", "1"):
                pair.compare("arguments", lambda b: invoke(b, args, b"{}", root, env | settings(debug=debug)))
        # The mapping beside the image is the default.
        spec = compact(dict(agentKind="local", stdout={"*": "from-default"}))

        def beside(binary):
            folder = root / ("rust" if binary == pair.rust else "blood")
            folder.mkdir()
            image = folder / (NAMES["hook"] + EXT)
            shutil.copy2(binary, image)
            before = invoke(image, ["Stop"], b"{}", root, env)
            (folder / "hook-spec.json").write_bytes(spec)
            return before, invoke(image, ["Stop"], b"{}", root, env)
        left = pair.compare("default-spec", beside)
        identical("default mapping output", b"from-default", left[1][1])


PAYLOADS = (
    {}, {"session_id": "s1", "tool_name": "Bash", "message": "hello", "matcher": "x"},
    {"hook_event_name": "Stop", "session_id": "s9", "last_assistant_message": "done"},
    {"hook_event_name": "UserPromptSubmit", "prompt": "é" * 700, "source": "startup"},
    {"notification_type": "permission_prompt", "message": "Needs your permission", "title": "T"},
    {"notification_type": "idle_prompt", "message": "Waiting for input"},
    {"notificationType": "ToolPermission", "type": "ToolPermission", "details": {"type": "ask"}},
    {"sessionId": "alt", "toolName": "ask_user", "toolArgs": "{}", "toolInput": {"question": "?"}},
    {"tool_name": "AskUserQuestion", "tool_input": {"questions": [1, 2.50, None]}, "is_interrupt": True},
    {"tool_name": "ExitPlanMode", "error": "boom", "error_type": "rate_limit", "stop_hook_active": False},
    {"conversation_id": "c", "reason": "end_turn", "stopReason": "error", "status": "failed", "success": False},
)


def providers(fixture):
    specs = sorted(PROVIDERS.glob("*/plugin/hook-spec.json"))
    require(len(specs) >= 8, "provider mappings moved")
    delivered = 0
    for path in specs:
        raw = path.read_bytes()
        spec = json.loads(raw)
        events = {"Unknown"} | set(spec.get("stdout", {}))
        for rule in spec["rules"]:
            events.update([rule["event"]] if rule.get("event") else [], rule.get("events", []))
        # The CLI names events in its own case. The mapping can normalize them.
        for index, event in enumerate(sorted(events)):
            for shift in range(3):
                payload = PAYLOADS[(index * 3 + shift) % len(PAYLOADS)]
                result = fixture.forward("provider-specs", raw, [event], compact(payload), agent="custom" if shift == 1 else None)
                delivered += len(result[3])
    require(delivered > 60, "provider mappings delivered too few events")


def conditions(fixture):
    payload = {"a": {"b": {"c": "ΑΣ Straße İX"}}, "n": 1, "f": 1.0, "z": -0.0, "big": 18446744073709551616, "t": True,
               "no": False, "null": None, "list": [1, {"x": 1, "y": [None]}], "obj": {"y": 2, "x": 1}, "": "root", "a.b": 5}
    values = [1, 1.0, -0.0, 0.0, 1.8446744073709552e19, "x", True, False, None, [1, {"y": [None], "x": 1}], {"x": 1, "y": 2}, {}]
    checks = [{"path": p, "op": op} for p in ("", "a", "a.b", "a.b.c", "null", "t", "missing", "list.0", "a.b.c.d", "..") for op in ("exists", "truthy", "nope")]
    checks += [{"path": p, "op": "equals", "value": v} for p in ("n", "f", "z", "big", "t", "null", "list", "obj") for v in values]
    checks += [{"path": p, "op": "in", "values": values} for p in ("n", "f", "null", "list", "obj", "a", "missing")]
    checks += [{"path": "n", "op": "in", "values": v} for v in ([], None)]
    checks += [{"path": "a.b.c", "op": "includes", "value": v} for v in ("ας", "ασ", "STRASSE", "straße", "i̇x", "ix", "", "Σ", 5, None)]
    checks += [{}, {"path": "n"}, {"op": "exists"}, {"any": []}, {"all": []}, {"any": None, "path": "n", "op": "exists"}]
    yes, no = {"path": "n", "op": "exists"}, {"path": "missing", "op": "exists"}
    checks += [{"any": [no, yes]}, {"any": [no]}, {"all": [yes, yes]}, {"all": [yes, no]}, {"any": [no], "all": [yes]},
               {"all": [{"any": [no, {"all": [yes]}]}]}]
    # One request proves every branch in a group through its delivered fields.
    for index, check in enumerate(checks):
        spec = dict(agentKind="k", pluginVersion="1", rules=[dict(event="E", intent="matched", when=check), dict(event="E", intent="fallback")])
        fixture.forward("conditions", spec, ["E"], compact(payload))
        if index % 12 == 0:
            fixture.forward("conditions", spec, ["E"], b"")
    # Both sides of a comparison go through the same inexact conversion exactly once.
    rng = random.Random(43)
    for number in ["94338570904413.199071e-6", *(f"{rng.randrange(10 ** 14)}.{rng.randrange(10 ** 6):06}e{rng.randrange(-9, 9)}" for _ in range(24))]:
        spec = (b'{"agentKind":"k","pluginVersion":"1","rules":[{"event":"E","intent":"same","when":{"path":"n","op":"equals","value":%s}},'
                b'{"event":"E","intent":"listed","when":{"path":"n","op":"in","values":[%s]}},{"event":"E","intent":"other"}]}' % (number.encode(), number.encode()))
        result = fixture.forward("conditions", spec, ["E"], b'{"n":' + number.encode() + b"}")
        identical(f"{number} equals itself", "same", result[3][0][1]["intent"])


def extraction(fixture):
    numbers = ["0", "-0", "1", "1.0", "1e5", "1E16", "1e-7", "0.00001", "123456789012345678", "-9223372036854775809",
               "18446744073709551615", "18446744073709551616", "5e-324", "1.7976931348623157e308", "0.1", "1e400"]
    rng = random.Random(41)
    for _ in range(60):
        numbers.append(f"{rng.choice(['', '-'])}{rng.randrange(10 ** rng.randrange(1, 20))}.{rng.randrange(10 ** 9)}e{rng.randrange(-30, 30)}")
    kinds = [None, "string", "number", "boolean", "object", "any", "unknown"]
    fields = [dict(**{"from": "v", "to": str(kind)}, kind=kind) for kind in kinds]
    spec = dict(agentKind="k", pluginVersion="1", rules=[dict(events=["E"], intent="i")],
                extra=[*fields, {"from": "v", "to": "agentNativeEvent"}, {"from": "", "to": "whole", "kind": "any"}])
    for number in numbers:
        fixture.forward("extra-fields", spec, ["E"], b'{"v":' + number.encode() + b"}")
    for value in ("", "text", True, None, [], {}, {"b": {"a": 1}, "a": [1.0, "\u0001\u007f/\"\\\b\f\n\r\t"]}, "🎵" * 5):
        fixture.forward("extra-fields", spec, ["E"], compact({"v": value}))
    fixture.forward("extra-fields", spec, ["E"], b'{"v":{"k":1,"o":2,"k":3},"v":{"z":1,"a":2,"z":[{"q":1,"q":2}]}}')
    for limit in (0, 1, 4, 5, None):
        limited = dict(spec, extra=[{"from": "v", "to": "v", "maxLength": limit}])
        fixture.forward("extra-fields", limited, ["E"], compact({"v": "a🎵é汉z"}))
    for paths in ([], ["a"], ["none", "a.b"], ["empty", "n", "a.b"], [""]):
        fixture.forward("session-paths", dict(spec, sessionId=paths), ["E"], compact({"a": {"b": "s"}, "empty": "", "n": 1}))
    for source, normalize in ((None, None), ("name", None), ("name", "lowercase"), ("missing", "lowercase"), ("name", "upper")):
        for name in ("Stop", "ΟΔΟΣ", "", 4):
            rules = [dict(event=e, intent="as-" + e) for e in ("Stop", "stop", "οδος", "οδοσ", "E", "e")]
            fixture.forward("event-source", dict(spec, rules=rules, eventSource=source, eventNormalize=normalize), ["E"], compact({"name": name}))


def mappings(fixture):
    base = dict(agentKind="k", pluginVersion="1", rules=[dict(event="E", intent="i")], stdout={"E": "reply", "*": "any"})
    broken = [b"", b"{", b"null", b"\xff", b'"x"', b"{}", b'{"agentKind":"a","agentKind":"b"}', b'{"stdout":{"E":"a","E":"b"}}',
              b'{"unknown":1,"unknown":2,"stdout":{"E":"ok"}}', b'\xef\xbb\xbf{}']
    for key, values in {"agentKind": [None, 1], "pluginVersion": [None], "eventSource": [None, 1], "eventNormalize": [None, []],
                        "sessionId": [None, "a", [1], [None]], "stdout": [None, [], {"E": 1}, {"E": None}, {"E": ""}, {"*": "only"}],
                        "extra": [None, {}, [None], [{}], [{"from": "a"}], [{"from": "a", "to": 1}], [[]], [[{"from": "a", "to": "b"}]],
                                  [{"from": "a", "to": "b", "maxLength": 1.0}], [{"from": "a", "to": "b", "maxLength": -1}], [{"from": "a", "to": "b", "kind": 1}]],
                        "rules": [None, {}, [{}], [{"intent": 1}], [{"intent": "x", "event": None}], [{"intent": "x", "events": None}],
                                  [{"intent": "x", "events": ["E"], "debug": 1}], [{"intent": "x", "events": ["E"], "when": []}],
                                  [{"intent": "x", "events": ["E"], "when": None}], [{"intent": "x", "events": ["E"], "when": {"any": [None]}}],
                                  [{"intent": "x", "event": "E", "when": {"any": {}}}], [{"intent": "x", "event": "E", "when": {"path": 1}}]]}.items():
        broken.extend(compact(base | {key: value}) for value in values)
    for raw in broken:
        fixture.forward("mapping-shape", raw, ["E"], b"{}", debug="1")
    # A serde struct can also be an array of its fields in declaration order.
    broken = [["k", "1", None, None, ["s"], [["a", "x"], ["a", "y", "any", 3, 4]], [["E", [], "i"]], {"E": "z"}],
              ["k", "1", None, None, ["s"], [["a", "x"], ["a", "y", "any", 3]], [["E", [], "i", None, [None, None, "a", "exists"]]], {"E": "z"}],
              ["k"], ["k", "1", None, None, [], [], [["E", []]]], [None], [], ["k", "1", None, None, [], [], [], {}, 1],
              dict(base, rules=[{"intent": "i", "event": "E", "when": [[[None, None, "a", "exists"], []]]}])]
    for positional in broken:
        fixture.forward("mapping-shape", positional, ["E"], b'{"a":"1234","s":"id"}', debug="1")
    for debug in (None, "", "0", "1", "true", "false", "FALSE", " "):
        rules = [dict(event="E", intent="quiet", debug=False), dict(event="E", intent="loud", debug=True)]
        fixture.forward("debug-gate", dict(base, rules=rules), ["E"], compact({"m": "é" * 2500}), debug=debug)
    fixture.forward("debug-gate", base, ["E"], b"not json", debug="1")


def stdin(fixture):
    spec = dict(agentKind="k", pluginVersion="1", rules=[dict(event="E", intent="i")], extra=[{"from": "", "to": "all", "kind": "any"}])
    for raw in (b"", b" \n", b"{", b"[1]", b"5", b"null", b"\xff", b'{"a":"\xc3"}', b'"\\ud800"', b"{} {}", b"\xef\xbb\xbf{}",
                b" {\"a\":1}\n", "\u00a0{}".encode(), b"[" * 127 + b"]" * 127, b"[" * 128 + b"]" * 128):
        fixture.forward("stdin", spec, ["E"], raw)
    tail = b'","b":1}'
    head = b'{"a":"'
    small = dict(spec, extra=[{"from": "b", "to": "b", "kind": "any"}])
    for size in (STDIN_LIMIT - 1, STDIN_LIMIT, STDIN_LIMIT + 1, STDIN_LIMIT * 3):
        result = fixture.forward("stdin-limit", small, ["E"], head + b"x" * (size - len(head) - len(tail)) + tail)
        identical("limited payload fields", size <= STDIN_LIMIT, "b" in result[3][0][1]["extra"])


def ingress(fixture):
    spec = dict(agentKind="k", pluginVersion="1", rules=[dict(event="E", intent="i")], stdout={"E": "{}"})
    send = lambda name, **options: fixture.forward(name, spec, ["E"], b"{}", debug="1", **options)
    for code in (200, 202, 204, 299, 426):
        identical("one request for success", 1, len(send("http-status", replies=[status(code)])[3]))
    for code in (199, 300, 400, 404, 500, 503):
        identical("two requests for failure", 2, len(send("http-status", replies=[status(code)] * 2)[3]))
    identical("recovered", 2, len(send("http-retry", replies=[status(500), status(204)])[3]))
    for line in (b"", b"HTTP/1.1 204", b"invalid 204 OK\r\n", b"HTTP/2 200\r\n", b"HTTP/1.0 200\n", b"HTTP/1.1\r\n", b"\r\n",
                 b"HTTP/1.1 abc\r\n", b"HTTP/1.1 +204 x\r\n", b"HTTP/1.1 65536\r\n", b"HTTP/1.1  204\tx\r\n", b"HTTP/1.1 204 \xff\r\n",
                 b"HTTP/1.1 204 " + b"x" * 8192 + b"\r\n", b"HTTP/1.1 204 " + b"x" * 8176 + b"\r\n\n", " HTTP/1.1\u2003204\r\n".encode()):
        send("status-line", replies=[line] * 2)
    send("status-line", replies=[status(204)], peer={"chunks": True})
    started = time.monotonic()
    send("timeout", peer={"silent": 3})
    require(time.monotonic() - started < 14, "ingress deadline exceeded")
    port = closed_port()
    for url in (f"http://127.0.0.1:{port}/x", "https://127.0.0.1:1/x", "not a url", "http://", "http:///x", "http://127.0.0.1/x",
                "http://127.0.0.1:/x", "http://127.0.0.1:99999/", "http://127.0.0.1:1/a\r\nX: 1", "http://[::1]:1/x", "http://::1:1/x",
                "http://user@127.0.0.1:1/x", "http://name.invalid:80/x", "HTTP://127.0.0.1:1/", ""):
        send("url", url=url)
    for secret, nonce in ((None, None), ("", "nonce"), (None, "nonce"), ("both", "nonce"), ("bad\nline", None), ("ünï", None)):
        send("credentials", secret=secret, nonce=nonce)
    for version in ("0", "1", "999", "-1", "x", ""):
        send("protocol", version=version)
    for thread, agent in (("", ""), ("t\"\\", "é"), (None, None)):
        send("identity", thread=thread, agent=agent)
    fixture.forward("url", spec, ["E"], b"{}", peer={}, url=None)


def closed_report(fixture):
    """With debug on, a provider that closed the error stream still gets its reply and its event."""
    spec = dict(agentKind="k", pluginVersion="1", rules=[dict(event="E", intent="i")], stdout={"E": "{}"})
    fixture.path.write_bytes(compact(spec))

    def exercise(binary):
        with Peer([]) as server:
            env = fixture.env | settings(thread="t", secret="secret", debug="1", url=f"http://127.0.0.1:{server.port}/v1/agent-event")
            reader, writer = os.pipe()
            os.close(reader)
            started = time.time()
            try:
                done = sp.run([binary, "E", "--config", str(fixture.path)], input=b"{}", stdout=sp.PIPE, stderr=writer, cwd=fixture.root, env=env, timeout=20)
            finally:
                os.close(writer)
            return done.returncode, done.stdout, masked(server.requests, started)
    result = fixture.pair.compare("closed-report", exercise)
    identical("event and reply without a report", (0, b"{}", 1), (*result[:2], len(result[2])))


def benchmark(binary, root, env):
    """Forward tool events from start to exit, as an agent waits for them."""
    events = 40
    spec = PROVIDERS / "claude/plugin/hook-spec.json"
    payload = compact(dict(hook_event_name="PostToolUse", session_id="bench", tool_name="Bash",
                           tool_input={"command": "true"}, tool_response={"stdout": "line é\n" * 1000}))
    with Peer([]) as server:
        env = env | settings(thread="thread-1", secret="secret", url=f"http://127.0.0.1:{server.port}/v1/agent-event")
        start = time.perf_counter_ns()
        for _ in range(events):
            code, _, err = invoke(binary, ["PostToolUse", "--config", str(spec)], payload, root, env)
            require(code == 0 and not err, "forwarding failed")
        elapsed = (time.perf_counter_ns() - start) / 1e6
        require(len(server.requests) == events, "an event was not delivered")
    return "forward_ms", elapsed / events


def run(pair):
    cli(pair)
    with sandbox("hook") as (root, env):
        fixture = Fixture(pair, root, env)
        providers(fixture)
        conditions(fixture)
        closed_report(fixture)
        extraction(fixture)
        mappings(fixture)
        stdin(fixture)
        ingress(fixture)
