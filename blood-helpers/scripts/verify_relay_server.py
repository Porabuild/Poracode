"""Exercise the actual v3 HTTP and WS relay on an ephemeral loopback port."""
import base64
import contextlib
import hashlib
import hmac
import json
import re
import subprocess as sp
import time
import uuid
from urllib.parse import quote

from hostd import serve
from lab import SYSTEM, WINDOWS, identical, line, require, running, sandbox
from ws import WebSocket, connect, frame, frame_header, request

DEFAULT = dict(t="register", protocolVersion=3, serverId="test", secret="test-key")
PUBLIC = "https://relay.example.test"
CONTROL_LIMIT = (64 * 1024 * 1024 * 4 + 2) // 3 + 1024 * 1024
OVERSIZE = "payload too large"


class Relay:
    def __init__(self, binary, root, env, stack, extra):
        self.stack = stack
        self.proc = stack.enter_context(running([binary, "--serve", "--host", "127.0.0.1",
                                                "--port", "0", *extra], root, env))
        raw = line(self.proc.stdout)
        if not raw:
            raise AssertionError(f"server did not start: {self.proc.stderr.read(1024)!r}")
        ready = json.loads(raw)
        self.port = ready.pop("port")
        require(0 < self.port <= 65535, "ephemeral port")
        self.base = ready["url"]
        expected = env.get("PORACODE_RELAY_PUBLIC_BASE_URL", "").strip()
        expected = re.split("[?#]", expected)[0].rstrip("/") if expected else f"http://127.0.0.1:{self.port}"
        identical("ready", dict(address="127.0.0.1", event="ready", url=expected), ready)

    def ws(self, *args, **kwargs):
        link = WebSocket(self.port, *args, **kwargs)
        self.stack.callback(link.close)
        return link

    def host(self, **fields):
        link = self.ws()
        register = DEFAULT | fields
        link.json(register)
        ready = link.recv("registered")
        identical("server id", register["serverId"], ready["serverId"])
        identical("public URL", self.base + "/s/" + quote(register["serverId"], safe="") + "/", ready["publicUrl"])
        require(ready["httpStreaming"] is True, "streaming capability missing")
        return link, ready

    def send(self, data):
        conn = self.stack.enter_context(connect(self.port))
        conn.sendall(data)
        return conn

    def http(self, data):
        return response(self.send(data))

    def terminate(self):
        self.proc.terminate()
        code = self.proc.wait(timeout=5)
        require(code != 0 and not self.proc.stderr.read(), "unexpected relay shutdown")
        return code


@contextlib.contextmanager
def relay(binary, *, extra=(), **variables):
    with sandbox("relay") as (root, env), contextlib.ExitStack() as stack:
        instance = Relay(binary, root, env | variables, stack, extra)
        try:
            yield instance
        finally:
            if instance.proc.poll() is None:
                instance.terminate()


def response(sock):
    body = bytearray()
    while True:
        try:
            chunk = sock.recv(65536)
        except ConnectionResetError:
            break
        if not chunk:
            break
        body.extend(chunk)
        require(len(body) <= 68 * 1024 * 1024, "unbounded HTTP response")
    return bytes(body)


def envelope(channel, payload):
    raw = channel.encode()
    return b"\x01" + len(raw).to_bytes(2, "big") + raw + payload


def normalize(obj, seen, same_client=None):
    value = dict(obj)
    uid = value.pop("id")
    require(str(uuid.UUID(uid)) == uid and uuid.UUID(uid).version == 4 and uid not in seen, "request id")
    seen.add(uid)
    identity = value.pop("clientId")
    require(re.fullmatch(r"[a-f0-9]{32}", identity), "visitor identity")
    if same_client is not None:
        identical("stable peer identity", same_client, identity)
    return uid, identity, value


def res(uid, body=b"ok", **fields):
    return dict(t="res", id=uid, status=200, headers={}, body=base64.b64encode(body).decode()) | fields


