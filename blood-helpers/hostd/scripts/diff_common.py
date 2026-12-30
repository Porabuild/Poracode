"""Shared helpers for Rust-vs-Blood differential hostd suites."""
from __future__ import annotations

import base64
import hashlib
import http.client
import json
import os
import signal
import socket
import ssl
import struct
import subprocess as sp
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def read_line_with_timeout(stream, timeout: float = 20.0) -> str:
    box: list[str] = []

    def reader() -> None:
        box.append(stream.readline())

    t = threading.Thread(target=reader, daemon=True)
    t.start()
    t.join(timeout)
    if not box:
        raise TimeoutError("Timed out waiting for stdout line")
    return box[0]


def http_req(
    host: str,
    port: int,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    tls: bool = False,
) -> tuple[int, dict[str, str], bytes]:
    if tls:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        conn = http.client.HTTPSConnection(host, port, timeout=10, context=ctx)
    else:
        conn = http.client.HTTPConnection(host, port, timeout=10)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        data = resp.read()
        hdrs = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, hdrs, data
    finally:
        conn.close()


def recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("socket closed")
        buf.extend(chunk)
    return bytes(buf)


def ipc_send(sock: socket.socket, obj: dict) -> None:
    payload = json.dumps(obj).encode("utf-8")
    sock.sendall(struct.pack(">IB", len(payload), 1) + payload)


def ipc_recv(sock: socket.socket) -> dict:
    hdr = recv_exact(sock, 5)
    length, kind = struct.unpack(">IB", hdr)
    assert kind == 1, f"unexpected frame kind {kind}"
    return json.loads(recv_exact(sock, length).decode("utf-8"))


class WsClient:
    """Minimal RFC 6455 masked client for differential tests."""

    def __init__(self, host: str, port: int, path: str, *, tls: bool = False) -> None:
        raw = socket.create_connection((host, port), timeout=10)
        if tls:
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            self.sock = ctx.wrap_socket(raw, server_hostname=host)
        else:
            self.sock = raw
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        expected = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode()).digest()
        ).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise EOFError("WS upgrade closed")
            head += chunk
        status_line, _, rest = head.partition(b"\r\n\r\n")
        assert b"101 " in status_line, f"WS upgrade failed: {status_line!r}"
        assert expected.encode("ascii") in status_line, "bad Sec-WebSocket-Accept"
        self.buf = bytearray(rest)

    def _read_exact(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise EOFError("WS stream closed")
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def recv_frame(self, timeout: float = 5.0) -> tuple[int, bytes]:
        self.sock.settimeout(timeout)
        b0, b1 = self._read_exact(2)
        op = b0 & 0x0F
        length = b1 & 0x7F
        if length == 126:
            length = struct.unpack(">H", self._read_exact(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self._read_exact(8))[0]
        payload = self._read_exact(length)
        return op, payload

    def send_text(self, obj: dict) -> None:
        payload = json.dumps(obj).encode("utf-8")
        mask = os.urandom(4)
        hdr = bytearray([0x81])
        n = len(payload)
        if n < 126:
            hdr.append(0x80 | n)
        elif n <= 65535:
            hdr.append(0x80 | 126)
            hdr.extend(struct.pack(">H", n))
        else:
            hdr.append(0x80 | 127)
            hdr.extend(struct.pack(">Q", n))
        hdr.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(hdr) + masked)

    def close(self) -> None:
        self.sock.close()


def make_self_signed_cert(directory: Path, *, san_ip: bool = True) -> tuple[Path, Path, str]:
    cert = directory / "cert.pem"
    key = directory / "key.pem"
    cmd = [
        "openssl", "req", "-x509", "-newkey", "ec",
        "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
        "-keyout", str(key), "-out", str(cert),
    ]
    if san_ip:
        cmd.extend(["-addext", "subjectAltName=IP:127.0.0.1"])
    sp.run(cmd, check=True, capture_output=True)
    der = sp.check_output(["openssl", "x509", "-in", str(cert), "-outform", "DER"])
    fp = hashlib.sha256(der).hexdigest().lower()
    return cert, key, fp


def start_hostd(
    binary: Path,
    root: Path,
    extra: list[str] | None = None,
    *,
    env: dict[str, str] | None = None,
) -> tuple[sp.Popen, dict]:
    proc_env = {
        k: v
        for k, v in os.environ.items()
        if k in {
            "PATH", "LANG", "LC_ALL", "SYSTEMROOT", "WINDIR",
            "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "COMSPEC",
        }
    }
    if env:
        proc_env.update(env)
    proc_env["PORACODE_BASE_DIR"] = str(root)
    proc_env["PORACODE_TELEMETRY_ENABLED"] = "0"
    proc_env["DO_NOT_TRACK"] = "1"
    argv = [
        str(binary), "--serve", "--root", str(root),
        "--host", "127.0.0.1", "--port", "0",
        "--exit-on-stdin-eof", "--mint-pairing-token",
        *(extra or []),
    ]
    proc = sp.Popen(argv, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True, env=proc_env)
    try:
        line = read_line_with_timeout(proc.stdout, 30.0)
        if not line:
            raise RuntimeError(f"{binary.name} failed to start: {proc.stderr.read()}")
        return proc, json.loads(line)
    except Exception:
        proc.kill()
        proc.wait(timeout=5)
        raise


def stop_hostd(proc: sp.Popen, *, use_sigterm: bool = False) -> None:
    if use_sigterm and sys.platform != "win32":
        proc.send_signal(signal.SIGTERM)
    elif proc.stdin:
        proc.stdin.close()
    rc = proc.wait(timeout=20)
    assert rc == 0, f"hostd exited {rc}: {proc.stderr.read() if proc.stderr else ''}"


def pair(host: str, port: int, pairing_token: str) -> tuple[str, dict[str, str]]:
    st, _, data = http_req(
        host, port, "POST", "/oauth/token",
        headers={"content-type": "application/json"},
        body=json.dumps({"grantType": "pairing-token", "credential": pairing_token}).encode(),
    )
    assert st == 200, f"pairing failed: {st} {data}"
    tok = json.loads(data)["accessToken"]
    return tok, {"authorization": f"Bearer {tok}"}


def err_code(data: bytes) -> str:
    try:
        parsed = json.loads(data)
        err = parsed.get("error")
        if isinstance(err, dict):
            return str(err.get("code", ""))
    except Exception:
        pass
    return ""


def hdr_get(hdrs: dict[str, str], name: str) -> str:
    low = name.lower()
    for k, v in hdrs.items():
        if k.lower() == low:
            return v
    return ""


def raw_ws_upgrade_status(host: str, port: int, target: str) -> tuple[int, str]:
    with socket.create_connection((host, port), timeout=5) as sock:
        req = (
            f"GET {target} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        sock.sendall(req.encode("utf-8"))
        chunks = []
        sock.settimeout(3)
        while True:
            try:
                buf = sock.recv(4096)
            except socket.timeout:
                break
            if not buf:
                break
            chunks.append(buf)
            if b"\r\n\r\n" in b"".join(chunks):
                break
        raw = b"".join(chunks)
        head, _, body = raw.partition(b"\r\n\r\n")
        status = int(head.split(b" ", 2)[1])
        return status, err_code(body)
