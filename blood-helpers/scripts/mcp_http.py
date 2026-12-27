"""Loopback HTTP, streamable HTTP and legacy SSE fixtures for MCP tests."""
import contextlib
import http.server
import json
import queue
import ssl
import threading
import time

from lab import compact, require


class Fixture(http.server.ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False

    def __init__(self, mode, pki=None, certificate="local", rotate=None):
        super().__init__(("127.0.0.1", 0), Handler)
        self.calls = []
        self.connections = 0
        self.resumed = 0
        self.mode = mode
        self.events = queue.Queue()
        self.stopping = threading.Event()
        self.entered = threading.Event()
        self.release = threading.Event()
        self.errors = []
        self.schema = None
        self.endpoint = "/post"
        self.tls = self.replacement = None
        if pki:
            self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            self.tls.load_cert_chain(pki / (certificate + ".pem"), pki / (certificate + ".key"))
            if rotate:
                replacement = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                replacement.load_cert_chain(pki / "mismatch.pem", pki / "mismatch.key")

                if rotate == "context":
                    # The replacement has independent TLS session ticket keys.
                    self.replacement = replacement
                else:
                    require(rotate == "certificate", "unexpected rotation policy")

                    # Keep the ticket keys. A resumed handshake can bypass
                    # the replacement certificate, even on a new socket.
                    def select_certificate(connection, _name, _context):
                        if self.calls:
                            connection.context = replacement
                    self.tls.set_servername_callback(select_certificate)
        self.url = f"{'https' if pki else 'http'}://127.0.0.1:{self.server_port}/mcp"

    def get_request(self):
        if self.mode == "slow-handshake" and not self.entered.is_set():
            # The first TCP handshake is complete. Hold the server side of
            # TLS beyond the reconnect timeout but within the probe budget.
            self.entered.set()
            time.sleep(10.5)
        connection, address = super().get_request()
        if self.tls:
            context = self.replacement if self.replacement and self.calls else self.tls
            connection = context.wrap_socket(connection, server_side=True)
            self.resumed += int(connection.session_reused)
        self.connections += 1
        return connection, address

    def handle_error(self, request, client_address):
        import sys
        error = sys.exc_info()[1]
        if not isinstance(error, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, ssl.SSLError)):
            self.errors.append(repr(error))


