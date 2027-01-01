"""Exercise the shell listener binary against private ephemeral peers."""
import base64
import hashlib
import hmac
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import uuid


def frame(data):
    return struct.pack(">I", len(data)) + data


def read_frame(peer):
    size, = struct.unpack(">I", peer.recv(4, socket.MSG_WAITALL))
    return peer.recv(size, socket.MSG_WAITALL) if size else b""


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-loop-") as root, socket.socket(socket.AF_UNIX) as pipe, socket.socket() as upstream:
        path = str(Path(root) / "pipe")
        pipe.bind(path)
        pipe.listen()
        pipe.settimeout(4)
        upstream.bind(("127.0.0.1", 0))
        upstream.listen()
        upstream.settimeout(4)
        owner = str(uuid.uuid4())
        key = bytes(range(32))
        child = subprocess.Popen([binary, "--shell-listeners-v1"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            def control(op, **params):
                request = {"id": 1, "op": "host.loopback." + op, "params": {"id": owner, **params}}
                child.stdin.write(json.dumps(request).encode() + b"\n")
                child.stdin.flush()
                reply = json.loads(child.stdout.readline())
                assert reply["ok"], reply
                return reply["result"]

            def connect():
                channel = str(uuid.uuid4())
                assert control("open", channel=channel, pipe=path, secret=base64.urlsafe_b64encode(key).decode().rstrip("="),
                               maxSockets=2, maxFreeSockets=1, timeout=5000) == {"accepted": True}
                peer, _ = pipe.accept()
                peer.settimeout(4)
                assert peer.recv(32, socket.MSG_WAITALL) == hmac.digest(key, channel.encode(), hashlib.sha256)
                head = {"method": "GET", "path": "/probe", "hosts": ["127.0.0.1"], "port": upstream.getsockname()[1],
                        "upgrade": False, "headers": {}}
                peer.sendall(hmac.digest(key, ("accept:" + channel).encode(), hashlib.sha256) + frame(json.dumps(head).encode()) + frame(b""))
                host, _ = upstream.accept()
                host.settimeout(4)
                assert host.recv(4096).startswith(b"GET /probe HTTP/1.1")
                return channel, peer, host

            first, a, one = connect()
            with a, one:
                second, b, two = connect()
                with b, two:
                    two.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n")
                    assert json.loads(read_frame(b))["status"] == 200
                    assert read_frame(b) == b"ok"
                    assert read_frame(b) == b""
                    assert control("cancel", channel=first) == {"cancelled": True}
                    assert one.recv(1) == b""
            _, c, three = connect()
            with c, three:
                assert control("close") == {"closed": True}
                assert three.recv(1) == b""
            child.stdin.close()
            assert child.wait(timeout=4) == 0
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


if __name__ == "__main__":
    exercise(sys.argv[1])
