"""Loopback-only HTTPS and helper launch contracts. No system trust changes."""

from __future__ import annotations

import base64
import contextlib
import gzip
import hashlib
import http.server
import importlib.util
import json
import os
import shutil
import ssl
import subprocess as sp
import sys
import tempfile
import threading
import zlib
from pathlib import Path

from equivalence import equivalent

PAYLOAD = b"forge payload\x00\xff"
# A one-block Brotli stream for PAYLOAD.
BROTLI = bytes.fromhex("0b0780666f726765207061796c6f616400ff03")
SENTINEL = "synthetic-authorization-sentinel"


def certificates():
    script = Path(__file__).resolve().parents[3] / "scripts" / "tls_fixture.py"
    spec = importlib.util.spec_from_file_location("forge_tls", script)
    fixture = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    return fixture.certificates()


@contextlib.contextmanager
def server(handler, pki=None, identity="local"):
    with http.server.HTTPServer(("127.0.0.1", 0), handler) as httpd:
        httpd.requests = []
        httpd.encodings = []
        if pki:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(pki / f"{identity}.pem", pki / f"{identity}.key")
            httpd.socket = context.wrap_socket(httpd.socket, server_side=True)
        worker = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02})
        worker.start()
        try:
            yield httpd
        finally:
            httpd.shutdown()
            worker.join(timeout=3)
            if worker.is_alive():
                raise RuntimeError("local forge server failed to stop")