def cli(pair):
    for argv, config in [
        ([], {}), (["--unknown"], {}), (["--serve", "--host"], {}), (["--serve", "--port"], {}),
        (["--serve", "--port", "-2"], {}), (["--serve", "--port", "65536"], {}),
        (["--serve", "--forward-base-url"], {}), (["--serve", "--bad"], {}),
        ([], {"PORACODE_RELAY_PUBLIC_BASE_URL": "file://bad"}),
        (["--forward-base-url", "https://relay.example.test"], {"PORACODE_RELAY_PUBLIC_BASE_URL": PUBLIC}),
        (["--forward-base-url", "http://forwards.test"], {}),
        (["--forward-base-url", "https://127.0.0.1"], {}),
        (["--forward-base-url", "https://user:pass@forward.test"], {}),
        (["--forward-base-url", "https://f.test/path"], {}),
        (["--forward-base-url", "https://-bad.test"], {}),
        (["--forward-base-url", "https://f.test:65536"], {}),
    ]:
        invalid_origin = bool(config) or len(argv) == 2 and argv[0] == "--forward-base-url"
        flags = ["--serve", "--host", "127.0.0.1", "--port", "0", *argv] if invalid_origin else argv
        def exercise(binary):
            with sandbox("relay-args") as (root, env):
                p = sp.run([binary, *flags], input=b"", capture_output=True, timeout=4,
                           cwd=root, env=env | config)
                require(not p.stdout and p.returncode in (1, 2), "bad configuration must fail")
                return p.returncode, p.stderr
        pair.compare("invalid-origin" if invalid_origin else "usage", exercise)


def oversized_head(server, request_bytes, expected):
    if SYSTEM == "darwin":
        # Closing with unread bytes resets the macOS connection after the
        # first write. Check that burst exactly, then synchronize on the
        # refusal to verify the complete response to a fragmented request.
        burst = server.http(request_bytes)
        identical("macOS oversized burst", expected[:expected.index(b"\r\n\r\n") + 4], burst)
        first = 65537
        conn = server.send(request_bytes[:first])
        prefix = conn.recv(1)
        require(prefix, "missing early rejection")
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            conn.sendall(request_bytes[first:])
        return prefix + response(conn)
    if not WINDOWS:
        return server.http(request_bytes)
    # Winsock can discard uncollected data at reset when a server closes
    # with unread inbound bytes. Post both receives before sending the
    # oversized input. Still compare the entire status, headers and body.
    import _overlapped
    import _winapi

    conn = server.stack.enter_context(connect(server.port))
    size = expected.index(b"\r\n\r\n") + 4
    readers = [_overlapped.Overlapped(), _overlapped.Overlapped()]
    try:
        for reader, count in zip(readers, (size, len(expected) - size)):
            reader.WSARecv(conn.fileno(), count, 0)
        conn.sendall(request_bytes)
        data = bytearray()
        for reader in readers:
            require(_winapi.WaitForSingleObject(reader.event, 12000) == 0, "missing oversized head response")
            data.extend(reader.getresult())
        return bytes(data) + response(conn)
    finally:
        for reader in readers:
            if reader.pending:
                reader.cancel()


def http_basics(binary):
    with relay(binary) as server:
        samples = []
        for raw in [b"GET /healthz?x=1 HTTP/1.1\r\n\r\n", b"GET /missing HTTP/1.0\r\n\r\n",
                    b"GET /s/offline/x HTTP/1.1\r\n\r\n", b"GET /s/%ff/x HTTP/1.1\r\n\r\n",
                    b"GET /s/%0/x HTTP/1.1\r\n\r\n", b"GET /s//x HTTP/1.1\r\n\r\n",
                    b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n folded: 1\r\n\r\n",
                    b"GET http://x HTTP/1.1\r\n\r\n", b"GET / HTTP/3\r\n\r\n",
                    b"GET / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n",
                    b"GET / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 1\r\n\r\n",
                    b"GET / HTTP/1.1\r\nx: \xff\r\n\r\n", b"GET / HTTP/1.1\r\nx:".ljust(65537, b"a"),
                    b"GET / HTTP/1.1\r\nx:" + b"a" * 78000,
                    request("/host", key=b"short"), request("/host", version=b"HTTP/1.0"),
                    request("/host").replace(b"Version: 13", b"Version: 12"), request("/unknown")]:
            if len(raw) > 65537:
                reply = oversized_head(server, raw, samples[-1])
                identical("complete oversize response", samples[-1], reply)
                samples.append(reply)
            else:
                samples.append(server.http(raw))
        identical("wire HTTP status codes", [200, 404, 502, 404, 404, 404, 400, 400, 400, 400, 400, 400,
                                              431, 431, 400, 400, 426, 404], [int(row.split(b" ")[1]) for row in samples])
        require(samples[0].endswith(b"\r\n\r\nok"), "relay health")
        delayed = server.send(b"GET /health")
        delayed.sendall(b"z HTTP/1.1\r\n\r\n")
        identical("split request", samples[0], response(delayed))
        return samples


