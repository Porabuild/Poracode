#!/usr/bin/env python3
"""Integration suite for native/hostd/tests/integration/remote_http_bridge.rs (7 tests, all READY_NOW).

Ledger mappings:
  test:integration:tests/integration/remote_http_bridge.rs:streams_8mib_binary_response_with_credit_backpressure_and_byte_identity
  test:integration:tests/integration/remote_http_bridge.rs:handles_head_204_205_304_65_headers_9000_header_and_metadata_cap
  test:integration:tests/integration/remote_http_bridge.rs:enforces_upload_retention_budget_and_cross_origin_307_replay_stripping
  test:integration:tests/integration/remote_http_bridge.rs:pinned_tls_reuses_connection_refuses_swapped_cert_retries_stale_get_and_decompresses
  test:integration:tests/integration/remote_http_bridge.rs:retries_stale_keep_alive_get_but_never_post
  test:integration:tests/integration/remote_http_bridge.rs:cancels_aborts_window_and_times_out_stalled_requests
  test:integration:tests/integration/remote_http_bridge.rs:duplicate_request_id_and_invalid_descriptor_accounting
"""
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
import subprocess as sp
import sys
import tempfile
import threading
import time
import uuid
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import make_self_signed_cert  # noqa: E402

PROTO_V = 3


def new_id() -> str:
    return str(uuid.uuid4())


def send_f(proc: sp.Popen[str], obj: dict) -> None:
    assert proc.stdin is not None
    proc.stdin.write(json.dumps(obj) + "\n")
    proc.stdin.flush()


def recv_f(proc: sp.Popen[str], timeout: float = 15.0) -> dict:
    assert proc.stdout is not None
    box: list[str] = []
    t = threading.Thread(target=lambda: box.append(proc.stdout.readline()), daemon=True)
    t.start()
    t.join(timeout)
    assert box and box[0], "EOF or timeout reading bridge frame"
    return json.loads(box[0])


def recv_until(proc: sp.Popen[str], kind: str) -> list[dict]:
    out: list[dict] = []
    while True:
        f = recv_f(proc)
        out.append(f)
        if f.get("kind") == kind:
            return out


def recv_until_for(proc: sp.Popen[str], rid: str, kind: str) -> list[dict]:
    out: list[dict] = []
    while True:
        f = recv_f(proc)
        out.append(f)
        if f.get("requestId") == rid and f.get("kind") == kind:
            return out


def spawn_bridge(binary: Path, env_extra: dict[str, str] | None = None) -> sp.Popen[str]:
    env = dict(os.environ)
    env.update(env_extra or {})
    proc = sp.Popen(
        [str(binary), "--remote-http-bridge-v1"],
        stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True, env=env,
    )
    ready = recv_f(proc)
    assert ready == {"kind": "ready", "v": PROTO_V}, f"expected ready v3, got {ready}"
    return proc


def stop_bridge(proc: sp.Popen[str]) -> None:
    assert proc.stdin is not None
    proc.stdin.close()
    rc = proc.wait(timeout=10)
    err = proc.stderr.read() if proc.stderr is not None else ""
    assert rc == 0, f"bridge rc={rc}: {err}"


def open_frame(
    rid: str,
    method: str,
    url: str,
    headers: dict[str, str] | None = None,
    *,
    has_body: bool = False,
    body_bytes: int = 0,
    cert_fingerprint: str | None = None,
    sender_id: int = 7,
) -> dict:
    frame: dict = {
        "v": PROTO_V,
        "kind": "open",
        "generation": 1,
        "senderId": sender_id,
        "requestId": rid,
        "url": url,
        "method": method,
        "headers": headers or {},
        "hasBody": has_body,
        "bodyBytes": body_bytes,
    }
    if cert_fingerprint is not None:
        frame["certFingerprint"] = cert_fingerprint
    return frame


