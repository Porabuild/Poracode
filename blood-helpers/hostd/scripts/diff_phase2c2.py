#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2C-2 relay client, remote HTTP bridge, and cross-host read relay."""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import http.server
import json
import os
import socket
import socketserver
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import WS_GUID, err_code, http_req, make_self_signed_cert, stop_hostd  # noqa: E402


class BridgeServers:
    def __init__(self, cert: Path, key: Path) -> None:
        outer = self

        class TargetHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/plain":
                    body = b"hello-plain"
                    self.send_response(200, "OK")
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/gz":
                    body = gzip.compress(b"hello-gzip-bridge")
                    self.send_response(200, "OK")
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/def":
                    body = zlib.compress(b"hello-deflate-bridge")
                    self.send_response(200, "OK")
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Encoding", "deflate")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/br":
                    body = base64.b64decode(outer.br_payload_b64)
                    self.send_response(200, "OK")
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Encoding", "br")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/redir":
                    self.send_response(302, "Found")
                    self.send_header("Location", f"http://127.0.0.1:{outer.port_b}/final")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif self.path == "/final":
                    hdrs = {
                        "auth": self.headers.get("Authorization"),
                        "cookie": self.headers.get("Cookie"),
                        "keep": self.headers.get("X-Keep"),
                    }
                    body = json.dumps(hdrs, sort_keys=True).encode("utf-8")
                    self.send_response(200, "OK")
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404, "Not Found")
                    self.send_header("Content-Length", "0")
                    self.end_headers()

            def do_POST(self) -> None:
                n = int(self.headers.get("Content-Length", "0"))
                data = self.rfile.read(n)
                self.send_response(200, "OK")
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args: object) -> None:
                pass

        class ThreadedTCP(socketserver.ThreadingMixIn, socketserver.TCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.srv_a = ThreadedTCP(("127.0.0.1", 0), TargetHandler)
        self.port_a = self.srv_a.server_address[1]
        self.srv_b = ThreadedTCP(("127.0.0.1", 0), TargetHandler)
        self.port_b = self.srv_b.server_address[1]
        self.srv_tls = ThreadedTCP(("127.0.0.1", 0), TargetHandler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(cert), keyfile=str(key))
        self.srv_tls.socket = ctx.wrap_socket(self.srv_tls.socket, server_side=True)
        self.port_tls = self.srv_tls.server_address[1]
        self.br_payload_b64 = subprocess.check_output(
            ["bun", "-e", 'console.log(require("zlib").brotliCompressSync(Buffer.from("hello-brotli-bridge")).toString("base64"))'],
            text=True,
        ).strip()

    def start(self) -> None:
        for s in (self.srv_a, self.srv_b, self.srv_tls):
            threading.Thread(target=s.serve_forever, daemon=True).start()

    def stop(self) -> None:
        for s in (self.srv_a, self.srv_b, self.srv_tls):
            s.shutdown()
            s.server_close()


def read_until_kind(proc: subprocess.Popen[str], target_kind: str) -> list[dict]:
    frames: list[dict] = []
    while True:
        line = proc.stdout.readline()
        assert line, f"unexpected EOF waiting for {target_kind}"
        obj = json.loads(line)
        frames.append(obj)
        if obj.get("kind") == target_kind:
            return frames


def send_frame(proc: subprocess.Popen[str], obj: dict | str) -> None:
    line = obj if isinstance(obj, str) else json.dumps(obj)
    proc.stdin.write(line + "\n")
    proc.stdin.flush()


def exercise_bridge(binary: Path, srvs: BridgeServers, fp: str, label: str) -> dict:
    proc = subprocess.Popen(
        [str(binary), "--remote-http-bridge-v1"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        ready = json.loads(proc.stdout.readline())
        assert ready == {"kind": "ready", "v": 3}, f"{label} ready: {ready}"

        send_frame(proc, "not-json")
        # 1. Plain GET
        r1 = "11111111-1111-4111-8111-111111111111"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r1, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/plain", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r1, "bytes": 4096})
        f1 = read_until_kind(proc, "settled")
        assert f1[0]["status"] == 200 and base64.b64decode(f1[1]["dataBase64"]) == b"hello-plain", f"{label} plain: {f1}"
        assert f1[-1]["outcome"] == "completed" and f1[-1]["receivedBytes"] == 11

        # 2. Gzip GET (strips content-encoding/content-length)
        r2 = "22222222-2222-4222-8222-222222222222"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r2, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/gz", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r2, "bytes": 4096})
        f2 = read_until_kind(proc, "settled")
        h2 = {k: v for k, v in f2[0]["headers"]}
        assert "content-encoding" not in h2 and "content-length" not in h2, f"{label} gz hdrs: {h2}"
        assert base64.b64decode(f2[1]["dataBase64"]) == b"hello-gzip-bridge"

        # 3. Deflate GET
        r3 = "33333333-3333-4333-8333-333333333333"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r3, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/def", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r3, "bytes": 4096})
        f3 = read_until_kind(proc, "settled")
        h3 = {k: v for k, v in f3[0]["headers"]}
        assert "content-encoding" not in h3 and "content-length" not in h3
        assert base64.b64decode(f3[1]["dataBase64"]) == b"hello-deflate-bridge"

        # 3b. Brotli GET
        r3b = "3b3b3b3b-3b3b-4b3b-8b3b-3b3b3b3b3b3b"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r3b, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/br", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r3b, "bytes": 4096})
        f3b = read_until_kind(proc, "settled")
        h3b = {k: v for k, v in f3b[0]["headers"]}
        assert "content-encoding" not in h3b and "content-length" not in h3b, f"{label} br hdrs: {h3b}"
        assert base64.b64decode(f3b[1]["dataBase64"]) == b"hello-brotli-bridge", f"{label} br: {f3b}"

        # 4. POST upload-grant / chunk / end + duplicate requestId check
        r4 = "44444444-4444-4444-8444-444444444444"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r4, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/echo", "method": "POST", "headers": {"content-type": "text/plain"}, "hasBody": True, "bodyBytes": 5})
        g4 = read_until_kind(proc, "upload-grant")
        assert g4[0]["bytes"] == 5, f"{label} grant: {g4}"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r4, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/plain", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0})
        dup = json.loads(proc.stdout.readline())
        assert dup["kind"] == "error" and dup["code"] == "protocol", f"{label} dup: {dup}"
        send_frame(proc, {"v": 3, "kind": "upload-chunk", "requestId": r4, "dataBase64": base64.b64encode(b"hello").decode()})
        send_frame(proc, {"v": 3, "kind": "upload-end", "requestId": r4})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r4, "bytes": 4096})
        f4 = read_until_kind(proc, "settled")
        assert f4[0]["status"] == 200 and base64.b64decode(f4[1]["dataBase64"]) == b"hello"

        # 5. Cross-origin 302 strips Authorization and Cookie
        r5 = "55555555-5555-4555-8555-555555555555"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r5, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/redir", "method": "GET", "headers": {"Authorization": "Bearer secret", "Cookie": "sid=abc", "X-Keep": "yes"}, "hasBody": False, "bodyBytes": 0})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r5, "bytes": 4096})
        f5 = read_until_kind(proc, "settled")
        echo_hdrs = json.loads(base64.b64decode(f5[1]["dataBase64"]))
        assert echo_hdrs == {"auth": None, "cookie": None, "keep": "yes"}, f"{label} redir hdrs: {echo_hdrs}"

        # 6. HTTPS certFingerprint match (200)
        r6 = "66666666-6666-4666-8666-666666666666"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r6, "generation": 1, "senderId": 7, "url": f"https://127.0.0.1:{srvs.port_tls}/plain", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0, "certFingerprint": fp})
        send_frame(proc, {"v": 3, "kind": "credit", "requestId": r6, "bytes": 4096})
        f6 = read_until_kind(proc, "settled")
        assert f6[0]["status"] == 200 and base64.b64decode(f6[1]["dataBase64"]) == b"hello-plain", f"{label} tls match: {f6}"

        # 7. HTTPS certFingerprint mismatch
        r7 = "77777777-7777-4777-8777-777777777777"
        bad_fp = ("0" if fp[0] != "0" else "1") + fp[1:]
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r7, "generation": 1, "senderId": 7, "url": f"https://127.0.0.1:{srvs.port_tls}/plain", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0, "certFingerprint": bad_fp})
        f7 = read_until_kind(proc, "settled")
        assert f7[0]["kind"] == "error" and f7[0]["code"] == "certificate_fingerprint_mismatch", f"{label} tls mismatch: {f7}"
        assert f7[-1]["outcome"] == "failed"

        # 8. certFingerprint on http:// -> network error
        r8 = "88888888-8888-4888-8888-888888888888"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r8, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/plain", "method": "GET", "headers": {}, "hasBody": False, "bodyBytes": 0, "certFingerprint": fp})
        f8 = read_until_kind(proc, "settled")
        assert f8[0]["kind"] == "error" and f8[0]["code"] == "network", f"{label} pin http: {f8}"

        # 9. bodyBytes > 64 MiB -> protocol violation in parser (matches Rust parse_inbound_line)
        r9 = "99999999-9999-4999-8999-999999999999"
        send_frame(proc, {"v": 3, "kind": "open", "requestId": r9, "generation": 1, "senderId": 7, "url": f"http://127.0.0.1:{srvs.port_a}/echo", "method": "POST", "headers": {}, "hasBody": True, "bodyBytes": 67108865})

        # 10. Final stats-query
        send_frame(proc, {"v": 3, "kind": "stats-query", "generation": 1, "queryId": 99})
        st_reply = read_until_kind(proc, "stats-reply")[-1]
        proc.stdin.close()
        proc.wait(timeout=5)
        assert proc.returncode == 0, f"{label} bridge exit: {proc.returncode}"
        return st_reply["stats"]
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def ws_recv_exact(conn: socket.socket, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise EOFError("socket closed")
        buf += chunk
    return buf


def ws_read_masked(conn: socket.socket) -> tuple[int, bytes]:
    b0, b1 = ws_recv_exact(conn, 2)
    op = b0 & 0x0F
    assert b1 & 0x80, "expected masked client frame"
    length = b1 & 0x7F
    if length == 126:
        length = struct.unpack("!H", ws_recv_exact(conn, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", ws_recv_exact(conn, 8))[0]
    mask = ws_recv_exact(conn, 4)
    raw = ws_recv_exact(conn, length)
    return op, bytes(raw[i] ^ mask[i % 4] for i in range(length))


def ws_send_unmasked(conn: socket.socket, op: int, payload: bytes) -> None:
    head = bytearray([0x80 | op])
    n = len(payload)
    if n < 126:
        head.append(n)
    elif n <= 65535:
        head.append(126)
        head.extend(struct.pack("!H", n))
    else:
        head.append(127)
        head.extend(struct.pack("!Q", n))
    conn.sendall(bytes(head) + payload)


def exercise_relay_and_cross_host(binary: Path, label: str) -> dict:
    import hmac
    origin_secret_raw = bytes([7] * 32)
    origin_secret = base64.urlsafe_b64encode(origin_secret_raw).rstrip(b"=").decode()
    server_id = "srv-diff-2c2"
    owner_id = hmac.new(origin_secret_raw, b"poracode-forward-origin-v1\x00" + server_id.encode(), hashlib.sha256).hexdigest()[:24]

    results: dict = {}
    ready_evt = threading.Event()

    def run_mock_relay(sock: socket.socket, reject_1008: bool) -> None:
        conn, _ = sock.accept()
        try:
            conn.settimeout(10)
            head = b""
            while b"\r\n\r\n" not in head:
                head += conn.recv(4096)
            lines = head.split(b"\r\n\r\n", 1)[0].decode("utf-8").split("\r\n")
            key = ""
            for line in lines[1:]:
                if line.lower().startswith("sec-websocket-key:"):
                    key = line.split(":", 1)[1].strip()
            accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
            conn.sendall(
                f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode()
            )
            op, payload = ws_read_masked(conn)
            assert op == 1
            reg = json.loads(payload)
            assert reg["t"] == "register" and reg["protocolVersion"] == 3 and reg["serverId"] == server_id
            if reject_1008:
                ws_send_unmasked(conn, 8, struct.pack("!H", 1008) + b"unauthorized")
                return
            registered = {
                "t": "registered",
                "serverId": server_id,
                "publicUrl": "https://relay.example.test/s/diff",
                "forwardOrigin": {"baseUrl": "https://fwd.example.test", "ownerId": owner_id},
            }
            ws_send_unmasked(conn, 1, json.dumps(registered).encode())
            ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": "h1", "method": "GET", "path": "/healthz", "headers": {}}).encode())
            _, r1 = ws_read_masked(conn)
            d1 = json.loads(r1)
            results["healthz"] = d1["status"]
            ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": "m1", "method": "GET", "path": "/metrics", "headers": {}}).encode())
            _, r2 = ws_read_masked(conn)
            d2 = json.loads(r2)
            results["metrics"] = (d2["status"], json.loads(base64.b64decode(d2["body"]))["error"]["code"])
            ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": "m2", "method": "GET", "path": "/%6detrics", "headers": {}}).encode())
            _, r3 = ws_read_masked(conn)
            d3 = json.loads(r3)
            results["metricsEncoded"] = (d3["status"], json.loads(base64.b64decode(d3["body"]))["error"]["code"])
            # Mint WS ticket via HTTP relay, then test ws-open/ws-data/ws-close multiplexing + relayNonce cross-host registration.
            assert ready_evt.wait(timeout=10), f"{label} timed out waiting for ready pairingToken"
            ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": "p1", "method": "POST", "path": "/oauth/token", "headers": {"content-type": "application/json"}, "body": base64.b64encode(json.dumps({"grantType": "pairing-token", "credential": results["pairingToken"]}).encode()).decode()}).encode())
            _, pr = ws_read_masked(conn)
            pd = json.loads(pr)
            if pd["status"] == 200:
                acc = json.loads(base64.b64decode(pd["body"]))["accessToken"]
                results["accessToken"] = acc
                ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": "t1", "method": "POST", "path": "/api/auth/websocket-ticket", "headers": {"authorization": f"Bearer {acc}"}}).encode())
                _, tr = ws_read_masked(conn)
                td = json.loads(tr)
                ticket = json.loads(base64.b64decode(td["body"]))["ticket"]
                nonce = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
                ws_send_unmasked(conn, 1, json.dumps({"t": "ws-open", "id": "ch1", "path": f"/ws?ticket={ticket}&crossHostReadRelay=v1.{nonce}"}).encode())
                _, wr1 = ws_read_masked(conn)
                wd1 = json.loads(wr1)
                assert wd1["t"] == "ws-data" and wd1["id"] == "ch1" and json.loads(wd1["data"])["type"] == "ready", f"{label} ws ready: {wd1}"
                ws_send_unmasked(conn, 1, json.dumps({"t": "ws-data", "id": "ch1", "data": json.dumps({"type": "ping", "id": "p99"})}).encode())
                _, wr2 = ws_read_masked(conn)
                wd2 = json.loads(wr2)
                assert wd2["t"] == "ws-data" and json.loads(wd2["data"])["type"] == "pong", f"{label} ws pong: {wd2}"
                # Now register a cross-host relay binding bound to the live WS relayNonce!
                xh_body = json.dumps({
                    "targetThreadId": "t2",
                    "sourceHostId": "h1",
                    "sourceThreadId": "t1",
                    "grantId": "11111111-1111-4111-8111-111111111111",
                    "responder": "relay",
                    "socketNonce": nonce,
                    "ttlMs": 60000,
                }).encode()
                ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": "xh1", "method": "POST", "path": "/api/threads/cross-host-read-relay", "headers": {"authorization": f"Bearer {acc}", "x-poracode-protocol-version": "17", "content-type": "application/json"}, "body": base64.b64encode(xh_body).decode()}).encode())
                _, xr = ws_read_masked(conn)
                xd = json.loads(xr)
                results["crossHostRelayOk"] = xd["status"] == 200 and json.loads(base64.b64decode(xd["body"]))["reference"].startswith("xhost-thread-read:v2.")
                ws_send_unmasked(conn, 1, json.dumps({"t": "ws-close", "id": "ch1"}).encode())
                results["wsMuxOk"] = True
                # Exercise cross-host-read-relay error guards over the relay channel (token is relay-bound).
                for req_id, hdrs, body_bytes, exp_status, exp_code in (
                    ("xr401", {"content-type": "application/json"}, b"{}", 401, "missing_access_token"),
                    ("xrnp", {"authorization": f"Bearer {acc}", "content-type": "application/json"}, b"{}", 409, "protocol_version_mismatch"),
                    ("xr413", {"authorization": f"Bearer {acc}", "x-poracode-protocol-version": "17", "content-type": "application/json"}, b"a" * 8193, 413, "request_body_too_large"),
                    ("xr409", {"authorization": f"Bearer {acc}", "x-poracode-protocol-version": "17", "content-type": "application/json"}, json.dumps({"targetThreadId": "t2", "sourceHostId": "h1", "sourceThreadId": "t1", "grantId": "11111111-1111-4111-8111-111111111111", "responder": "managed", "ttlMs": 60000}).encode(), 409, "relay_registration_refused"),
                ):
                    ws_send_unmasked(conn, 1, json.dumps({"t": "req", "id": req_id, "method": "POST", "path": "/api/threads/cross-host-read-relay", "headers": hdrs, "body": base64.b64encode(body_bytes).decode()}).encode())
                    _, rr = ws_read_masked(conn)
                    rd = json.loads(rr)
                    rb = base64.b64decode(rd["body"])
                    assert rd["status"] == exp_status and err_code(rb) == exp_code, f"{label} {req_id}: {rd['status']} {rb}"
                results["crossHostGuardsOk"] = True
        finally:
            conn.close()

    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2c2-{label}-") as tmp:
        root = Path(tmp) / "profile.host-v1"
        root.mkdir(parents=True, exist_ok=True)
        # CLI validation errors
        for bad_args in (
            ["--serve", "--root", str(root), "--relay-url", "ws://relay.example.test"],
            ["--serve", "--root", str(root), "--relay-url", "wss://relay.example.test", "--relay-addr", "127.0.0.1:9999"],
            ["--serve", "--root", str(root), "--relay-origin-secret", origin_secret],
        ):
            r = subprocess.run([str(binary), *bad_args], capture_output=True, text=True, timeout=5)
            assert r.returncode != 0, f"{label} expected CLI failure for {bad_args}"

        # Mock relay happy path + cross-host-read-relay HTTP checks
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(4)
        rport = srv.getsockname()[1]
        rt = threading.Thread(target=run_mock_relay, args=(srv, False), daemon=True)
        rt.start()
        proc = subprocess.Popen(
            [
                str(binary), "--serve", "--root", str(root), "--port", "0",
                "--mint-pairing-token", "--exit-on-stdin-eof",
                "--relay-addr", f"ws://127.0.0.1:{rport}",
                "--relay-server-id", server_id,
                "--relay-secret", "sec-diff",
                "--relay-origin-secret", origin_secret,
            ],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            ready = json.loads(proc.stdout.readline())
            assert ready["relay"]["publicUrl"] == "https://relay.example.test/s/diff", f"{label} relay ready: {ready}"
            assert ready["relay"]["forwardOrigin"]["ownerId"] == owner_id
            results["pairingToken"] = ready["pairingToken"]
            ready_evt.set()
            rt.join(timeout=10)
            assert results["healthz"] == 200
            assert results["metrics"] == (403, "loopback_only")
            assert results["metricsEncoded"] == (403, "loopback_only")
            assert results.get("wsMuxOk") and results.get("crossHostRelayOk") and results.get("crossHostGuardsOk"), f"{label} mux/xh failed: {results}"
            bound_acc = results.pop("accessToken", "")
            assert bound_acc.startswith("lcb1_"), f"{label} expected lcb1_ relay-bound token, got {bound_acc[:12]!r}"
            # Direct loopback MUST reject relay-bound lcb1_ tokens and forged relay headers.
            lb_st, _, lb_body = http_req(ready["host"], ready["port"], "GET", "/api/projects", headers={"authorization": f"Bearer {bound_acc}"})
            assert lb_st == 401 and err_code(lb_body) == "invalid_access_token", f"{label} direct lcb1_: {lb_st} {lb_body}"
            fg_st, _, fg_body = http_req(ready["host"], ready["port"], "GET", "/healthz", headers={"x-poracode-relay-request": "forged"})
            assert fg_st == 403, f"{label} forged relay header: {fg_st} {fg_body}"
            results["directLoopbackRejectsBoundToken"] = True
            del results["pairingToken"]
        finally:
            stop_hostd(proc)
            srv.close()

        # Mock relay Close 1008 fail-closed exit
        srv2 = socket.socket()
        srv2.bind(("127.0.0.1", 0))
        srv2.listen(4)
        rport2 = srv2.getsockname()[1]
        rt2 = threading.Thread(target=run_mock_relay, args=(srv2, True), daemon=True)
        rt2.start()
        rej = subprocess.run(
            [
                str(binary), "--serve", "--root", str(root), "--port", "0",
                "--relay-addr", f"ws://127.0.0.1:{rport2}",
                "--relay-server-id", server_id,
                "--relay-secret", "sec-bad",
            ],
            capture_output=True, text=True, timeout=10,
        )
        rt2.join(timeout=5)
        srv2.close()
        assert rej.returncode != 0, f"{label} expected non-zero exit on relay 1008"
    return results


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(prefix="poracode-diff2c2-tls-") as td:
        cert, key, fp = make_self_signed_cert(Path(td))
        srvs = BridgeServers(cert, key)
        srvs.start()
        try:
            r_stats = exercise_bridge(args.rust, srvs, fp, "rust")
            b_stats = exercise_bridge(args.blood, srvs, fp, "blood")
        finally:
            srvs.stop()

    assert r_stats == b_stats, f"BridgeStats mismatch:\nrust={r_stats}\nblood={b_stats}"
    r_rel = exercise_relay_and_cross_host(args.rust, "rust")
    b_rel = exercise_relay_and_cross_host(args.blood, "blood")
    assert r_rel == b_rel, f"Relay results mismatch:\nrust={r_rel}\nblood={b_rel}"
    print(f"OK: diff_phase2c2 passed (stats={json.dumps(b_stats)}, relay={b_rel})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