@contextlib.contextmanager
def fixture(mode="normal", **kwargs):
    server = Fixture(mode, **kwargs)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
    thread.start()
    try:
        yield server
    finally:
        server.release.set()
        server.stopping.set()
        server.events.put(None)
        server.shutdown()
        thread.join(timeout=3)
        server.server_close()
        require(not thread.is_alive() and not server.errors, f"MCP fixture failed: {server.errors}")


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def record(self, data=None):
        keys = ["authorization", "mcp-session-id", "mcp-protocol-version", "x-test"]
        self.server.calls.append((self.command, self.path, {k: self.headers[k] for k in keys if k in self.headers}, data))

    def reply(self, body=b"", status=200, mime="application/json", headers=()):
        if not isinstance(body, bytes):
            body = compact(body)
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        keep_alive = self.server.mode == "keep-alive"
        self.send_header("Connection", "keep-alive" if keep_alive else "close")
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)
        self.close_connection = not keep_alive

    def challenge(self):
        if self.server.mode not in ("forbidden", "oauth", "basic", "bearer", "auth"):
            return False
        value = {"oauth": 'Bearer resource_metadata="PRIVATE_TOKEN"',
                 "basic": "Basic realm=PRIVATE_TOKEN", "bearer": "Bearer PRIVATE_TOKEN"}.get(self.server.mode)
        headers = [("WWW-Authenticate", value)] if value else []
        self.reply(b"PRIVATE_TOKEN", 403 if self.server.mode in ("forbidden", "oauth") else 401, headers=headers)
        return True

    def do_GET(self):
        self.record()
        if self.challenge():
            return
        if self.server.mode == "reconnect":
            attempt = sum(c[0] == "GET" for c in self.server.calls)
            if attempt == 1:
                self.reply(status=503)
                return
            if attempt > 2:
                self.server.entered.set()
                require(self.server.release.wait(timeout=5), "replacement SSE endpoint was not released")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(b": hello\r\nevent: endpoint\r\ndata: " + self.server.endpoint.encode() + b"\r\n\r\n")
        self.wfile.flush()
        self.close_connection = True
        while not self.server.stopping.is_set():
            try:
                item = self.server.events.get(timeout=0.1)
            except queue.Empty:
                continue
            if item is None:
                break
            self.wfile.write(b"event: message\ndata: " + compact(item) + b"\n\n")
            self.wfile.flush()

    def do_DELETE(self):
        self.record()
        self.reply(status=204)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        data = json.loads(raw)
        self.record(data)
        if self.challenge():
            return
        mode = self.server.mode
        method = data.get("method")
        if mode == "discover-once" and method == "tools/list":
            self.server.mode = "normal"
            self.reply(status=503)
            return
        if mode == "probe-events" and method == "initialize":
            # Multiple valid, individually small events exceed the probe's
            # cumulative HTTP limit. Each piece fits the receive buffer.
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            block = b": " + b"a" * 32764 + b"\n\n"
            for _ in range(321):
                self.wfile.write(b"8000\r\n" + block + b"\r\n")
            final = b"data: " + compact(dict(id=data["id"], jsonrpc="2.0", result={
                "protocolVersion": "2025-11-25", "capabilities": {}})) + b"\n\n"
            self.wfile.write(f"{len(final):x}\r\n".encode() + final + b"\r\n0\r\n\r\n")
            self.close_connection = True
            return
        if mode == "notify" and method == "notifications/tick":
            self.reply({"jsonrpc": "2.0", "id": 4001, "method": "ping"})
            return
        if mode == "saturate" and method == "notifications/tick":
            self.server.release.wait(timeout=6)
        if "id" not in data or method is None:
            self.reply(status=202)
            return
        if (mode == "hold" or (mode == "hold-first" and data.get("id") == 1)) and method == "initialize":
            self.server.entered.set()
            require(self.server.release.wait(timeout=15), "host probe observation timed out")
        if method == "pause":
            self.server.entered.set()
            self.server.release.wait(timeout=5)
        if method in ("oversize-sse", "oversize-json"):
            self.send_response(200)
            mime = "text/event-stream" if method == "oversize-sse" else "application/json"
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(67108865))
            self.send_header("Connection", "close")
            self.end_headers()
            block = b"x" * 65536
            for _ in range(1024):
                self.wfile.write(block)
            self.wfile.write(b"x")
            self.close_connection = True
            return
        if method == "large-sse":
            self.reply(b'data: {"id":11,"result":"' + b"x" * (10 * 1024 * 1024 + 1) + b'"}\n\n',
                       mime="text/event-stream")
            return
        if method == "partial":
            self.reply(b'event: message\r\ndata: {"id":11,\r\ndata: "result":{"last":true}}',
                       mime="text/event-stream")
            return
        once = (mode == "call-fail" and method == "tools/call" and
                len([c for c in self.server.calls if c[3] and c[3].get("method") == method]) == 1)
        if mode == "failure" or method == "fail" or (mode == "list-fail" and method == "tools/list") or once:
            self.reply(b"PRIVATE_TOKEN", status=503)
            return
        if method == "malformed":
            self.reply(b"{not-json}")
            return
        if method == "note":
            self.reply({"jsonrpc": "2.0", "method": "notifications/tick"})
            return
        if mode == "upstream-error" and method == "tools/call":
            self.reply(status=202)
            self.server.events.put({"jsonrpc": "2.0", "id": data["id"],
                                    "error": {"code": -32000, "message": "upstream exploded"}})
            return
        if method == "null":
            self.reply(b"null")
            return
        if method == "empty":
            self.reply(status=204)
            return
        if method == "raw":
            self.reply(b' { "jsonrpc": "2.0", "id": ' + compact(data["id"]) + b', "result": { "n": 1.2300, "s": "\\u0041" }} ')
            return
        result = {}
        if method == "initialize":
            result = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                      "serverInfo": {"name": "local", "version": "0.1"}}
        elif method == "tools/list":
            if self.server.schema is not None:
                result = {"tools": [{"name": "schema", "description": "d", "inputSchema": self.server.schema}]}
            elif data.get("params", {}).get("cursor") == "more":
                result = {"tools": [{"name": "second", "inputSchema": {"type": "object"}}]}
            else:
                result = {"tools": [
                    {"name": "echo", "inputSchema": {"type": "object", "properties": {
                        "name": {"type": "string", "pattern": "["}}}},
                    {"name": "blocked"},
                    {"name": "app", "_meta": {"ui": {"visibility": ["app"]}}},
                    {"name": "invalid", "_meta": {"ui": {"visibility": ["model", "other"]}}},
                ], "nextCursor": "more"}
        elif method == "tools/call":
            result = {"content": [{"type": "text", "text": data["params"]["name"]}]}
        else:
            result = data.get("params", {})
        response = {"jsonrpc": "2.0", "id": data["id"], "result": result}
        headers = [("Mcp-Session-Id", "disposable")] if method == "initialize" and self.path == "/mcp" else []
        if mode == "interim" and method == "initialize":
            body = compact(response)
            self.wfile.write(b"HTTP/1.1 103 Early Hints\r\nMcp-Session-Id: provisional\r\n\r\n"
                             b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n")
            self.wfile.flush()
            time.sleep(0.08)
            self.wfile.write(b"Mcp-Session-Id: disposable\r\nConnection: close\r\nContent-Length: " +
                             str(len(body)).encode() + b"\r\n\r\n" + body)
            self.close_connection = True
        elif self.path == self.server.endpoint and mode != "inline":
            self.reply(status=202)
            self.server.events.put(response)
        elif method == "batch":
            self.reply([{"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}, response])
        elif method in ("stream", "live") or mode == "streamable":
            body = b": progress\r\nevent: message\r\ndata: " + compact(response) + b"\r\n\r\n"
            if method == "live":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
                self.server.release.wait(timeout=8)
                self.close_connection = True
            else:
                self.reply(body, mime="text/event-stream", headers=headers)
        else:
            self.reply(response, headers=headers)
