"""Small synchronous, masked WebSocket client for the loopback tests."""
import base64
import hashlib
import json
import socket
import struct
from lab import compact, identical, require

GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
KEY = b"dGhlIHNhbXBsZSBub25jZQ=="
MASK = b"\xb7" * 4
XOR = bytes(i ^ MASK[0] for i in range(256))


def connect(port):
    sock = socket.create_connection(("127.0.0.1", port), timeout=12)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    return sock


def request(path, headers=b"Host: localhost\r\n", version=b"HTTP/1.1", key=KEY):
    return (b"GET " + path.encode() + b" " + version + b"\r\n" + headers +
            b"Connection: keep-alive, uPgRaDe\r\nUpgrade: WeBsOcKeT\r\nSec-WebSocket-Version: 13\r\n"
            b"Sec-WebSocket-Key: " + key + b"\r\n\r\n")


def frame_header(op, size, fin=True, masked=True):
    head = (128 if fin else 0) | op
    bit = 128 if masked else 0
    if size < 126:
        data = bytes([head, bit | size])
    elif size <= 65535:
        data = struct.pack(">BBH", head, bit | 126, size)
    else:
        data = struct.pack(">BBQ", head, bit | 127, size)
    return data + (MASK if masked else b"")


def frame(op, data=b"", fin=True, masked=True):
    return frame_header(op, len(data), fin, masked) + (data.translate(XOR) if masked else data)


class WebSocket:
    def __init__(self, port, path="/host", headers=b"Host: localhost\r\n"):
        self.sock = connect(port)
        self.stream = self.sock.makefile("rb")
        try:
            self.sock.sendall(request(path, headers))
            status = self.stream.readline()
            require(status.startswith(b"HTTP/1.1 101 "), f"{path} upgrade failed: {status!r}")
            fields = {}
            while True:
                field = self.stream.readline(65537)
                if field == b"\r\n":
                    break
                require(b":" in field, "invalid response header")
                key, value = field.split(b":", 1)
                fields[key.lower()] = value.strip()
            identical("accept key", base64.b64encode(hashlib.sha1(KEY + GUID).digest()),
                      fields[b"sec-websocket-accept"])
            identical("upgrade", b"websocket", fields[b"upgrade"].lower())
            identical("connection", b"upgrade", fields[b"connection"].lower())
        except BaseException:
            self.close()
            raise

    def close(self):
        self.stream.close()
        self.sock.close()

    def send(self, op, data=b"", **options):
        self.sock.sendall(frame(op, data, **options))

    def json(self, obj):
        self.send(1, compact(obj))

    def exact(self, count):
        data = self.stream.read(count)
        require(len(data) == count, f"short frame: {len(data)} of {count}")
        return data

    def read(self, answer_pings=True):
        while True:
            flags, length = self.exact(2)
            require(flags & 240 == 128 and length < 128, "server RSV, masking or FIN mismatch")
            op = flags & 15
            if length == 126:
                length = struct.unpack(">H", self.exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self.exact(8))[0]
            require(length <= 128 * 1024 * 1024, "unbounded server frame")
            data = self.exact(length)
            if op != 9 or not answer_pings:
                return op, data
            self.send(10, data)

    def recv(self, kind):
        op, data = self.read()
        require(op == 1, f"expected {kind}, got opcode {op} {data[:90]!r}")
        doc = json.loads(data)
        identical("message type", kind, doc["t"])
        return doc

    def closed(self):
        op, payload = self.read()
        require(op == 8, f"expected close, got {op} {payload[:60]!r}")
        if not payload:
            return None, ""
        return int.from_bytes(payload[:2], "big"), payload[2:].decode()
