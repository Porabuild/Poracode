"""Compare the unauthenticated direct-loopback metrics boundary on both owners."""
import argparse
import base64
import os
import socket
import uuid
import json
from pathlib import Path
import tempfile

from diff_common import http_req, start_hostd, stop_hostd
from diff_integration_phase6_live import Client


def metrics(binary, *, proxies=None, environment=None):
    with tempfile.TemporaryDirectory(prefix="poracode-metrics-") as home:
        root = Path(home) / "profile"
        root.mkdir()
        flags = [] if proxies is None else ["--trusted-proxies", proxies]
        env = {"HOME": home, "PATH": "/usr/bin:/bin"}
        if environment is not None:
            env["PORACODE_REMOTE_TRUSTED_PROXIES"] = environment
        proc, ready = start_hostd(binary.resolve(), root, flags, env=env)
        try:
            endpoint = ready["host"], ready["port"]
            assert http_req(*endpoint, "GET", "/healthz")[0] == 200
            results = []
            for headers in ({}, {"X-Forwarded-For": "127.0.0.1"}, {"Forwarded": "for=192.0.2.1"},
                            {"X-Real-IP": "127.0.0.1"}, {"X-Poracode-Relay-Request": "unverified"}):
                status, _, raw = http_req(*endpoint, "GET", "/metrics", headers=headers)
                body = json.loads(raw)
                if status == 403:
                    assert "ownerGeneration" not in body
                    if "X-Poracode-Relay-Request" in headers:
                        # Both listeners reject a forged marker before metrics routing.
                        assert body["error"]["code"] in ("forward_dispatch_rejected", "forbidden"), body
                    else:
                        assert body["error"]["code"] == "metrics_loopback_only", (headers, body)
                results.append(status)
            return results
        finally:
            stop_hostd(proc)


def epoch(c, local=False):
    """The paired stream and the internal stream have distinct epochs."""
    ticket = c.call("/api/auth/websocket-ticket", {})["ticket"]
    key = base64.b64encode(os.urandom(16)).decode()
    extra = "X-Poracode-Local-Events: v1\r\n" if local else ""
    with socket.create_connection((c.host, c.port), timeout=5) as sock, sock.makefile("rb") as stream:
        sock.sendall((f"GET /ws?ticket={ticket} HTTP/1.1\r\nHost: {c.host}:{c.port}\r\n"
                      f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                      f"Sec-WebSocket-Version: 13\r\n{extra}\r\n").encode())
        assert b" 101 " in stream.readline()
        while True:
            line = stream.readline()
            assert line
            if line == b"\r\n":
                break
        opcode, size = stream.read(2)
        assert opcode == 0x81 and size <= 126
        if size == 126:
            size = int.from_bytes(stream.read(2), "big")
        ready = json.loads(stream.read(size))
        assert ready["type"] == "ready" and ready["epoch"]
        return ready["epoch"]


def trust_boundary(binary, trusted):
    with tempfile.TemporaryDirectory(prefix="poracode-loopback-") as home:
        root = Path(home) / "profile"
        root.mkdir()
        flags = ["--hook-ingress", "--hook-secret", "test-hook-only"]
        if trusted:
            flags += ["--trusted-proxies", "127.0.0.1"]
        proc, ready = start_hostd(binary.resolve(), root, flags, env={"HOME": home, "PATH": "/usr/bin:/bin"})
        try:
            c = Client(ready)
            paired = epoch(c)
            assert (epoch(c, local=True) == paired) == trusted
            assert http_req(c.host, c.port, "GET", "/healthz", headers={"Origin": "file://"})[0] == (403 if trusted else 200)
            if trusted:
                assert http_req(c.host, c.port, "POST", "/v1/agent-event", body=b"{}")[0] == 403
                payload = dict(kind="remove", revision="unknown", candidateDisposition="release")
                headers = {**c.headers, "x-poracode-command-id": str(uuid.uuid4())}
                status, _, raw = http_req(c.host, c.port, "POST", "/api/experiments/example/command",
                                          headers=headers, body=json.dumps(payload).encode())
                assert status == 403 and json.loads(raw)["error"]["code"] == "experiments_desktop_local", (status, raw)

            # No credentials are exchanged. The grant validation error still
            # counts against the exchange limiter, along with Client's pairing.
            def attempt(first, visitor):
                chain = f"192.0.2.{first}, 198.51.100.{visitor}, 127.0.0.1"
                headers = {"content-type": "application/json", "X-Forwarded-For": chain}
                return http_req(c.host, c.port, "POST", "/oauth/token", headers=headers, body=b"{}")[0]

            budget = 20 if trusted else 19
            for i in range(budget):
                assert attempt(i, 1) == 400
            assert attempt(200, 1) == 429
            assert attempt(200, 2) == (400 if trusted else 429)
        finally:
            stop_hostd(proc)


def compare(binary):
    blocked = [403] * 5
    direct = [200, 403, 403, 403, 403]
    assert metrics(binary) == direct
    assert metrics(binary, proxies="127.0.0.1") == blocked
    assert metrics(binary, proxies="192.0.2.2, 127.0.0.0/8") == blocked
    assert metrics(binary, environment="127.0.0.1") == blocked
    assert metrics(binary, proxies="192.0.2.0/24", environment="127.0.0.1") == direct
    for trusted in (True, False):
        trust_boundary(binary, trusted)
    print(binary.name, "25 metrics cases, loopback and OAuth boundaries OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binaries", type=Path, nargs="+")
    for binary in parser.parse_args().binaries:
        compare(binary)
