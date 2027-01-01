"""Run against the built hostd with disposable keys and local IPC."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import socket
import ssl
import struct
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "desktop_ipc"))
from local_peer import local_server
from diff_common import ipc_recv, ipc_send, make_self_signed_cert, recv_exact, start_hostd, stop_hostd


def frame(data):
    return struct.pack(">I", len(data)) + data


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-tls-") as directory, local_server() as (bridge, path):
        root = Path(directory)
        secret = bytes(range(32))
        cert, key, fingerprint = make_self_signed_cert(root)
        process, ready = start_hostd(binary, root / "state", ["--framed-ipc"])
        try:
            ipc = ready["framedIpc"]
            with socket.create_connection(("127.0.0.1", ipc["port"]), timeout=8) as control:
                assert ipc_recv(control)["role"] == "host"
                ipc_send(control, dict(kind="hello", protocolVersion=1, role="main", token=ipc["token"]))

                def call(op, **params):
                    ipc_send(control, dict(id="x", kind="service-request", op="host.listener." + op, params=dict(id="test", **params)))
                    return ipc_recv(control)

                tls = dict(certPath=str(cert), keyPath=str(key), fingerprint="0" * 64)
                bind = dict(applicationProtocol=1, host="127.0.0.1", port=0, tls=tls, pipe=path, secret=list(secret))
                assert not call("bind", **bind)["ok"]
                tls["fingerprint"] = fingerprint
                if os.name != "nt":
                    fifo = root / "not-a-cert"
                    os.mkfifo(fifo)
                    tls["certPath"] = str(fifo)
                    assert not call("bind", **bind)["ok"]
                    link = root / "current.pem"
                    link.symlink_to(cert)
                    tls["certPath"] = str(link)
                receipt = call("bind", **bind)["result"]
                assert receipt["fingerprint"] == fingerprint
                client = ssl.create_default_context(cafile=str(cert))

                def read_to_eof(session):
                    data = bytearray()
                    while block := session.recv(1024):
                        data.extend(block)
                    return data

                def exchange(session, half_close=False, *, truncated=False, upgrade=False):
                    session.settimeout(8)
                    extra = b"Upgrade: websocket\r\nConnection: Upgrade\r\n" if upgrade else b""
                    session.sendall(b"GET /probe HTTP/1.1\r\nHost: localhost\r\n" + extra + b"\r\n")
                    if half_close:
                        session.shutdown(socket.SHUT_WR)
                    with bridge.accept()[0] as app:
                        app.settimeout(8)
                        app.sendall(secret)
                        transcript = secret + recv_exact(app, 160)
                        assert hmac.compare_digest(recv_exact(app, 32), hmac.digest(secret, b"peer" + transcript, "sha256"))
                        app.sendall(hmac.digest(secret, b"bridge" + transcript, "sha256"))
                        length, = struct.unpack(">I", recv_exact(app, 4))
                        assert json.loads(recv_exact(app, length))["url"] == "/probe"
                        if upgrade:
                            app.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: web")
                        else:
                            assert recv_exact(app, 4) == frame(b"")
                            end = frame(b"unfinished")[:-1] if truncated else frame(b"")
                            app.sendall(frame(b'{"status":200,"rawHeaders":["content-length","2"]}') + frame(b"ok") + end)
                            if not truncated:
                                # The terminator alone must finish a normal reply.
                                data = read_to_eof(session)
                    if truncated or upgrade:
                        # EOF must drain complete frames and discard the partial tail.
                        data = read_to_eof(session)
                    if upgrade:
                        assert not data, data
                    else:
                        assert data.startswith(b"HTTP/1.1 200") and data.endswith(b"\r\n\r\nok"), data

                with socket.create_connection(("127.0.0.1", receipt["port"]), timeout=8) as sock, client.wrap_socket(sock, server_hostname="127.0.0.1") as session:
                    assert hashlib.sha256(session.getpeercert(binary_form=True)).hexdigest() == fingerprint
                    exchange(session)
                assert call("close")["result"]["closed"]
                bind.pop("tls")
                plain = call("bind", **bind)["result"]
                with socket.create_connection(("127.0.0.1", plain["port"]), timeout=8) as session:
                    exchange(session, half_close=True)
                with socket.create_connection(("127.0.0.1", plain["port"]), timeout=8) as session:
                    exchange(session, truncated=True)
                with socket.create_connection(("127.0.0.1", plain["port"]), timeout=8) as session:
                    exchange(session, upgrade=True)
                assert call("close")["result"]["closed"]
        finally:
            stop_hostd(process)


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
