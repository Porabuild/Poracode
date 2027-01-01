"""Ephemeral loopback feed for the guarded desktop updater test."""

import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import sys
import time

asset = sys.argv[1]
payload = b"abc" * 32768
digest = base64.b64encode(hashlib.sha512(payload).digest()).decode()
manifest = f"""version: 9999.0.0
files:
  - url: {asset}
    sha512: {digest}
    size: {len(payload)}
""".encode()


class Feed(BaseHTTPRequestHandler):
    attempts = 0

    def do_GET(self):
        if self.path not in ("/" + asset, "/" + sys.argv[2]):
            self.send_error(404)
            return
        Feed.attempts += 1
        if Feed.attempts == 1:
            self.send_error(503)
            return
        data = payload if self.path == "/" + asset else manifest
        if Feed.attempts == 4:
            data = b"version: malformed"
        if Feed.attempts == 5:
            data = manifest.replace(b"9999.0.0", b"9999.0.1")
        if Feed.attempts == 6:
            data = b"x" * len(payload)
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data is payload:
            self.wfile.write(data[:4096])
            self.wfile.flush()
            time.sleep(0.15)
            data = data[4096:]
        self.wfile.write(data)


with HTTPServer(("127.0.0.1", 0), Feed) as feed:
    print(f"http://127.0.0.1:{feed.server_port}", flush=True)
    feed.timeout = 10
    for _ in range(6):
        feed.handle_request()
