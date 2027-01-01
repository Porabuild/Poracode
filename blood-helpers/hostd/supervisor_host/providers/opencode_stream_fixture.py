"""Private authenticated server for scripts/test_http_stream.py."""

import base64
import json
import os
import queue
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


def main():
    if "--version" in sys.argv:
        print("1.2.3")
        return
    assert sys.argv[1:] == ["serve", "--hostname=127.0.0.1", "--port=0", "--print-logs"]
    password = os.environ["OPENCODE_SERVER_PASSWORD"]
    assert password
    auth = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
    events = queue.Queue()
    subscribed = threading.Event()
    resumed = threading.Event()
    policy_set = threading.Event()

    def emit(kind, **fields):
        events.put(dict(type=kind, data=dict(sessionID="owned", **fields)))

    class Server(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def request_body(self):
            assert self.headers["Authorization"] == auth
            assert subscribed.is_set()
            length = int(self.headers.get("Content-Length", "0"))
            return json.loads(self.rfile.read(length) or b"{}")

        def respond(self, doc=None):
            data = b"" if doc is None else json.dumps(doc).encode()
            self.send_response(204 if doc is None else 200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path == "/api/event":
                assert self.headers["Authorization"] == auth
                assert self.headers["Accept"] == "text/event-stream"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                subscribed.set()
                self.end_headers()
                while True:
                    message = events.get()
                    self.wfile.write(b"data: " + json.dumps(message).encode() + b"\n\n")
            else:
                assert self.path == "/api/session/owned"
                self.request_body()
                resumed.set()
                self.respond({"data": {"id": "owned"}})

        def do_PATCH(self):
            assert urlsplit(self.path).path == "/api/session/owned"
            rules = self.request_body()["permissions"]
            assert rules[0]["effect"] == "ask"
            policy_set.set()
            self.respond()

        def do_PUT(self):
            assert self.path.startswith("/api/experimental/mcp/")
            assert policy_set.is_set()
            assert self.request_body()["config"]["type"] in ("remote", "local")
            self.respond()

        def do_POST(self):
            body = self.request_body()
            if self.path == "/api/session":
                assert os.path.samefile(body["location"]["directory"], os.getcwd())
                self.respond({"data": {"id": "owned"}})
            elif self.path == "/api/session/owned/agent":
                assert policy_set.is_set() and body["agent"] == "build"
                self.respond()
            elif self.path == "/api/session/owned/prompt":
                assert policy_set.is_set()
                self.respond()
                if body["text"] == "redirect":
                    assert body["delivery"] == "steer"
                    emit("session.text.delta", delta="steered")
                else:
                    assert body["text"] == "hello"
                    events.put(dict(type="session.text.delta", data=dict(sessionID="foreign", delta="wrong-thread")))
                    emit("session.text.delta", delta="resumed" if resumed.is_set() else "initial")
                    if resumed.is_set():
                        emit("session.execution.succeeded")
            elif self.path == "/api/session/owned/interrupt":
                self.respond({"interrupted": True})
                emit("session.execution.interrupted")
            else:
                self.send_error(404)

    with ThreadingHTTPServer(("127.0.0.1", 0), Server) as server:
        print(f"server listening at http://127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
