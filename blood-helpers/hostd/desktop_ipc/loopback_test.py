"""Exercise the shell listener binary against private ephemeral peers."""
import base64
import hmac
import os
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import uuid


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from diff_common import recv_exact
from local_peer import local_server


def frame(data):
    return struct.pack(">I", len(data)) + data


def read_frame(peer):
    size, = struct.unpack(">I", recv_exact(peer, 4))
    return recv_exact(peer, size) if size else b""


def exercise(binary):
    with local_server() as (pipe, path), socket.socket() as upstream:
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

            def connect(upgrade=False):
                channel = str(uuid.uuid4())
                assert control("open", channel=channel, pipe=path, secret=base64.urlsafe_b64encode(key).decode().rstrip("="),
                               maxSockets=2, maxFreeSockets=1, timeout=1) == {"accepted": True}
                peer, _ = pipe.accept()
                peer.settimeout(4)
                assert recv_exact(peer, 32) == hmac.digest(key, channel.encode(), "sha256")
                head = {"method": "GET", "path": "/probe", "hosts": ["::1", "127.0.0.1"], "port": upstream.getsockname()[1],
                        "upgrade": upgrade, "headers": {"connection": ["Upgrade"], "upgrade": ["websocket"]} if upgrade else {}}
                peer.sendall(hmac.digest(key, ("accept:" + channel).encode(), "sha256") + frame(json.dumps(head).encode()) + (b"" if upgrade else frame(b"")))
                host, _ = upstream.accept()
                host.settimeout(4)
                request = b""
                while b"\r\n\r\n" not in request:
                    part = host.recv(4096)
                    assert part
                    request += part
                assert request.startswith(b"GET /probe HTTP/1.1")
                return channel, peer, host

            first, a, one = connect()
            with a, one:
                second, b, two = connect()
                with b, two:
                    if os.name != "nt":
                        b.shutdown(socket.SHUT_WR)
                    two.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2 ;test=yes\r\nok\r\n0\r\n\r\n")
                    assert json.loads(read_frame(b))["status"] == 200
                    assert read_frame(b) == b"ok"
                    assert read_frame(b) == b""
                    assert control("cancel", channel=first) == {"cancelled": True}
                    assert one.recv(1) == b""
            _, ws, remote = connect(upgrade=True)
            with ws, remote:
                remote.sendall(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
                assert json.loads(read_frame(ws))["status"] == 101
                ws.sendall(b"ping")
                assert recv_exact(remote, 4) == b"ping"
                remote.sendall(b"pong")
                assert recv_exact(ws, 4) == b"pong"
                assert control("close")["closed"]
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