class Origin(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def handle_api(self):
        self.server.encodings.append(self.headers.get("Accept-Encoding", ""))
        n = int(self.headers.get("Content-Length", "0"))
        self.server.requests.append(
            (
                self.command,
                self.path,
                self.headers.get("Authorization"),
                self.headers.get("Proxy-Authorization"),
                self.rfile.read(n),
            )
        )
        status = {"/go": 302, "/failure": 429}.get(self.path, 200)
        self.send_response_only(status)
        if self.path == "/go":
            self.send_header("Location", self.server.location)
        self.send_header("Link", "first")
        self.send_header("link", "second")
        data = PAYLOAD
        if self.path == "/gzip":
            self.send_header("Content-Encoding", "gzip")
            data = gzip.compress(data)
        if self.path == "/oversized":
            self.send_header("Content-Encoding", "gzip")
            encoder = zlib.compressobj(wbits=31)
            unit = b"x" * (1024 * 1024)
            data = b"".join(encoder.compress(unit) for _ in range(50))
            data += encoder.compress(b"z") + encoder.flush()
        if self.path == "/br":
            self.send_header("Content-Encoding", "br")
            data = BROTLI
        if self.path == "/invalid":
            self.send_header("X-Bad", "unprintable-\xff")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    do_GET = do_POST = do_DELETE = do_PUT = do_PATCH = do_HEAD = do_OPTIONS = handle_api

    def do_CONNECT(self):
        self.server.requests.append(
            (
                self.path,
                self.headers.get("Authorization"),
                self.headers.get("Private-Token"),
                self.headers.get("Proxy-Authorization"),
            )
        )
        self.send_response_only(403)
        self.send_header("Content-Length", "0")
        self.end_headers()


def compare_forge(rust, blood, folder, env):
    count = 0

    def compare(request, expected, distro=False, **variables):
        nonlocal count
        cmd = "forge-distro" if distro else "forge"
        data = request if isinstance(request, bytes) else json.dumps(request).encode()
        responses = []
        for binary in (rust, blood):
            proc = sp.run(
                [binary, cmd],
                input=data,
                capture_output=True,
                timeout=35,
                cwd=folder,
                env={**env, **variables},
                check=True,
            )
            assert not proc.stderr and SENTINEL.encode() not in proc.stdout
            responses.append(json.loads(proc.stdout))
        assert equivalent(responses[0], responses[1]), (count, responses)
        reply = responses[0]
        if isinstance(expected, str):
            assert reply == {"ok": False, "error": expected}, (count, reply)
        else:
            assert reply["ok"] and reply["status"] == expected
        count += 1
        return reply

    # Both processes must report a failed write, not die from SIGPIPE.
    for binary in (rust, blood):
        reader, writer = os.pipe()
        os.close(reader)
        try:
            proc = sp.run(
                [binary, "forge"],
                input=b"not-json",
                stdout=writer,
                stderr=sp.PIPE,
                timeout=5,
                cwd=folder,
                env=env,
                check=False,
            )
            assert proc.returncode == 1 and SENTINEL.encode() not in proc.stderr
        finally:
            os.close(writer)
    count += 1
    compare(b"not-json", "invalid-request")
    compare(b"x" * (8 * 1024 * 1024 + 1), "request-too-large")
    compare({"url": "http://127.0.0.1", "method": "GET", "headers": {}}, "request-failed")
    compare({"url": "https://127.0.0.1", "method": "GET", "headers": {}, "unknown": 1}, "invalid-request")
    compare(
        {"url": "https://127.0.0.1", "method": "GET", "headers": {}, "noProxy": "*"},
        "invalid-request",
        distro=True,
    )

    with (
        certificates() as pki,
        server(Origin, pki) as api,
        server(Origin, pki, "mismatch") as wrong,
        server(Origin) as proxy,
        server(Origin, pki) as receiver,
    ):
        base = f"https://127.0.0.1:{api.server_port}"
        api.location = f"https://127.0.0.1:{receiver.server_port}/redirected"
        roots = {"NODE_EXTRA_CA_CERTS": str(pki / "ca.pem")}
        headers = {"Authorization": SENTINEL, "Private-Token": SENTINEL}
        get = {"url": base, "method": "GET", "headers": headers}
        compare(get, "request-failed")
        compare({**get, "url": f"https://127.0.0.1:{wrong.server_port}"}, "request-failed", **roots)
        compare(get, "request-failed", NODE_EXTRA_CA_CERTS=str(folder / "missing-ca"))
        compare({**get, "headers": {"X-Split": "unsafe\r\n" + SENTINEL}}, "request-failed", **roots)
        assert not api.requests and not wrong.requests

        compare(get, 200, **roots)
        assert api.encodings[:2] == ["gzip, br", "gzip, br"]
        routes = [("/failure", 429), ("/gzip", 200), ("/br", 200), ("/go", 302)]
        for path, code in routes:
            result = compare({**get, "url": base + path}, code, **roots)
            assert result["headers"]["link"] == "first, second"
            assert base64.b64decode(result["bodyBase64"]) == PAYLOAD
            assert not receiver.requests, "redirect forwarded"
        for method in ["POST", "PUT", "DELETE", "PATCH"]:
            result = compare({**get, "method": method, "body": "a\x00😀"}, 200, **roots)
            assert api.requests[-2:] == [(method, "/", SENTINEL, None, "a\x00😀".encode())] * 2
        compare({**get, "method": "OPTIONS"}, 200, **roots)
        compare({**get, "method": "HEAD"}, 200, **roots)
        compare({**get, "url": base + "/invalid"}, "request-failed", **roots)
        compare({**get, "url": base + "/oversized"}, "request-failed", **roots)
        assert all(item[2] == SENTINEL and item[3] is None for item in api.requests)

        endpoint = f"http://local:p%40ss@127.0.0.1:{proxy.server_port}"
        compare({**get, "proxyUrl": endpoint, "noProxy": f"127.0.0.1:{api.server_port}"}, 200, **roots)
        compare({**get, "proxyUrl": endpoint, "noProxy": "127.0.0.1-127.0.0.2"}, 200, **roots)
        compare(get, 200, distro=True, HTTPS_PROXY=endpoint, **roots)
        compare(get, 200, HTTPS_PROXY=endpoint, NODE_USE_ENV_PROXY="1", **roots)
        assert not proxy.requests
        compare(get, "request-failed", distro=True, HTTPS_PROXY=endpoint, NODE_USE_ENV_PROXY="1", **roots)
        assert len(proxy.requests) == 2, "expected one CONNECT per implementation"
        assert all(x[1] is None and x[2] is None for x in proxy.requests), "API credentials reached CONNECT"
        assert proxy.requests[0] == proxy.requests[1], "different proxy authorization"
        assert proxy.requests[0][-1] == "Basic " + base64.b64encode(b"local:p@ss").decode()
    return count


def check(rust: Path, blood: Path) -> int:
    with tempfile.TemporaryDirectory(prefix="forge-pair-") as tmp:
        folder = Path(tmp).resolve()
        env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR", "LANG") if k in os.environ}
        env.update(
            HOME=tmp,
            USERPROFILE=tmp,
            TMPDIR=tmp,
            TMP=tmp,
            TEMP=tmp,
            PORACODE_BASE_DIR=os.environ["PORACODE_BASE_DIR"],
            BLOOD_THREADS="3",
        )
        commands = [[rust, "helpers"], [blood]]

        def compare(inputs, expected=None):
            data = b"".join(json.dumps(item).encode() + b"\n" for item in inputs)
            outputs = []
            for command in commands:
                proc = sp.run(
                    command, input=data, cwd=folder, env=env, capture_output=True, timeout=30, check=True
                )
                assert not proc.stderr
                outputs.append([json.loads(line) for line in proc.stdout.splitlines()])
            assert equivalent(outputs[0], outputs[1]) and len(outputs[0]) == len(inputs), outputs
            if expected:
                assert all(outputs[0][0]["status"].get(key) == value for key, value in expected.items())
                assert SENTINEL not in json.dumps(outputs[0][0]["status"])
            return len(inputs)

        count = 0
        for saved in ["{", "{}", '{"bloodHelpersBackend":"future"}', '{"bloodHelpersBackend":"blood"}']:
            (folder / "settings.json").write_text(saved)
            count += compare([{"op": "saved", "path": tmp}])
        count += compare(
            [{"op": "resolve", "path": tmp, "requested": True}, {"op": "probe", "path": str(folder / "absent")}]
        )
        if os.name == "posix":
            script = folder / "test helper"
            script.write_text("#!/bin/sh\nprintf 'hello\\n'\n")
            script.chmod(0o700)
            count += compare([{"op": "probe", "path": str(script), "max": n} for n in (5, 6, 65536)])
        if os.environ.get("PORACODE_TEST_RESOURCES"):
            root = os.environ["PORACODE_TEST_RESOURCES"]
            count += compare(
                [
                    dict(op="resolve", path=root, requested=True, **opts)
                    for opts in ({}, {"forced": True}, {"fallback": True})
                ]
            )
            # Damage only a temporary copy. An attempted preflight cannot
            # select a partial installation or expose a raw helper response.
            cloned = folder / "resources"
            tree = cloned / "blood-helpers"
            shutil.copytree(Path(root) / "blood-helpers", tree)
            request = [{"op": "resolve", "path": str(cloned), "requested": True}]
            slot = tree / "wsl-helpers" / "git-helper"
            path = next(slot.glob("*/poracode-git-helper" + (".exe" if os.name == "nt" else "")))
            path.unlink()
            count += compare(request, {"activeBackend": "rust", "fallbackReason": "missing", "helpers": []})
            path.write_bytes(b"damaged")
            count += compare(request, {"activeBackend": "rust", "fallbackReason": "invalid", "helpers": []})
            if os.name == "posix":
                manifest_path = slot / "manifest.json"
                manifest = json.loads(manifest_path.read_text())
                record = manifest["artifacts"][path.parent.name]
                reply = {
                    **{k: manifest[k] for k in ("helper", "helperVersion", "protocolVersion")},
                    "platform": sys.platform,
                    "arch": "arm64" if os.uname().machine in ("arm64", "aarch64") else "x64",
                    "private": SENTINEL,
                }
                script = (
                    f"#!/bin/sh\n[ -z \"$HOME$PORACODE_BASE_DIR\" ] || exit 1\necho '{json.dumps(reply)}'\n"
                ).encode()
                path.write_bytes(script)
                path.chmod(0o700)
                record.update(bytes=len(script), sha256=hashlib.sha256(script).hexdigest())
                manifest_path.write_text(json.dumps(manifest))
                count += compare(request, {"activeBackend": "blood"})
                path.unlink()
                path.symlink_to("/bin/sh")
                count += compare(request, {"activeBackend": "rust", "fallbackReason": "missing", "helpers": []})
        return count + compare_forge(rust, blood, folder, env)