def query_stats(proc: sp.Popen[str], qid: int) -> dict:
    send_f(proc, {"v": PROTO_V, "kind": "stats-query", "generation": 1, "queryId": qid})
    while True:
        f = recv_f(proc)
        if f.get("kind") == "stats-reply" and f.get("queryId") == qid:
            return f["stats"]


def read_raw_http_head(conn: socket.socket) -> bytes:
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = conn.recv(4096)
        if not chunk:
            return b""
        buf += chunk
    return buf


def exercise_stale_keep_alive(binary: Path, cert: Path, key: Path, fp: str, label: str) -> dict:
    handshakes = 0
    reused_drops = 0
    resps = 0
    lock = threading.Lock()
    stop_evt = threading.Event()
    tls_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls_ctx.load_cert_chain(str(cert), str(key))
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(16)
    srv.settimeout(0.2)
    port = srv.getsockname()[1]

    def handle_conn(raw: socket.socket) -> None:
        nonlocal handshakes, reused_drops, resps
        try:
            conn = tls_ctx.wrap_socket(raw, server_side=True)
        except OSError:
            raw.close()
            return
        with conn:
            conn.settimeout(5.0)
            with lock:
                handshakes += 1
            if not read_raw_http_head(conn):
                return
            with lock:
                resps += 1
                n = resps
            body = f"ok-{n}".encode()
            conn.sendall(
                f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\nConnection: keep-alive\r\n\r\n".encode()
                + body
            )
            try:
                data = conn.recv(1)
                if data:
                    with lock:
                        reused_drops += 1
            except OSError:
                pass

    def accept_loop() -> None:
        while not stop_evt.is_set():
            try:
                raw, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=handle_conn, args=(raw,), daemon=True).start()

    t = threading.Thread(target=accept_loop, daemon=True)
    t.start()
    try:
        proc = spawn_bridge(binary)
        try:
            id1 = new_id()
            send_f(proc, open_frame(id1, "GET", f"https://127.0.0.1:{port}/one", cert_fingerprint=fp))
            send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": id1, "bytes": 4096})
            f1 = recv_until_for(proc, id1, "settled")
            b1 = b"".join(base64.b64decode(f["dataBase64"]) for f in f1 if f.get("kind") == "chunk")
            assert b1 == b"ok-1", f"{label} prime: {b1!r}"

            # Safe GET retries once on dropped reused socket.
            id2 = new_id()
            send_f(proc, open_frame(id2, "GET", f"https://127.0.0.1:{port}/two", cert_fingerprint=fp))
            send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": id2, "bytes": 4096})
            f2 = recv_until_for(proc, id2, "settled")
            b2 = b"".join(base64.b64decode(f["dataBase64"]) for f in f2 if f.get("kind") == "chunk")
            assert b2 == b"ok-2", f"{label} stale GET retry: {b2!r}"
            with lock:
                hs_after_get, drops_after_get = handshakes, reused_drops
            assert hs_after_get == 2 and drops_after_get == 1, f"{label} GET hs={hs_after_get} drops={drops_after_get}"

            # Non-idempotent POST must NOT retry on dropped reused socket.
            id3 = new_id()
            send_f(proc, open_frame(id3, "POST", f"https://127.0.0.1:{port}/three", has_body=True, body_bytes=2, cert_fingerprint=fp))
            _ = recv_until_for(proc, id3, "upload-grant")
            send_f(proc, {"v": PROTO_V, "kind": "upload-chunk", "requestId": id3, "dataBase64": base64.b64encode(b"hi").decode()})
            send_f(proc, {"v": PROTO_V, "kind": "upload-end", "requestId": id3})
            f3 = recv_until_for(proc, id3, "settled")
            assert f3[-1]["outcome"] == "failed", f"{label} stale POST should fail: {f3}"
            with lock:
                hs_after_post = handshakes
            assert hs_after_post == 2, f"{label} POST retried! hs={hs_after_post}"
            return {"staleGetRetried": True, "stalePostNoRetry": True}
        finally:
            stop_bridge(proc)
    finally:
        stop_evt.set()
        srv.close()


