"""Loopback-only checks for the two bounded hostd HTTP helper modes."""

import argparse
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_CONNECT(self):
        # Record the attempted tunnel, then reject it without forwarding.
        self.server.tunnel = (self.path, self.headers.get("Proxy-Authorization"))
        self.send_response(403)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path == "/cross":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:1/other")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif self.path == "/same":
            self.send_response(303)
            self.send_header("Location", "/chunked")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif self.path == "/chunked":
            self.send_response(200)
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"2\r\nhi\r\n1\r\n!\r\n0\r\n\r\n")
        else:
            self.send_error(404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(201)
        self.send_header("Set-Cookie", "a=b; Path=/")
        self.send_header("Set-Cookie", "c=d")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run(binary: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="poracode-download-") as tmp, HTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        root = Path(tmp)
        env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, PORACODE_BASE_DIR=tmp, DO_NOT_TRACK="1")
        url = f"http://127.0.0.1:{server.server_port}"

        def request(data, mode="--usage-http-stdio"):
            result = subprocess.run([str(binary), mode], input=json.dumps(data).encode(), cwd=root,
                                    env=env, capture_output=True, timeout=8, check=True)
            assert b"private-fixture" not in result.stdout + result.stderr
            return json.loads(result.stdout)

        try:
            encoded = base64.b64encode(b"\0\xff\x01").decode()
            reply = request(dict(url=url + "/binary", method="POST", bodyBase64=encoded))
            assert reply["status"] == 201 and reply["bodyBase64"] == encoded, reply
            assert reply["setCookies"] == ["a=b; Path=/", "c=d"], reply
            assert reply["headers"]["set-cookie"] == "a=b; Path=/, c=d", reply
            reply = request(dict(url=url + "/cross", headers={"Authorization": "Bearer private-fixture"}))
            assert reply == {"error": "cross-origin-redirect-disallowed"}, reply
            assert request(dict(url=url + "/cross", redirect="manual"))["status"] == 302
            assert request(dict(url=url + "/same"))["bodyBase64"] == "aGkh"
            assert request(dict(url=url + "/chunked", maxResponseBytes=2)) == {"error": "response-too-large"}
            # Even a broken implementation can only reach a local listener.
            target = f"0.0.0.0:{server.server_port}"
            probe = dict(url=f"https://{target}/private", method="POST")
            env.update(NODE_USE_ENV_PROXY="1", HTTPS_PROXY="invalid-private-fixture")
            assert request(probe) == {"error": "invalid-proxy"}
            env.update(HTTPS_PROXY=f"  http://private-fixture:pass@127.0.0.1:{server.server_port}  ")
            assert request(probe) == {"error": "request-failed"}
            expected = "Basic " + base64.b64encode(b"private-fixture:pass").decode()
            assert server.tunnel == (target, expected)
            del env["HTTPS_PROXY"], env["NODE_USE_ENV_PROXY"]
            dest = root / "existing.bin"
            dest.write_bytes(b"keep")
            temp = root / ".poracode-download-fixture.tmp"
            data = dict(url=url + "/download", destPath=str(dest), tempPath=str(temp), maxBytes=3)
            for origin in [url + "/download", "https://127.0.0.1/x", "https://private-fixture@example.test/"]:
                data["url"] = origin
                reply = request(data, "--runtime-download-stdio")
                assert reply["kind"] == "error" and reply["code"] == "invalid-url", reply
                assert not temp.exists() and dest.read_bytes() == b"keep"
            data.update(url="https://example.test/x", tempPath=str(root / "bad.tmp"))
            assert request(data, "--runtime-download-stdio")["code"] == "invalid-request"
            data.update(tempPath=str(temp))
            temp.write_bytes(b"busy")
            assert request(data, "--runtime-download-stdio")["code"] == "destination-unavailable"
            assert temp.read_bytes() == b"busy" and dest.read_bytes() == b"keep"
        finally:
            server.shutdown()
            thread.join()
    print("OK: usage HTTP binary bodies, cookies, redirect isolation, proxy errors and limits, runtime staging guards")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    run(parser.parse_args().binary.resolve())
