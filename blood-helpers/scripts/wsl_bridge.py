"""The loopback bridge: hook events, HTTP framing and the browser proxy.

Both arms get the same bytes on raw sockets, and complete transcripts are
compared. Only dates and port numbers are normalised.
"""
from __future__ import annotations

import concurrent.futures as futures
import contextlib
import io
import json
import os
import random
import re
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
from pathlib import Path

from lab import compact, digest, executable, identical, line, require, running, sandbox

SECRET = "synthetic-bridge-secret"
TOKEN = "synthetic-upstream-token"
AUTH = f"Authorization: Bearer {SECRET}\r\n".encode()
RESET = b"<reset>"
EVENT = dict(protocolVersion=1, agentKind="agent", pluginVersion="1", ts=1, intent="session.started", sessionId="s")


class Upstream:
    """Answers each proxied request with the script its session id names."""

    def __init__(self):
        self.listener = socket.create_server(("127.0.0.1", 0), backlog=128)
        self.port = self.listener.getsockname()[1]
        self.scripts, self.requests = {}, {}
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        with contextlib.suppress(OSError):
            while True:
                client, _ = self.listener.accept()
                threading.Thread(target=self.serve, args=(client,), daemon=True).start()

    def serve(self, client):
        with client, contextlib.suppress(OSError):
            client.settimeout(10)
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = client.recv(65536)
                if not chunk:
                    return
                data += chunk
            size = re.search(rb"content-length: (\d+)", data)
            session = re.search(rb"mcp-session-id: ([^\r]*)", data)
            name = session[1].decode("latin1") if session else ""
            script = self.scripts.get(name, [b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"])
            if script[:1] == ["early"]:
                script = script[1:]
            else:
                while size and len(data) < data.index(b"\r\n\r\n") + 4 + int(size[1]):
                    data += client.recv(1 << 20)
            self.requests[name] = data.replace(str(self.port).encode(), b"PORT")
            for part in script:
                if isinstance(part, float):
                    time.sleep(part)
                elif part == "reset":
                    client.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\1\0\0\0\0\0\0\0")
                    return
                else:
                    client.sendall(part)

    def close(self):
        self.listener.close()


class Bridge:
    def __init__(self, child, upstream=None):
        self.child, self.upstream = child, upstream
        self.lines = []
        boot = line(child.stdout)
        self.boot = json.loads(boot)
        self.port = self.boot["port"]
        self.hello = boot.replace(str(self.port).encode(), b"PORT")
        self.reader = threading.Thread(target=self.collect, daemon=True)
        self.reader.start()

    def collect(self):
        # The pipe is closed under this thread when a check fails.
        # The harness opens raw pipes, which would be read byte by byte.
        with contextlib.suppress(ValueError):
            for text in io.BufferedReader(self.child.stdout):
                self.lines.append(text)

    def talk(self, parts, finish=True, wait=15):
        """Send the parts, then return everything until the connection ends."""
        got = b""
        with socket.create_connection(("127.0.0.1", self.port), timeout=wait) as client:
            client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            try:
                for part in parts:
                    if isinstance(part, float):
                        time.sleep(part)
                    else:
                        client.sendall(part)
                if finish:
                    client.shutdown(socket.SHUT_WR)
                while chunk := client.recv(1 << 20):
                    got += chunk
            except TimeoutError:
                got += b"<open>"
            except OSError:
                with contextlib.suppress(OSError):
                    while chunk := client.recv(1 << 20):
                        got += chunk
                got += RESET
        return re.sub(rb"date: [A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT", b"date: DATE", got)


@contextlib.contextmanager
def bridges(pair, root, env, extra=None, upstream=True):
    with contextlib.ExitStack() as stack:
        arms = []
        for binary in (pair.rust, pair.blood):
            peer = Upstream() if upstream else None
            values = env | {"PORACODE_HOOK_SECRET": SECRET, "PORACODE_HOOK_PROTOCOL_VERSION": "1"}
            if peer:
                stack.callback(peer.close)
                values |= {"PORACODE_BROWSER_MCP_URL": f"http://127.0.0.1:{peer.port}", "PORACODE_BROWSER_MCP_TOKEN": TOKEN}
            arms.append(Bridge(stack.enter_context(running([binary, "--bridge-v1"], root, values | (extra or {}))), peer))
        identical("bridge boot", *(arm.hello for arm in arms))
        yield arms
        results = []
        for arm in arms:
            arm.child.stdin.close()
            arm.child.stdin = None
            code = arm.child.wait(timeout=5)
            arm.reader.join(timeout=5)
            results.append((code, arm.child.stderr.read()))
        identical("bridge exit", *results)
        require(results[0] == (0, b""), f"bridge ended with {results[0]}")


def agree(label, left, right):
    """A reset can overtake the reply before it, so then only what arrived counts."""
    if RESET in (left[-len(RESET):], right[-len(RESET):]):
        short, long = sorted((text.removesuffix(RESET) for text in (left, right)), key=len)
        left, right = short, long[:len(short)]
    identical(label, left, right)


def request(method=b"POST", path=b"/v1/agent-event", headers=AUTH, body=b"", version=b"HTTP/1.1", length=True):
    size = b"Content-Length: %d\r\n" % len(body) if length else b""
    return b"%s %s %s\r\nHost: x\r\n%s%s\r\n%s" % (method, path, version, headers, size, body)


def each(pair, arms, name, cases, workers=12, **options):
    """Run independent connections against both arms at the same time."""
    def one(case):
        label, parts = case
        parts = [parts] if isinstance(parts, bytes) else parts
        return label, *(arm.talk(parts, **options) for arm in arms)

    with futures.ThreadPoolExecutor(workers) as pool:
        for label, left, right in pool.map(one, cases):
            agree(f"bridge {name}: {str(label)[:400]}", left, right)
            pair.record(f"bridge.{name}")


def told(arms, label):
    """What the host was told, in any order: connections are concurrent."""
    count = -1
    while count != (count := sum(len(arm.lines) for arm in arms)):
        time.sleep(0.3)
    identical(f"bridge events: {label}", *(sorted(arm.lines) for arm in arms))
    count = len(arms[0].lines)
    for arm in arms:
        arm.lines = []
    return count


def envelopes(pair, root, env):
    values = [None, 0, 1, 2, -1, 0.5, 1.0, 1.5, 1e300, -0.0, 9007199254740991, 9007199254740992, 18446744073709551615, 1 << 70, "", "1", "x", "é\0", True, False, [], {}, {"a": 1}, [1]]
    bodies = [EVENT | {key: value} for key in (*EVENT, "threadId", "extra", "unknown") for value in values]
    bodies += [{key: value for key, value in EVENT.items() if key != gone} for gone in EVENT]
    bodies += [EVENT | {"intent": intent} for intent in ("session.turn_started", "session.needs_approval", "session.needs_reply", "session.turn_finished", "session.turn_errored",
               "Session.started", {"session.started": None}, {"session.started": 1}, {"session.started": None, "x": None}, {"nope": None}, ["session.started"])]
    bodies += [None, 5, "x", [], [EVENT], {}, EVENT | {"threadId": "t", "extra": {"z": [1, {"b": 1, "a": 2}], "a": 1.0, "n": 1e100}}, EVENT | {"threadId": None}, {"protocolVersion": 0}]
    texts = [compact(body) for body in bodies] + [json.dumps(body, indent=1).encode() for body in bodies[-4:]]
    whole = compact(EVENT)
    texts += [b"", b" ", b"{", whole + b" ", whole + b"x", b"\xef\xbb\xbf" + whole, whole.replace(b'"s"', b'"\xff"'), whole.replace(b'"s"', b'"\\ud800"'), whole[:-1] + b',"sessionId":null}',
              whole[:-1] + b',"sessionId":"later","ts":7}', b'{"threadId":null,' + whole[1:], whole[:-1] + b',"a":1,"a":{"c":1,"b":2}}', whole[:-1] + b',"a":1e999}', whole[:-1] + b',"a":-0,"b":1E5,"c":0.1e1}',
              whole.replace(b'"ts":1', b'"ts":9007199254740991.4'), whole.replace(b'"ts":1', b'"ts":-0'), whole.replace(b":1,", b":1.0e0,"), whole.replace(b'"intent":"session.started"', b'"intent":{"session.started":1,"session.started":null}'),
              whole[:-1] + b',"extra":{"x":"' + b"y" * (65536 - len(whole) - 17) + b'"}}', whole[:-1] + b',"extra":{"x":"' + b"y" * (65537 - len(whole) - 17) + b'"}}', b"[" * 128 + b"]" * 128, b'{"a":' * 127 + b"1" + b"}" * 127]
    rng = random.Random(41)
    for _ in range(500):
        text = bytearray(rng.choice(texts[:260])[:2000])
        for _ in range(rng.randint(1, 3)):
            if text:
                at = rng.randrange(len(text))
                text[at:at + rng.randint(0, 2)] = rng.choice([b"", b'"', b"{", b"}", b",", b":", b"0", b"null", b"e", b"\\", b" ", b"-", b".5"])
        texts.append(bytes(text))
    with bridges(pair, root, env) as arms:
        each(pair, arms, "envelopes", [(text, request(body=text)) for text in texts])
        accepted = told(arms, "envelopes")
        require(accepted > 60, f"only {accepted} events were accepted")


def framing_cases():
    good = compact(EVENT)
    ok = request(body=good)
    chunks = b"%x\r\n%s\r\n0\r\n\r\n" % (len(good), good)
    te = AUTH + b"Transfer-Encoding: chunked\r\n"

    def chunked(body, headers=te, **extra):
        return request(headers=headers, body=body, length=False, **extra)

    yield from ((f"method {method}", request(method=method, path=path, body=body)) for method in (b"GET", b"HEAD", b"PUT", b"OPTIONS", b"CONNECT", b"post", b"M-SEARCH", b"POST")
                for path in (b"/v1/agent-event", b"/", b"/mcp", b"/mcp/", b"/mcp//", b"/v1/git/exec", b"*", b"h:80", b"x") for body in (b"", b"{}"))
    targets = [b"/v1/agent-event?a=b", b"/v1/agent-event#x", b"/v1/agent-event/", b"http://h/v1/agent-event", b"http://h", b"HTTP://h/mcp", b"https://u@h:1/x?q", b"ftp://h/x", b"//x", b"/?", b"?", b"#", b"/a b", b"/\xc3\xa9",
               b"/\xff", b"/%zz", b"/{}\"", b"/^", b"/`", b"/<", b"/a?<", b"/a?\"", b"/a?`{}^", b"/a?b?c#d", b"/|\\", b"h:1:2", b"[::1]:80", b"http://[::1/x", b"http://@/x", b"http:///x", b"a" * 70 + b"://h/x", b"/" + b"a" * 9000, b"/" + b"a" * 17000,
               b"http://h%20/x", b"http://u%20@h/x", b"1:2:3:4:5:6:7:8:9:10", b"http://h?x", b"http://h#x", b"://h", b"a://", b"/\x7f", b"/\x1f", b"/\t"]
    yield from ((f"target {target[:40]}", request(path=target)) for target in targets)
    values = [b"", b" ", b"Basic x", b"Bearer", b"Bearer " + SECRET.encode() + b" ", b"Bearer  " + SECRET.encode(), b"bearer " + SECRET.encode(), b"Bearer x", b"Bearer " + SECRET.encode()[:-1], b"Bearer " + SECRET.encode() + b"\xff"]
    yield from ((f"authorization {value}", request(headers=b"authorization:" + value + b"\r\n", body=good)) for value in values)
    yield "no authorization", request(headers=b"", body=good)
    yield "two authorizations", request(headers=AUTH * 2, body=good)
    yield "tab before authorization", request(headers=AUTH.replace(b" ", b"\t ", 1).replace(b"\r", b" \t\r"), body=good)
    for value in (b"HTTP/1.0", b"HTTP/1.2", b"HTTP/2.0", b"HTTP/0.9", b"http/1.1", b"HTTP/1.1 ", b"", b"HTTP/1", b"HTTPS/1.1"):
        yield f"version {value}", request(version=value, body=good)
    for value in (b"close", b"keep-alive", b"Close, x", b"x,Keep-Alive", b"upgrade", b"close\r\nConnection: keep-alive", b"keep-alive\r\nConnection: close", b"\xff"):
        for version in (b"HTTP/1.0", b"HTTP/1.1"):
            for path in (b"/v1/agent-event", b"/none"):
                yield f"connection {value} {version}", request(headers=AUTH + b"Connection: " + value + b"\r\n", version=version, body=good, path=path) + ok
    for value in (b"5", b"05", b"+5", b"-1", b"5, 5", b"5 ", b"x", b"", b"0", b"18446744073709551615", b"18446744073709551616", b"18446744073709551613", b"5\r\nContent-Length: 5", b"5\r\nContent-Length: 6", b"99999"):
        yield f"length {value}", request(headers=AUTH + b"Content-Length: " + value + b"\r\n", length=False, body=b"hello")
    for value in (b"chunked", b"Chunked", b"gzip, chunked", b"chunked, gzip", b"gzip", b"", b"chunked\r\nTransfer-Encoding: gzip", b"gzip\r\nTransfer-Encoding: chunked", b"chunked\r\nContent-Length: 5", b"chunked,"):
        for version in (b"HTTP/1.0", b"HTTP/1.1"):
            yield f"encoding {value} {version}", chunked(chunks, AUTH + b"Transfer-Encoding: " + value + b"\r\n", version=version) + ok
    yield "length before encoding", chunked(chunks, AUTH + b"Content-Length: 5\r\nTransfer-Encoding: chunked\r\n") + ok
    size = b"%x" % len(good)
    bodies = [size + b";x=y\r\n" + good + b"\r\n0\r\n\r\n", size + b" \t;x\r\n" + good + b"\r\n0\r\n\r\n", size + b" x\r\n" + good, size.upper() + b"\r\n" + good + b"\r\n000\r\n\r\n", b"0\r\n\r\n", b"0\n\n", b"\r\n", b"g\r\n", b"5\r\nhello0\r\n\r\n",
              b"5\nhello", b"5\r\nhel", b"5\r\nhello\r\n", b"fffffffffffffffff\r\n", b"0" * 40 + b"5\r\nhello\r\n0\r\n\r\n", b"ffffffffffffffff\r\nx", chunks[:-2] + b"A: b\r\n\r\n", chunks[:-2] + b"A: b\r\nC:d\r\n\r\n", chunks[:-2] + b"A b\r\n\r\n", chunks[:-2] + b": x\r\n\r\n",
              chunks[:-2] + b"\n", chunks[:-2] + b"A: b\n\r\n", chunks[:-2] + b"A: \x01\r\n\r\n", chunks[:-2] + b"A: b\r\n" * 64 + b"\r\n", chunks[:-2] + b"A: b\r\n" * 65 + b"\r\n", chunks[:-2] + b"A: " + b"x" * 16374 + b"\r\n\r\n", chunks[:-2] + b"A: " + b"x" * 16390 + b"\r\n\r\n",
              size + b";" + b"x" * 16382 + b"\r\n" + good + b"\r\n0\r\n\r\n", size + b";" + b"x" * 16384 + b"\r\n" + good + b"\r\n0\r\n\r\n", b"".join(b"1\r\n%c\r\n" % byte for byte in good) + b"0\r\n\r\n"]
    for body in bodies:
        for path in (b"/v1/agent-event", b"/none", b"/mcp"):
            # Whether a large refused body is over in time for another request
            # depends on when its packets arrive.
            yield f"chunks {body[:60]} {path}", chunked(body, path=path) + (ok if len(body) < 4000 else b"")
    for count in (30, 60, 61, 62, 63, 64):
        yield f"{count} headers", request(headers=AUTH + b"a: b\r\n" * count, body=good)
    for total in (16383, 16384, 16385, 20000):
        head = request(headers=AUTH + b"P: \r\n", length=False)
        yield f"head of {total}", request(headers=AUTH + b"P: " + b"x" * (total - len(head) + 1) + b"\r\n", length=False)
    for text in (b"A : b", b" A: b", b"A", b"A:\x01", b"A: b\x7f", b"A: b\xff", b"\xc3: b", b": b", b"A:b\r\n c", b"A: b\rc", b"A:", b"A: \t ", b"(: x"):
        yield f"header {text}", request(headers=AUTH + text + b"\r\n", body=good) + ok
    yield "bare line feeds", request(body=good).replace(b"\r\n", b"\n") + ok
    for prefix in (b"\r\n", b"\n\r\n\n", b"\r", b"\rx", b" ", b"\0", b"\x16\x03\x01\x02\0", b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", b"PRI * HTTP/2.0\r\n\r\n"):
        yield f"prefix {prefix}", prefix + ok
        yield f"prefix alone {prefix}", prefix
    for value in (b"100-continue", b"100-Continue", b"100-continue ", b"x", b"x\r\nExpect: 100-continue"):
        for path in (b"/v1/agent-event", b"/none", b"/mcp"):
            yield f"expect {value} {path}", request(headers=AUTH + b"Expect: " + value + b"\r\n", body=good, path=path) + ok
        yield f"expect on 1.0 {value}", request(headers=AUTH + b"Expect: " + value + b"\r\n", body=good, version=b"HTTP/1.0")
        yield f"expect without a body {value}", request(headers=AUTH + b"Expect: " + value + b"\r\n") + ok
    yield "pipeline", ok * 5 + request(method=b"GET") + request(path=b"/mcp", body=b"{}") + ok
    yield "head then malformed", request(method=b"HEAD") + b"\0"
    yield "old version then malformed", request(headers=AUTH + b"Connection: keep-alive\r\n", version=b"HTTP/1.0", body=good) + b"\0"
    for total in (65536, 65537, 70000, 200000):
        for path in (b"/v1/agent-event", b"/none", b"/mcp"):
            yield f"body of {total} {path}", request(body=b" " * total, path=path)
    for upgrade in (b"websocket", b"h2c"):
        yield f"upgrade {upgrade}", request(headers=AUTH + b"Connection: upgrade\r\nUpgrade: " + upgrade + b"\r\n", body=good) + ok
    for origin in (b"http://localhost:3000", b"https://127.0.0.1", b"http://[::1]:9", b"http://[::1]", b"http://localhost.attacker.test", b"http://user@localhost", b"HTTP://localhost", b"http://LOCALHOST", b"null", b"", b"localhost", b"ftp://localhost", b"http://localhost/x\xff",
                   b"http://localhost:x", b"file://", b"http://localhost\r\nOrigin: http://evil"):
        yield f"origin {origin}", request(method=b"OPTIONS", path=b"/mcp", headers=b"Origin: " + origin + b"\r\n")


def framing(pair, root, env):
    cases = list(framing_cases())
    with bridges(pair, root, env) as arms:
        each(pair, arms, "framing", cases)
        # Requests that stop in the middle, then the end of the connection.
        whole = request(headers=AUTH + b"Transfer-Encoding: chunked\r\n", body=b"2\r\n{}\r\n0\r\nA: b\r\n\r\n", length=False)
        each(pair, arms, "truncated", [(at, whole[:at]) for at in range(len(whole))])
        told(arms, "framing")


def mutations(pair, root, env, seed, count):
    rng = random.Random(seed)
    texts = [text for _, text in framing_cases() if len(text) < 3000]
    pieces = [b"", b"\r", b"\n", b"\r\n", b" ", b":", b"\0", b"\xff", b"0", b"\t", b"\r\n\r\n", b"chunked", b"close", b"%", b"/", b"@", b"[", b"5"]
    cases = []
    for index in range(count):
        text = bytearray(rng.choice(texts))
        for _ in range(rng.randint(1, 4)):
            at = rng.randrange(len(text) + 1)
            text[at:at + rng.choice((0, 0, 1, 1, 2, 9))] = rng.choice(pieces)
        cases.append((f"{seed}/{index} {bytes(text)!r}", bytes(text)))
    with bridges(pair, root, env) as arms:
        each(pair, arms, "mutations", cases)
        told(arms, f"mutations {seed}")


def segments(pair, root, env):
    """The same bytes in several packets, so that heads and bodies arrive late."""
    rng = random.Random(5)
    good = compact(EVENT)
    texts = [request(body=good), request(headers=AUTH + b"Transfer-Encoding: chunked\r\n", body=b"%x\r\n%s\r\n0\r\n\r\n" % (len(good), good), length=False), request(path=b"/mcp", body=b"{}"),
             b"\r\n" + request(body=good), request(headers=AUTH + b"Bad\0: x\r\n", body=good), request(headers=AUTH + b"Expect: 100-continue\r\n", body=good), request(body=good).replace(b"\r\n", b"\n")]
    cases = []
    for text in texts:
        for _ in range(14):
            cuts = sorted(rng.sample(range(1, len(text)), rng.randint(1, 4)))
            parts = [part for start, end in zip([0, *cuts], [*cuts, len(text)]) for part in (text[start:end], 0.03)]
            cases.append((f"{parts}", parts))
    # A refusal before its body arrived ends the connection at once.
    head, body = request(path=b"/none", body=good).split(b"\r\n\r\n", 1)
    cases += [("late body of a refused request", [head + b"\r\n\r\n", 0.2, body, request(body=good)]), ("half a body of a refused request", [head + b"\r\n\r\n" + body[:9], 0.2])]
    with bridges(pair, root, env) as arms:
        each(pair, arms, "segments", cases, workers=32)
        told(arms, "segments")


def deadlines(pair, root, env):
    """Each limit runs in its own connection at the same time."""
    good = compact(EVENT)
    cases = [("body", request(headers=AUTH + b"Content-Length: 5\r\n", length=False, body=b"he")), ("no body", request(headers=AUTH + b"Content-Length: 5\r\n", length=False)), ("nothing", b""), ("half a head", b"POST / HT"), ("after a request", request(body=good)),
             ("trickled body", [request(headers=AUTH + b"Content-Length: 99\r\n", length=False), *([0.4, b"x"] * 8)]), ("trickled head", [b"POST / HTTP/1.1\r\n", *([2.0, b"a: b\r\n"] * 5)])]

    def timed(arm, parts):
        start = time.monotonic()
        got = arm.talk([parts] if isinstance(parts, bytes) else parts, finish=False, wait=20)
        return got, time.monotonic() - start

    with bridges(pair, root, env) as arms, futures.ThreadPoolExecutor(16) as pool:
        jobs = [(label, [pool.submit(timed, arm, parts) for arm in arms]) for label, parts in cases]
        for label, pending in jobs:
            (left, a), (right, b) = (job.result() for job in pending)
            identical(f"bridge deadline: {label}", left, right)
            require(abs(a - b) < 0.6, f"{label} ended after {a:.2f} s and {b:.2f} s")
            pair.record("bridge.deadlines")
        told(arms, "deadlines")


def crowded(pair, root, env):
    with bridges(pair, root, env) as arms:
        results = []
        for arm in arms:
            idle = [socket.create_connection(("127.0.0.1", arm.port)) for _ in range(64)]
            time.sleep(0.2)
            extra = socket.create_connection(("127.0.0.1", arm.port), timeout=5)
            try:
                state = extra.recv(1)
            except ConnectionResetError:
                state = b""
            idle.pop().close()
            time.sleep(0.2)
            results.append((state, arm.talk([request(body=compact(EVENT))])))
            for client in (*idle, extra):
                client.close()
        identical("bridge overload", *results)
        require(results[0][0] == b"" and b"202 Accepted" in results[0][1], "the limit was not 64 connections")
        pair.record("bridge.overload", 2)


def response_cases():
    body = b'{"jsonrpc":"2.0","id":1}'
    size = b"Content-Length: %d\r\n" % len(body)
    ok = b"HTTP/1.1 200 OK\r\n"
    yield from ((f"status {status}", [b"HTTP/1.1 %s\r\n" % status + size + b"\r\n" + body]) for status in
                (b"200", b"200 ", b"200 Fine", b"201 Created", b"203 x", b"204 No Content", b"205 Reset", b"299 Odd", b"301 Moved\r\nLocation: /x", b"304 Not Modified", b"404 No", b"418 T", b"500 E", b"599 E", b"999 X", b"099 X", b"000 X", b"20 X", b"2000 X", b"abc", b"200 \xff", b"200 a\x01"))
    heads = [size, b"", b"content-type: text/event-stream\r\nCache-Control: no-store\r\nMcp-Session-Id: next\r\nX-Other: 1\r\n" + size, b"Content-Type: a\r\nContent-Type: b\r\n" + size, b"Mcp-Session-Id: \xff\xfe\r\n" + size, b"Content-Type:\r\n" + size, size * 2, size + b"Content-Length: 3\r\n",
             b"Content-Length: 24, 24\r\n", b"Content-Length: 24, 25\r\n", b"Content-Length: x\r\n", b"Content-Length: 30\r\n", b"Content-Length: 3\r\n", b"Content-Length: 0\r\n", b"Content-Length: 18446744073709551615\r\n", b"Transfer-Encoding: gzip\r\n" + size, b"Transfer-Encoding: identity\r\n", b"bad header\r\n", b"A : b\r\n", b"A: \x01\r\n",
             b"a: b\r\n" * 99 + size, b"a: b\r\n" * 100 + size, b"p: " + b"x" * 200000 + b"\r\n" + size, b"p: " + b"x" * 420000 + b"\r\n" + size, b"Connection: close\r\n" + size, b"Connection: upgrade\r\nUpgrade: x\r\n" + size]
    yield from ((f"head {head[:80]}", [ok + head + b"\r\n" + body]) for head in heads)
    chunks = b"18\r\n" + body + b"\r\n0\r\n\r\n"
    for text in (chunks, chunks[:-2] + b"T: x\r\n\r\n", chunks[:-2] + b"T: x\r\n" * 100 + b"\r\n", chunks[:-2] + b"T: x\r\n" * 101 + b"\r\n", chunks[:-1], chunks[:20], b"zz\r\n", b"0\r\n\r\n" + b"extra"):
        yield f"chunks {text[:60]}", [ok + b"Transfer-Encoding: chunked\r\n\r\n" + text]
        yield f"chunks on 1.0 {text[:60]}", [b"HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" + text]
    yield "chunks with a length", [ok + size + b"Transfer-Encoding: chunked\r\n\r\n" + chunks]
    for prefix in (b"\r\n", b"\n", b" ", b"HTTP/1.1 100 Continue\r\n\r\n", b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Hints\r\nLink: x\r\n\r\n", b"HTTP/1.1 101 Switching Protocols\r\nMcp-Session-Id: u\r\n\r\n", b"HTTP/1.0", b"HTTP/2 200\r\n\r\n", b"SSH-2.0-x\r\n"):
        yield f"prefix {prefix}", [prefix + ok + size + b"\r\n" + body]
    yield "nothing", []
    yield "reset", ["reset"]
    yield "reset in the body", [ok + size + b"\r\n" + body[:4], 0.1, "reset"]
    yield "half a head", [ok]
    yield "in pieces", [ok[:4], 0.05, ok[4:] + size[:9], 0.05, size[9:] + b"\r", 0.05, b"\n" + body[:4], 0.05, body[4:]]
    yield "informed in pieces", [b"HTTP/1.1 100 Continue\r\n\r\n", 0.05, ok + size + b"\r\n" + body]
    yield "after the reply", [ok + size + b"\r\n" + body + ok]
    yield "early", ["early", b"HTTP/1.1 413 Large\r\n" + size + b"\r\n" + body, 0.3]
    for total in (16777216, 16777217):
        yield f"body of {total}", [ok + b"Content-Length: %d\r\n\r\n" % total + b"x" * total]
        yield f"open body of {total}", [ok + b"\r\n" + b"x" * total]


def proxied(pair, root, env):
    responses = list(response_cases())
    rng = random.Random(6)
    small = [script for _, script in responses if script and all(isinstance(part, bytes) for part in script) and sum(map(len, script)) < 2000]
    for index in range(250):
        text = bytearray(rng.choice(small)[0])
        for _ in range(rng.randint(1, 3)):
            at = rng.randrange(len(text) + 1)
            text[at:at + rng.choice((0, 1, 2))] = rng.choice([b"", b"\r", b"\n", b" ", b":", b"0", b"\0", b"\xff", b"9", b"\r\n"])
        responses.append((f"mutated {bytes(text)!r}", [bytes(text)]))

    def call(name, headers=b"", body=b'{"id":1}', **options):
        return request(path=b"/mcp", headers=AUTH + b"Mcp-Session-Id: " + name.encode() + b"\r\n" + headers, body=body, **options)

    with bridges(pair, root, env) as arms:
        cases = []
        for index, (label, script) in enumerate(responses):
            for arm in arms:
                arm.upstream.scripts[f"r{index}"] = script
            cases.append((label, call(f"r{index}") + request(method=b"GET", path=b"/mcp")))
        each(pair, arms, "responses", cases, workers=8)
        event = compact(EVENT)
        sent = [("plain", call("s1")), ("content type", call("s2", b"Content-Type: text/x; a=b\r\nContent-Type: second\r\n")), ("raw content type", call("s3", b"Content-Type: \xff\r\n")), ("empty content type", call("s4", b"Content-Type:\r\n")), ("empty body", call("s5", body=b"")),
                ("query", call("s6").replace(b"/mcp ", b"/mcp?a=b ")), ("trailing slash", call("s7").replace(b"/mcp ", b"/mcp/ ")), ("chunked", call("s8", b"Transfer-Encoding: chunked\r\n", b"3\r\nabc\r\n2\r\nde\r\n0\r\nT: x\r\n\r\n", length=False)), ("bad chunk", call("s9", b"Transfer-Encoding: chunked\r\n", b"3\r\nabcd", length=False)),
                ("short body", call("s10", b"Content-Length: 9\r\n", b"abc", length=False)), ("largest body", call("s11", body=b"x" * 1048576)), ("larger body", call("s12", body=b"x" * 1048577)), ("asks first", call("s13", b"Expect: 100-continue\r\n")), ("old version", call("s14", version=b"HTTP/1.0")),
                ("kept old version", call("s15", b"Connection: keep-alive\r\n", version=b"HTTP/1.0") + call("s16")), ("pipeline", call("s17") + request(body=event) + call("s18")), ("session twice", call("s19", b"Mcp-Session-Id: other\r\n")), ("other headers", call("s20", b"Cookie: x\r\nX-Poracode-Token: y\r\nOrigin: http://evil\r\n")),
                ("no session", request(path=b"/mcp", body=b"x"))]
        each(pair, arms, "requests", sent)
        identical("requests sent upstream", *(sorted(arm.upstream.requests.items()) for arm in arms))
        require(len(arms[0].upstream.requests) > 200, "too few requests went upstream")
        pair.record("bridge.upstream", len(arms[0].upstream.requests))
        told(arms, "proxied")


def settings(pair, root, env):
    """Every value of the environment needs a process of its own."""
    with contextlib.closing(Upstream()) as peer, futures.ThreadPoolExecutor(8) as pool:
        port = peer.port
        base = f"http://127.0.0.1:{port}"
        urls = [None, "", base, base + "/", base + "/a/b//", base + "/x?q=1#f", base + "?q=/", f"http://localhost:{port}", f"HTTP://localhost:{port}", f"https://localhost:{port}", f"http://LOCALHOST:{port}", f"http://localhost:0{port}", f"http://localhost:+{port}", "http://localhost", "http://localhost:", "http://localhost:99999",
                f"http://u@localhost:{port}", f"http://127.0.0.2:{port}", f"http://[::1]:{port}", f"localhost:{port}", f"http://localhost:{port}/é", f"http://localhost:{port}/a b", f"http://localhost:{port}/%20\"{{}}", f"http://localhost:{port}/<", f" {base}", "http://127.0.0.1:1", "http://127.0.0.1:0", f"http://localhost:{port}/" + "a" * 65000]
        tokens = [None, "", " \t", "a b", "\u00a0", "é", "x\x01y", "x\ny", " padded ", "a\tb"]
        cases = [{"PORACODE_BROWSER_MCP_URL": url, "PORACODE_BROWSER_MCP_TOKEN": TOKEN} for url in urls] + [{"PORACODE_BROWSER_MCP_URL": base, "PORACODE_BROWSER_MCP_TOKEN": token} for token in tokens]
        cases += [{"PORACODE_BROWSER_MCP_URL": "http://127.0.0.1:1", "PORACODE_BROWSER_MCP_TOKEN": "é"}]
        cases += [{"PORACODE_HOOK_PROTOCOL_VERSION": value} for value in (None, "", "0", "1", "2", "2.0", "3e0", "+4", "-1", "1.5", ".5e1", "5.", "5.e0", ".", "e1", "1e", "1e+1", "1e400", "inf", "NaN", "nan", "infinity", " 1", "1 ", "0x1", "1_0", "4294967295", "4294967296", "1e-1", "10e-1", "١", "--1", "1-1", "1e1.0")]
        cases += [{"PORACODE_HOOK_SECRET": value} for value in (None, "", " ", "é")]
        payloads = [request(path=b"/mcp", body=b"{}"), request(body=compact(EVENT | {"protocolVersion": 2})), request(body=compact(EVENT | {"protocolVersion": 0})), request(headers=b"Authorization: Bearer  \r\n"), request(headers="Authorization: Bearer é\r\n".encode())]

        def outcome(binary, extra):
            values = env | {"PORACODE_HOOK_SECRET": SECRET}
            values = {key: value for key, value in (values | extra).items() if value is not None}
            with running([binary, "--bridge-v1"], root, values) as child:
                first = line(child.stdout)
                message = json.loads(first)
                if message["type"] == "error":
                    return first, child.wait(timeout=5), child.stdout.read(), child.stderr.read()
                child.stdin.close()
                child.stdin = None
            with running([binary, "--bridge-v1"], root, values) as child:
                arm = Bridge(child)
                replies = [arm.talk([payload]) for payload in payloads]
                child.stdin.close()
                child.stdin = None
                code = child.wait(timeout=5)
                arm.reader.join(timeout=5)
                return arm.hello, replies, arm.lines, code, child.stderr.read()

        jobs = [(extra, pool.submit(outcome, pair.rust, extra), pool.submit(outcome, pair.blood, extra)) for extra in cases]
        for extra, left, right in jobs:
            identical(f"bridge environment {str(extra)[:300]}", left.result(), right.result())
            pair.record("bridge.environment")


def endings(pair, root, env):
    """The end of the input leaves a quarter of a second to finish."""
    results = []
    for binary in (pair.rust, pair.blood):
        with contextlib.closing(Upstream()) as peer:
            peer.scripts = {"slow": [0.1, b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"], "stuck": [2.0]}
            values = env | {"PORACODE_HOOK_SECRET": SECRET, "PORACODE_BROWSER_MCP_URL": f"http://127.0.0.1:{peer.port}", "PORACODE_BROWSER_MCP_TOKEN": TOKEN}
            for names in ((), ("slow",), ("slow", "stuck"), ("idle",)):
                with running([binary, "--bridge-v1"], root, values) as child, futures.ThreadPoolExecutor(4) as pool:
                    arm = Bridge(child)
                    calls = [pool.submit(arm.talk, [] if name == "idle" else [request(path=b"/mcp", headers=AUTH + b"Connection: close\r\nMcp-Session-Id: " + name.encode() + b"\r\n", body=b"{}")], False) for name in names]
                    time.sleep(0.05)
                    start = time.monotonic()
                    child.stdin.write(b"ignored input")
                    child.stdin.close()
                    child.stdin = None
                    code = child.wait(timeout=5)
                    took = time.monotonic() - start
                    refused = socket.socket().connect_ex(("127.0.0.1", arm.port)) != 0
                    results.append((binary == pair.blood, names, code, refused, took > 0.2, took < 0.5, [call.result() for call in calls]))
    half = len(results) // 2
    identical("bridge endings", [result[1:] for result in results[:half]], [result[1:] for result in results[half:]])
    pair.record("bridge.endings", half)


def forwarded(pair, root, env):
    """Every combination of an installed hook and an installed bridge."""
    hooks = [executable(binary.parent, "hook") for binary in (pair.rust, pair.blood)]
    spec = root / "hook-spec.json"
    source = Path(__file__).resolve().parents[2] / "src/supervisor/agents"
    spec.write_text(next(iter(sorted(source.glob("*/plugin/hook-spec.json")))).read_text())
    events = {rule["event"] for rule in json.loads(spec.read_text())["rules"]}
    results = []
    with bridges(pair, root, env) as arms:
        for arm in arms:
            for hook in hooks:
                for event in sorted(events):
                    done = sp.run([hook, "--config", str(spec), event], input=json.dumps({"session_id": "abc"}).encode(), cwd=root, capture_output=True, timeout=10,
                                  env=env | {"PORACODE_HOOK_URL": f"http://127.0.0.1:{arm.port}/v1/agent-event", "PORACODE_HOOK_SECRET": SECRET, "PORACODE_THREAD_ID": "t"})
                    require(done.returncode == 0, f"hook failed {done}")
                time.sleep(0.1)
                results.append([re.sub(rb'"ts":\d+', b'"ts":0', text) for text in arm.lines])
                arm.lines.clear()
    for result in results[1:]:
        identical("hook to bridge", results[0], result)
    require(len(results[0]) >= 5, f"hooks sent only {results[0]}")
    pair.record("bridge.hooks", len(results) * len(events))


NAT = """
import json, os, socket, subprocess, sys, threading, time
sys.path.insert(0, os.environ["SCRIPTS"])
import wsl_bridge as b
binary, folder = sys.argv[1:]
run = lambda *args: subprocess.run(args, check=True)
run("ip", "link", "set", "lo", "up")
run("ip", "addr", "add", "10.77.0.1/32", "dev", "lo")
peer = b.Upstream.__new__(b.Upstream)
peer.listener = socket.create_server(("0.0.0.0", 0)); peer.port = peer.listener.getsockname()[1]; peer.scripts, peer.requests = {}, {}
threading.Thread(target=peer.accept, daemon=True).start()
fake = {"/usr/bin/wslinfo", *(p for p in ("/usr/bin/ip", "/usr/sbin/ip") if os.path.exists(p))}
results = []
for mode, route in json.loads(os.environ["CASES"]):
    for path in fake:
        with open(folder + "/" + os.path.basename(path), "w") as out:
            out.write("#!/bin/sh\\n" + (mode if path.endswith("wslinfo") else route))
        os.chmod(folder + "/" + os.path.basename(path), 0o755)
    env = {"PATH": "/nowhere", "PORACODE_HOOK_SECRET": b.SECRET, "PORACODE_BROWSER_MCP_URL": f"http://localhost:{peer.port}", "PORACODE_BROWSER_MCP_TOKEN": b.TOKEN}
    with b.running([binary, "--bridge-v1"], folder, env) as child:
        arm = b.Bridge(child)
        start = time.monotonic()
        reply = arm.talk([b.request(path=b"/mcp", body=b"{}")])
        slow = round((time.monotonic() - start) / 3)
    seen = [text.decode("latin1") for text in peer.requests.values()]
    peer.requests.clear()
    results.append([mode, route, reply.decode("latin1"), seen, slow])
print(json.dumps(results))
"""


def translated(pair, root, env):
    """NAT mode, with replaced system tools in a private mount and network namespace."""
    via = 'echo "$@" >&2; echo "%s"'
    cases = [("exit 1", "exit 1"), ("echo mirrored", via % "default via 10.77.0.1"), ("echo nat", via % "default via 10.77.0.1 dev eth0"), ("echo ' NAT '", via % "default via 10.77.0.1"), ("echo nat; exit 3", via % "default via 10.77.0.1"), ("echo nat", "exit 1"), ("echo nat", via % "default via 8.8.8.8"),
             ("echo nat", via % "default via 127.0.0.1"), ("echo nat", via % "default dev eth0\nx\ndefault via fe80::1\n default via 10.77.0.1 x"), ("echo nat", via % "default via 010.77.0.1"), ("echo nat", via % ""), ("[ -z \"$HOME$PORACODE_HOOK_SECRET\" ] && [ \"$*\" = --networking-mode ] && echo nat", "[ \"$*\" = 'route show default' ] && echo default via 10.77.0.1"),
             ("sleep 9", "exit 1"), ("echo nat", "sleep 9")]
    with tempfile.TemporaryDirectory(prefix="poracode-nat-") as folder:
        os.chmod(folder, 0o755)

        def outcome(index, binary):
            own = Path(folder, str(index))
            own.mkdir()
            tools = own / "bin"
            tools.mkdir()
            script = own / "nat.py"
            script.write_text(NAT)
            # Replace the directory that holds the tools, but keep its content.
            for name in ("wslinfo", "ip"):
                (own / name).write_text("")
                (own / name).chmod(0o755)
            mounts = "set -e; mount -t overlay overlay -o lowerdir=%s:/usr/bin /usr/bin; mount --bind %s/wslinfo /usr/bin/wslinfo; "
            (tools / "wslinfo").write_text("")
            command = mounts % (tools, own) + f"for p in /usr/bin/ip /usr/sbin/ip; do [ -e $p ] && cp $(readlink -f $p) {own}/real-ip; done; mkdir {own}/path; cp {own}/real-ip {own}/path/ip; for p in $(readlink -f /usr/bin/ip) $(readlink -f /usr/sbin/ip); do mount --bind {own}/ip $p; done; PATH={own}/path:$PATH exec python3 {script} {binary} {own}"
            done = sp.run(["sudo", "-n", "env", f"SCRIPTS={Path(__file__).parent}", f"CASES={json.dumps(cases)}", "unshare", "-mn", "sh", "-c", command], capture_output=True, timeout=60)
            require(done.returncode == 0, f"namespace failed: {done.stderr.decode()[-800:]}")
            return json.loads(done.stdout)

        with futures.ThreadPoolExecutor(2) as pool:
            left, right = pool.map(outcome, range(2), (pair.rust, pair.blood))
        sp.run(["sudo", "-n", "rm", "-rf", *(str(Path(folder, str(index))) for index in range(2))], check=True)
    for one, two in zip(left, right):
        identical(f"bridge network mode {one[:2]}", one, two)
        pair.record("bridge.modes")
    require(sum("host: 10.77.0.1:" in str(result[3]) for result in left) == 4, f"the gateway was not used as expected {[(r[:2], r[3]) for r in left]}")


def run(pair):
    cases = [envelopes, framing, segments, deadlines, crowded, proxied, settings, endings, forwarded, translated, *((mutations, seed, 700) for seed in range(3))]

    def one(case):
        function, *args = case if isinstance(case, tuple) else (case,)
        with sandbox("bridge") as (root, env):
            function(pair, root, env, *args)

    with futures.ThreadPoolExecutor(4) as pool:
        jobs = [pool.submit(one, case) for case in cases]
    failures = [job.exception() for job in jobs if job.exception()]
    if failures:
        raise ExceptionGroup("bridge checks failed", failures)