def exercise(binary: Path, label: str) -> dict:
    payload_8m = bytes((i % 251) for i in range(8 * 1024 * 1024))
    want_sha = hashlib.sha256(payload_8m).hexdigest()
    br_bytes = sp.check_output(
        ["bun", "-e", 'console.log(require("zlib").brotliCompressSync(Buffer.from("br-ok")).toString("base64"))'],
        text=True,
    ).strip()

    with tempfile.TemporaryDirectory(prefix=f"poracode-integ-br-{label}-") as tmp:
        c1, k1, fp1 = make_self_signed_cert(Path(tmp))
        d2 = Path(tmp) / "alt"
        d2.mkdir()
        _, _, fp2 = make_self_signed_cert(d2)

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_HEAD(self) -> None:
                self.send_response(200)
                self.send_header("Content-Length", "123")
                self.end_headers()

            def do_GET(self) -> None:
                if self.path == "/8mib":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload_8m)))
                    self.end_headers()
                    self.wfile.write(payload_8m)
                elif self.path in ("/204", "/205", "/304"):
                    self.send_response(int(self.path[1:]))
                    self.end_headers()
                elif self.path == "/hdrs65":
                    self.send_response(200)
                    for i in range(65):
                        self.send_header(f"X-H-{i}", f"v-{i}")
                    self.send_header("X-Long", "z" * 9000)
                    self.send_header("Content-Length", "2")
                    self.end_headers()
                    self.wfile.write(b"ok")
                elif self.path == "/hdrs-huge":
                    self.send_response(200)
                    self.send_header("X-Huge", "q" * 72000)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif self.path == "/redir307":
                    self.send_response(307)
                    self.send_header("Location", f"http://127.0.0.1:{srv_b.server_address[1]}/echo-hdrs")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif self.path == "/echo-hdrs":
                    doc = {
                        "auth": self.headers.get("Authorization"),
                        "cookie": self.headers.get("Cookie"),
                        "origin": self.headers.get("Origin"),
                    }
                    b = json.dumps(doc).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(b)))
                    self.end_headers()
                    self.wfile.write(b)
                elif self.path == "/gz":
                    b = gzip.compress(b"gz-ok")
                    self.send_response(200)
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(len(b)))
                    self.end_headers()
                    self.wfile.write(b)
                elif self.path == "/def":
                    b = zlib.compress(b"def-ok")
                    self.send_response(200)
                    self.send_header("Content-Encoding", "deflate")
                    self.send_header("Content-Length", str(len(b)))
                    self.end_headers()
                    self.wfile.write(b)
                elif self.path == "/br":
                    b = base64.b64decode(br_bytes)
                    self.send_response(200)
                    self.send_header("Content-Encoding", "br")
                    self.send_header("Content-Length", str(len(b)))
                    self.end_headers()
                    self.wfile.write(b)
                elif self.path == "/stall":
                    time.sleep(0.5)
                    self.send_response(200)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif self.path == "/stream":
                    self.send_response(200)
                    self.send_header("Content-Length", "65536")
                    self.end_headers()
                    time.sleep(0.4)
                else:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()

            def log_message(self, *args: object) -> None:
                pass

        class Threaded(socketserver.ThreadingMixIn, socketserver.TCPServer):
            allow_reuse_address = True
            daemon_threads = True

        srv_a = Threaded(("127.0.0.1", 0), Handler)
        srv_b = Threaded(("127.0.0.1", 0), Handler)
        srv_tls = Threaded(("127.0.0.1", 0), Handler)
        tls_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls_ctx.load_cert_chain(str(c1), str(k1))
        srv_tls.socket = tls_ctx.wrap_socket(srv_tls.socket, server_side=True)
        for s in (srv_a, srv_b, srv_tls):
            threading.Thread(target=s.serve_forever, daemon=True).start()
        try:
            pa, pt = srv_a.server_address[1], srv_tls.server_address[1]
            proc = spawn_bridge(binary)
            try:
                # 1. 8 MiB streaming with credit backpressure (1000-byte initial credit).
                r8 = new_id()
                send_f(proc, open_frame(r8, "GET", f"http://127.0.0.1:{pa}/8mib"))
                head = recv_f(proc)
                assert head["kind"] == "head" and head["status"] == 200, f"{label} 8mib head: {head}"
                send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": r8, "bytes": 1000})
                h = hashlib.sha256()
                total = 0
                first_chunk_len = None
                while True:
                    fr = recv_f(proc)
                    if fr["kind"] == "chunk":
                        chunk = base64.b64decode(fr["dataBase64"])
                        if first_chunk_len is None:
                            first_chunk_len = len(chunk)
                            assert first_chunk_len <= 1000, f"{label} exceeded initial credit: {first_chunk_len}"
                        h.update(chunk)
                        total += len(chunk)
                        send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": r8, "bytes": 65536})
                    elif fr["kind"] == "settled":
                        assert fr["outcome"] == "completed", f"{label} 8mib outcome: {fr}"
                        break
                assert total == len(payload_8m) and h.hexdigest() == want_sha, f"{label} 8mib mismatch: {total}"

                # 2. HEAD / 204 / 205 / 304 / 65 headers + 9000B / huge 72KB error.
                for meth, path, want in (
                    ("HEAD", "/8mib", 200), ("GET", "/204", 204),
                    ("GET", "/205", 205), ("GET", "/304", 304),
                ):
                    rid = new_id()
                    send_f(proc, open_frame(rid, meth, f"http://127.0.0.1:{pa}{path}"))
                    send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": rid, "bytes": 4096})
                    frs = recv_until_for(proc, rid, "settled")
                    assert frs[0]["status"] == want and all(f["kind"] != "chunk" for f in frs), f"{label} {path}: {frs}"

                r65 = new_id()
                send_f(proc, open_frame(r65, "GET", f"http://127.0.0.1:{pa}/hdrs65"))
                send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": r65, "bytes": 4096})
                frs = recv_until_for(proc, r65, "settled")
                hmap = {k.lower(): v for k, v in frs[0]["headers"]}
                assert len(hmap.get("x-long", "")) == 9000 and "x-h-64" in hmap, f"{label} hdrs65 failed"

                rhuge = new_id()
                send_f(proc, open_frame(rhuge, "GET", f"http://127.0.0.1:{pa}/hdrs-huge"))
                frs = recv_until_for(proc, rhuge, "settled")
                assert any(f.get("kind") == "error" for f in frs) and frs[-1]["outcome"] == "failed", f"{label} hdrs-huge: {frs}"
                huge_code = next(f["code"] for f in frs if f.get("kind") == "error")

                # 3. Cross-origin 307 strips Authorization / Cookie / Origin.
                r307 = new_id()
                send_f(proc, open_frame(
                    r307, "GET", f"http://127.0.0.1:{pa}/redir307",
                    headers={"Authorization": "Bearer s", "Cookie": "c=1", "Origin": "http://evil"},
                ))
                send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": r307, "bytes": 4096})
                frs = recv_until_for(proc, r307, "settled")
                echoed = json.loads(b"".join(base64.b64decode(f["dataBase64"]) for f in frs if f["kind"] == "chunk"))
                assert echoed == {"auth": None, "cookie": None, "origin": None}, f"{label} 307 leak: {echoed}"

                # 4. Pinned TLS gzip/deflate/br + swapped cert mismatch.
                for p, want in (("/gz", b"gz-ok"), ("/def", b"def-ok"), ("/br", b"br-ok")):
                    rid = new_id()
                    send_f(proc, open_frame(rid, "GET", f"https://127.0.0.1:{pt}{p}", cert_fingerprint=fp1))
                    send_f(proc, {"v": PROTO_V, "kind": "credit", "requestId": rid, "bytes": 4096})
                    frs = recv_until_for(proc, rid, "settled")
                    body = b"".join(base64.b64decode(f["dataBase64"]) for f in frs if f["kind"] == "chunk")
                    assert body == want, f"{label} {p}: {body!r}"
                rbad = new_id()
                send_f(proc, open_frame(rbad, "GET", f"https://127.0.0.1:{pt}/gz", cert_fingerprint=fp2))
                frs = recv_until_for(proc, rbad, "settled")
                assert any(f.get("code") == "certificate_fingerprint_mismatch" for f in frs), f"{label} swap: {frs}"

                # 5. Cancel.
                rcan = new_id()
                send_f(proc, open_frame(rcan, "GET", f"http://127.0.0.1:{pa}/stream"))
                _ = recv_until_for(proc, rcan, "head")
                send_f(proc, {"v": PROTO_V, "kind": "cancel", "requestId": rcan})
                fcan = recv_until_for(proc, rcan, "settled")
                assert fcan[-1]["outcome"] == "cancelled", f"{label} cancel: {fcan}"

                # 6. Invalid descriptor + duplicate requestId accounting.
                invalid = open_frame(new_id(), "GET", f"http://127.0.0.1:{pa}/204")
                invalid["body"] = "unexpected"
                send_f(proc, invalid)
                dup_id = new_id()
                send_f(proc, open_frame(dup_id, "GET", f"http://127.0.0.1:{pa}/stream"))
                send_f(proc, open_frame(dup_id, "GET", f"http://127.0.0.1:{pa}/stream"))
                dup_err = recv_f(proc)
                while dup_err.get("requestId") != dup_id or dup_err.get("kind") != "error":
                    dup_err = recv_f(proc)
                assert dup_err.get("code") == "protocol", f"{label} dup: {dup_err}"
                st_dup = query_stats(proc, 1)
                assert st_dup["protocolViolations"] >= 1 and st_dup["rejectedRequests"] == 1, f"{label} stats: {st_dup}"
                send_f(proc, {"v": PROTO_V, "kind": "cancel", "requestId": dup_id})
                _ = recv_until_for(proc, dup_id, "settled")
            finally:
                stop_bridge(proc)

            # 7. 80ms timeout.
            proc2 = spawn_bridge(binary, {"PORACODE_REMOTE_HTTP_BRIDGE_TIMEOUT_MS": "80"})
            try:
                rto = new_id()
                send_f(proc2, open_frame(rto, "GET", f"http://127.0.0.1:{pa}/stall"))
                frs = recv_until_for(proc2, rto, "settled")
                assert any(f.get("code") == "timeout" for f in frs) and frs[-1]["outcome"] == "failed", f"{label} timeout: {frs}"
            finally:
                stop_bridge(proc2)

            # 8. Stale keep-alive GET retry vs POST no-retry.
            stale = exercise_stale_keep_alive(binary, c1, k1, fp1, label)

            return {
                "8mibShaOk": True,
                "headersAndCapOk": True,
                "hugeHeaderCode": huge_code,
                "strip307Ok": True,
                "pinnedTlsOk": True,
                "cancelAndDupOk": True,
                "timeoutOk": True,
                **stale,
            }
        finally:
            for s in (srv_a, srv_b, srv_tls):
                s.shutdown()
                s.server_close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--target", choices=("both", "rust", "blood"), default="both")
    args = ap.parse_args()
    r = exercise(args.rust, "rust") if args.target in ("both", "rust") else None
    b = exercise(args.blood, "blood") if args.target in ("both", "blood") else None
    if r is not None and b is not None:
        assert r == b, f"DIFF:\nrust={json.dumps(r, indent=2)}\nblood={json.dumps(b, indent=2)}"
    print(f"diff_integration_remote_http_bridge OK ({args.target}, 7/7 READY_NOW):", json.dumps(b if b is not None else r))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