def forwarding(binary):
    with relay(binary, PORACODE_RELAY_PUBLIC_BASE_URL="  " + PUBLIC + "/mount///?q=1#test  ") as server:
        host, ready = server.host(serverId="name / 猫")
        seen = set()
        exchanges = [ready]
        client = None
        for i, size in enumerate([0, 1, 2, 3, 4, 17, 127, 256, 65700]):
            data = (bytes(range(256)) * (size // 256 + 1))[:size]
            path = "/s/name%20%2F%20%E7%8C%AB/api/q?x=a%2Bb&z=2"
            visitor = server.send(f"POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {size}\r\n"
                                  "Cookie: alpha=1; lc_relay=drop\r\ncookie: beta=2\r\nX-A: one\r\nX-A: two\r\n"
                                  "X-Forwarded-For: untrusted\r\n\r\n".encode() + data)
            req = host.recv("req")
            uid, client, value = normalize(req, seen, client)
            identical("visitor path", "/api/q?x=a%2Bb&z=2", value["path"])
            identical("cookie", "alpha=1; beta=2", value["headers"]["cookie"])
            identical("body", data, base64.b64decode(value.get("body", ""), validate=True))
            for bad in [dict(t="unknown", id=uid), res(uid, status=99), res(uid, status=600),
                        res(uid, status="200"), res(uid, headers={"x": 4}), res(uid, setCookies=[7]),
                        res(uid) | {"body": "%%=="}, res(uid) | {"body": "YQ= "},
                        res(uid) | {"body": "YR=="}, res(uid) | {"body": "AA=A"}]:
                host.json(bad)
            host.json(res(uid, data, status=201, headers={"content-type": "application/octet-stream",
                          "x-answer": "yes", "connection": "keep-alive", "transfer-encoding": "bad",
                          "content-length": "37"}, setCookies=["x=a", "y=b; HttpOnly"]))
            reply = response(visitor)
            require(reply.startswith(b"HTTP/1.1 201 Created\r\n"), f"unexpected status {i}: {reply[:60]!r}")
            identical("response body", data, reply.split(b"\r\n\r\n", 1)[1])
            exchanges.append((value, reply))
        return exchanges


def streaming(binary):
    with relay(binary) as server:
        host, _ = server.host()
        sock = server.send(b"POST /s/test?x=42 HTTP/1.1\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n")
        interim = b"HTTP/1.1 100 Continue\r\n\r\n"
        identical("interim status", interim, sock.makefile("rb", buffering=0).read(len(interim)))
        sock.sendall(b"3;note=a\r\nabc\r\n2\r\nde\r\n0\r\ntrailer: ignored\r\n\r\n")
        msg = host.recv("req")
        uid, _, obj = normalize(msg, set())
        identical("decoded chunks", b"abcde", base64.b64decode(obj["body"]))
        host.json(dict(t="res-open", id=uid, status=202, headers={"x-answer": "1"}, setCookies=["c=d"]))
        host.json(dict(t="res-open", id=uid, status=203, headers={}))
        for raw in (b"", b"binary\0", b"\xff" * 18):
            host.json(dict(t="res-chunk", id=uid, body=base64.b64encode(raw).decode()))
        host.json(dict(t="res-end", id=uid))
        wire = response(sock)
        require(wire.endswith(b"\r\n0\r\n\r\n"), f"invalid chunked response {wire[:150]!r}")
        for raw in (b"bad-size\r\n", b"2\r\nhiXX", b"z" * 1025):
            invalid = server.http(b"PUT /s/test/a HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n" + raw)
            require(invalid.startswith(b"HTTP/1.1 400 "), "invalid chunk accepted")
        limit = server.http(b"PUT /s/test/a HTTP/1.1\r\nContent-Length: 67108865\r\n\r\n")
        return obj, wire, limit


def websocket(binary):
    with relay(binary) as server:
        host, _ = server.host()
        visitor = server.ws("/s/test/socket?key=1", b"Host: localhost\r\nCookie: a=1; lc_relay=hidden; z=3\r\n")
        uid, _, opened = normalize(host.recv("ws-open"), set())
        require(opened["cookie"] == "a=1; z=3", "routing cookie")
        visitor.send(1, b'left-', fin=False)
        visitor.send(9, b"alive")
        identical("ping/pong", (10, b"alive"), visitor.read())
        visitor.send(0, "猫".encode())
        identical("reassembly", dict(t="ws-data", id=uid, data="left-猫"), host.recv("ws-data"))
        for raw in (b"", b"\x01\xff\xff", b"\x01\0\0", b"\x02\0\1r", b"\x01\0\1\xff"):
            host.send(2, raw)
        for size in (0, 1, 125, 126, 128, 65535, 65536, 1024 * 1024):
            payload = (bytes(range(256)) * (size // 256 + 1))[:size]
            visitor.send(2, payload)
            identical("envelope", (2, envelope(uid, payload)), host.read())
            host.send(2, envelope(uid, payload))
            identical("binary response", (2, payload), visitor.read())
        host.json(dict(t="ws-data", id=uid, data="reply 🦊"))
        identical("text response", (1, "reply 🦊".encode()), visitor.read())
        visitor.send(8, b"\x03\xe8bye")
        result = visitor.closed()
        identical("visitor close", dict(t="ws-close", id=uid), host.recv("ws-close"))
        return opened, result


def live(binary):
    with relay(binary) as server, sandbox("relay-owner") as (root, env):
        env["PORACODE_HOSTD_RELAY_SECRET"] = "isolated-secret"
        args = ("--relay-addr", f"127.0.0.1:{server.port}", "--relay-server-id", "live",
                "--relay-origin-secret", "A" * 43)
        with serve(root, env, {}, args) as ready:
            identical("live URL", server.base + "/s/live/", ready["relay"]["publicUrl"])
            reply = server.http(b"GET /s/live/healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
            require(reply.startswith(b"HTTP/1.1 200 "), f"relayed host health failed {reply[:90]!r}")
            head, body = reply.split(b"\r\n\r\n", 1)
            require(b"transfer-encoding: chunked" in head, "host streaming not negotiated")
            size, data, end, trailer = body.split(b"\r\n", 3)
            identical("chunk length", len(data), int(size, 16))
            identical("stream terminator", (b"0", b"\r\n"), (end, trailer))
            identical("host health", {"ok": True}, json.loads(data))
            return body


def run(pair):
    cli(pair)
    for check in (http_basics, forwarding, streaming, websocket, live, registration,
                  reconnect, origins, disconnect, foreign_close, error_frames, ws_errors, concurrent,
                  oversized, shutdown, version_timeout, stream_abort):
        pair.compare(check.__name__, check)
    from relay_deadlines import check
    check(pair)


def registration(binary):
    with relay(binary, PORACODE_RELAY_PUBLIC_BASE_URL=PUBLIC) as server:
        host = server.ws()
        host.send(1, b"not-json")
        for patch in ({"protocolVersion": 2}, {"protocolVersion": 4}, {"protocolVersion": "3"},
                      {"secret": ""}, {"secret": None}, {"serverId": ""}, {"label": None},
                      {"originSecret": ""}, {"originSecret": "A" * 42 + "B"}, {"t": "other"}):
            host.json(DEFAULT | patch)
        host.send(9, b"invalid")
        identical("invalid registration was ignored", (10, b"invalid"), host.read())
        host.json(DEFAULT | {"label": "disposable"})
        accepted = host.recv("registered")
        require(accepted["publicUrl"] == PUBLIC + "/s/test/", "control registration")
        other = server.ws()
        other.json(DEFAULT | {"secret": "different"})
        refused = other.closed()
        identical("wrong registration secret", (1008, "serverId already registered"), refused)
        unknown = server.ws()
        unknown.send(2, b"not registered")
        early = unknown.closed()
        identical("binary before register", (1008, "host must register first"), early)
        return accepted, refused, early


def reconnect(binary):
    with relay(binary, PORACODE_RELAY_PUBLIC_BASE_URL=PUBLIC) as server:
        first, _ = server.host()
        v = server.ws("/s/test/socket")
        first.recv("ws-open")
        waiting = server.send(b"GET /s/test/old HTTP/1.1\r\n\r\n")
        first.recv("req")
        new, ready = server.host()
        old_closed = first.closed()
        channel_closed = v.closed()
        old_response = response(waiting)
        identical("replaced control", (1001, "Host reconnected."), old_closed)
        identical("replaced channels", (1012, "Host reconnected."), channel_closed)
        require(old_response.startswith(b"HTTP/1.1 502 "), "old request still admitted")
        current = server.send(b"GET /s/test/new HTTP/1.1\r\n\r\n")
        msg = new.recv("req")
        new.json(res(msg["id"], b"new"))
        success = response(current)
        require(success.endswith(b"\r\n\r\nnew"), "successor traffic")
        new.send(8, b"\x03\xe8")
        new.closed()
        stale = server.ws()
        stale.json(DEFAULT | {"secret": "wrong"})
        return ready, old_closed, channel_closed, old_response, success, stale.closed()


def origins(binary):
    secret = bytes([1]) * 32
    origin_secret = base64.urlsafe_b64encode(secret).decode().rstrip("=")
    owner = hmac.new(secret, b"poracode-forward-origin-v1\0srv-1", hashlib.sha256).hexdigest()[:24]
    fid = "12345678-9abc-4def-b012-123456789abc"
    label = "f-" + owner + "-" + fid.replace("-", "")
    authority = label + ".ports.test:9443"
    origin = "https://" + authority
    headers = ("Host: " + authority + "\r\n").encode()
    with relay(binary, extra=("--forward-base-url", "https://PORTS.test:9443/"),
               PORACODE_RELAY_PUBLIC_BASE_URL=PUBLIC) as server:
        host, ready = server.host(serverId="srv-1", originSecret=origin_secret)
        identical("derived owner", {"ownerId": owner, "baseUrl": "https://ports.test:9443"},
                  ready["forwardOrigin"])
        first = server.send(b"GET /hello?x=3 HTTP/1.1\r\n" + headers + b"\r\n")
        msg = host.recv("req")
        uid, client, value = normalize(msg, set())
        identical("forward metadata", dict(forwardId=fid, origin=origin), value["forward"])
        host.json(res(uid))
        http = response(first)
        wrong = server.http(request("/socket", headers + b"Origin: https://different.test\r\n"))
        require(wrong.startswith(b"HTTP/1.1 403 "), "cross-origin websocket accepted")
        reserved = server.http(b"GET /healthz HTTP/1.1\r\nHost: sub.ports.test\r\n\r\n")
        require(reserved.startswith(b"HTTP/1.1 404 "), "reserved host leaked relay route")
        ws = server.ws("/socket?q=1", headers + f"Origin: {origin}\r\n".encode())
        channel, _, opened = normalize(host.recv("ws-open"), {uid}, client)
        identical("forward open", value["forward"], opened["forward"])
        host.json(dict(t="ws-close", id=channel, reason=OVERSIZE))
        closed = ws.closed()
        identical("host oversize", (1009, OVERSIZE), closed)
        return ready, value, http, wrong, reserved, opened, closed


def disconnect(binary):
    with relay(binary) as server:
        host, _ = server.host()
        sock = server.send(b"GET /s/test/slow HTTP/1.1\r\n\r\n")
        msg = host.recv("req")
        sock.close()
        identical("visitor cancellation", dict(t="req-cancel", id=msg["id"]), host.recv("req-cancel"))
        sock = server.send(b"GET /s/test/stream HTTP/1.1\r\n\r\n")
        msg = host.recv("req")
        host.json(dict(t="res-open", id=msg["id"], status=200, headers={}))
        require(sock.recv(512).startswith(b"HTTP/1.1 200 "), "stream not opened")
        sock.close()
        identical("stream cancellation", dict(t="req-cancel", id=msg["id"]), host.recv("req-cancel"))
        sock = server.send(b"GET /s/test/wait HTTP/1.1\r\n\r\n")
        host.recv("req")
        host.close()
        result = response(sock)
        require(result.endswith(b"Host disconnected."), f"pending request leaked: {result!r}")
        return result


def foreign_close(binary):
    """A host can close only the channels of its own visitors."""
    with relay(binary) as server:
        owner, _ = server.host()
        other, _ = server.host(serverId="independent", secret="independent-key")
        visitor = server.ws("/s/test/socket")
        channel = owner.recv("ws-open")["id"]
        other.json(dict(t="ws-close", id=channel))
        other.send(9, b"processed")
        identical("second host barrier", (10, b"processed"), other.read())
        owner.json(dict(t="ws-data", id=channel, data="owned"))
        return visitor.read()


def error_frames(binary):
    with relay(binary) as server:
        host, _ = server.host()
        results = []
        for reason in ("database path and internal detail", "server offline", "Host disconnected.",
                       "Visitor disconnected.", "response too large for the relay link", None):
            visitor = server.send(b"GET /s/test/error HTTP/1.1\r\n\r\n")
            msg = host.recv("req")
            if reason is None:
                host.json(dict(t="res-end", id=msg["id"]))
            else:
                host.json(dict(t="req-error", id=msg["id"], message=reason))
            wire = response(visitor)
            require(wire.startswith(b"HTTP/1.1 502 ") and b"database path" not in wire, "unsafe error")
            results.append(wire)
        return results


def ws_errors(binary):
    with relay(binary) as server:
        cases = []
        for opcode, payload, options in [
            (3, b"", {}), (1, b"\xff", {}), (0, b"orphan", {}),
            (9, b"invalid", {"fin": False}), (2, b"unmasked", {"masked": False}),
            (8, b"\x03\xee", {}), (8, b"\x03\xe8reason", {}), (8, b"x", {}),
        ]:
            ws = server.ws()
            ws.send(opcode, payload, **options)
            cases.append(ws.closed())
        ws = server.ws()
        ws.sock.sendall(frame_header(2, CONTROL_LIMIT + 1))
        cases.append(ws.closed())
        identical("close codes", [1002, 1007, 1002, 1002, 1002, None, 1000, None, 1009],
                  [code for code, _ in cases])
        identical("wire message limit", (1009, ""), cases[-1])
        return cases


def concurrent(binary):
    with relay(binary) as server:
        host, _ = server.host()
        seen = set()
        sockets = [server.send(f"GET /s/test/{i} HTTP/1.1\r\n\r\n".encode()) for i in range(16)]
        requests = [host.recv("req") for _ in sockets]
        refused = server.http(b"GET /s/test/overflow HTTP/1.1\r\n\r\n")
        require(refused.startswith(b"HTTP/1.1 429 "), "pending request limit")
        client = None
        for req in reversed(requests):
            uid, client, obj = normalize(req, seen, client)
            host.json(res(uid, obj["path"].encode()))
        replies = [response(s) for s in sockets]
        for i, body in enumerate(replies):
            require(body.endswith(f"\r\n\r\n/{i}".encode()), "crossed concurrent responses")
        channels = []
        for i in range(32):
            link = server.ws(f"/s/test/ws/{i}")
            uid, _, _ = normalize(host.recv("ws-open"), seen, client)
            channels.append((link, uid))
        excess = server.ws("/s/test/ws/refused")
        limit = excess.closed()
        identical("channel limit", (1013, "relay admission limit"), limit)
        for i, (link, uid) in enumerate(channels):
            link.send(2, bytes([i]))
            identical("channel envelope", (2, envelope(uid, bytes([i]))), host.read())
        return refused, replies, limit


def oversized(binary):
    with relay(binary) as server:
        host, _ = server.host()
        visitor = server.ws("/s/test/large")
        msg = host.recv("ws-open")
        size = CONTROL_LIMIT - 3 - 128 + 1
        visitor.sock.sendall(frame_header(2, size))
        chunk = b"\xb7" * 65536
        while size:
            n = min(len(chunk), size)
            visitor.sock.sendall(chunk[:n])
            size -= n
        closed = visitor.closed()
        identical("channel oversize", (1009, OVERSIZE), closed)
        identical("host close reason", dict(t="ws-close", id=msg["id"], reason=OVERSIZE), host.recv("ws-close"))
        host.send(9, b"still-live")
        identical("control socket survived", (10, b"still-live"), host.read())
        return closed


def shutdown(binary):
    with relay(binary) as server:
        pending = server.send(b"GET /partial")
        host, _ = server.host()
        waiting = server.send(b"POST /s/test/api HTTP/1.1\r\nContent-Length: 10000\r\n\r\nx")
        host.sock.sendall(frame_header(2, 1024) + b"x")
        status = server.terminate()
        for conn in (pending, waiting, host.sock):
            require(not response(conn), "shutdown leaked data")
        return status


def benchmark(binary, root, env):
    with relay(binary) as server:
        host, _ = server.host()
        visitor = server.ws("/s/test/bench")
        uid = host.recv("ws-open")["id"]
        wire = frame(2, bytes(range(256)) * 4)
        iterations = 256
        started = time.perf_counter_ns()
        for _ in range(iterations):
            visitor.sock.sendall(wire)
            identical("benchmark WS", (2, envelope(uid, bytes(range(256)) * 4)), host.read())
        return "frames_per_s", iterations * 1e9 / (time.perf_counter_ns() - started)


def version_timeout(binary):
    with relay(binary) as server:
        waiting = server.ws()
        waiting.json(DEFAULT | {"protocolVersion": 2})
        waiting.json(DEFAULT | {"protocolVersion": 4})
        waiting.send(9, b"version")
        identical("no registration ack for a mismatched protocol", (10, b"version"), waiting.read())
        offline = server.http(b"GET /s/test/api HTTP/1.1\r\n\r\n")
        require(offline.startswith(b"HTTP/1.1 502 "), "incompatible host admitted")
        closed = waiting.closed()
        identical("registration deadline", (1008, "host must register first"), closed)
        return closed, offline


def stream_abort(binary):
    with relay(binary) as server:
        host, _ = server.host()
        visitor = server.send(b"GET /s/test/stalled HTTP/1.1\r\n\r\n")
        uid = host.recv("req")["id"]
        host.json(dict(t="res-open", id=uid, status=200, headers={}))
        stream = visitor.makefile("rb")
        server.stack.callback(stream.close)
        head = bytearray()
        while not head.endswith(b"\r\n\r\n"):
            part = stream.readline()
            require(part, "stream missing response headers")
            head.extend(part)
        host.json(dict(t="res-chunk", id=uid, body=base64.b64encode(b"z" * 1048577).decode()))
        identical("bounded stream cancellation", dict(t="req-cancel", id=uid), host.recv("req-cancel"))
        identical("truncated stream has no terminator", b"", stream.read())
        # A separate pending stream must be retired on loss of this control link.
        next_visitor = server.send(b"GET /s/test/next HTTP/1.1\r\n\r\n")
        uid = host.recv("req")["id"]
        host.json(dict(t="res-open", id=uid, status=200, headers={}))
        host.send(9, b"ordered")
        identical("response order", (10, b"ordered"), host.read())
        host.close()
        require(b"0\r\n\r\n" not in response(next_visitor), "broken stream reported success")
        return bytes(head)
