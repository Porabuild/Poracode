"""Loopback-only hostd transport tests. No device, SDK or hub is needed."""
import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

TOKEN = "fixture-only"
SIM = "/vendor/serve-sim"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def framed(data):
    return struct.pack(">I", len(data)) + data


def incoming(reader):
    op, size = reader.read(2)
    assert op & 128 and size & 128 and size & 127 < 126
    mask = reader.read(4)
    data = reader.read(size & 127)
    return op & 15, bytes(x ^ mask[i % 4] for i, x in enumerate(data))


def handshake(conn, headers):
    accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + GUID).encode()).digest())
    conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n"
                 b"Upgrade: websocket\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")


def exchange(binary, env, case):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.settimeout(4)
        listener.listen()
        ws = case in ("preview", "hinge")
        mode = "--device-preview-stdio" if case == "preview" else "--device-hub-stdio"
        path = f"{SIM}/helper/ws?device=unit" if ws else f"{SIM}/helper/unit/config"
        doc = {"token": TOKEN, "timeoutMs": 3000}
        if case == "start":
            path = f"{SIM}/grid/api/start"
            doc.update(method="POST", body="{}")
        if case == "deadline":
            doc["timeoutMs"] = 300
        if case in ("config", "redirect", "deadline"):
            doc["method"] = "GET"
        if case == "hinge":
            doc.update(operation="hinge", angle=90)
        doc["url"] = f"{'ws' if ws else 'http'}://127.0.0.1:{listener.getsockname()[1]}{path}"
        data = json.dumps(doc).encode()
        with subprocess.Popen([binary, mode], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env) as proc:
            try:
                if case == "preview":
                    proc.stdin.write(framed(data) + framed(b"\1input"))
                    proc.stdin.flush()
                else:
                    proc.stdin.write(data)
                    proc.stdin.close()
                    proc.stdin = None
                with listener.accept()[0] as conn:
                    conn.settimeout(4)
                    with conn.makefile("rb") as reader:
                        assert reader.readline().decode().split()[:2] == [doc.get("method", "GET"), path]
                        headers = {}
                        for line in iter(reader.readline, b"\r\n"):
                            k, v = line.decode().split(":", 1)
                            headers[k.lower()] = v.strip()
                        assert headers["authorization"] == "Bearer " + TOKEN
                        if ws:
                            handshake(conn, headers)
                            op, payload = incoming(reader)
                            assert op == 2
                            if case == "hinge":
                                assert payload[:1] == b"\x0f" and json.loads(payload[1:]) == {"angle": 90}
                                conn.sendall(b"\x02\x01\x8f\x80\x02ok")
                            else:
                                assert payload == b"input"
                                conn.sendall(b"\x02\x02ab\x89\x01x\x80\x02cd")
                                assert incoming(reader) == (10, b"x")
                                conn.sendall(b"\x88\x02\x03\xe8")
                                assert incoming(reader) == (8, b"\x03\xe8")
                        else:
                            if case == "start":
                                assert reader.read(int(headers["content-length"])) == b"{}"
                            if case == "deadline":
                                # A single read timeout cannot stop this peer. It sends a
                                # byte every 30 ms, keeping the socket continuously alive.
                                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n")
                                stop = time.monotonic() + 2
                                while proc.poll() is None and time.monotonic() < stop:
                                    try:
                                        conn.sendall(b"x")
                                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                                        break
                                    time.sleep(0.03)
                                else:
                                    assert proc.poll() is not None, "peer outlived the absolute deadline"
                                proc.wait(timeout=1)
                            elif case == "redirect":
                                conn.sendall(b"HTTP/1.1 302 Found\r\nLocation: /wrong\r\nContent-Length: 0\r\n\r\n")
                            else:
                                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc")
                out, err = proc.communicate(timeout=5)
                assert proc.returncode == 0 and TOKEN.encode() not in out + err, (case, err)
                if case == "preview":
                    assert out == framed(b"\2") + framed(b"\1abcd") + framed(b"\3\x03\xe8"), out
                elif case == "deadline":
                    assert json.loads(out) == {"ok": False, "error": "request-failed"}, out
                elif case == "hinge":
                    assert json.loads(out) == {"ok": True, "messageBase64": "j29r"}
                else:
                    expected = {"ok": True, "status": 302 if case == "redirect" else 200}
                    if case == "config":
                        expected["bodyBase64"] = "YWJj"
                    assert json.loads(out) == expected, out
            finally:
                if proc.poll() is None:
                    proc.kill()
                proc.wait()


def launch(binary, env):
    # A disposable interpreter exercises process reporting without starting a device.
    doc = {"op": "launch", "command": sys.executable, "args": ["-I", "-S", "-c", "pass"]}
    with subprocess.Popen([binary, "--device-launch-stdio"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, env=env) as proc:
        timer = threading.Timer(6, proc.kill)
        timer.start()
        try:
            proc.stdin.write(json.dumps(doc).encode() + b"\n")
            proc.stdin.flush()
            started = json.loads(proc.stdout.readline())
            assert started["op"] == "started" and started["pid"] > 0
            assert json.loads(proc.stdout.readline()) == {"op": "exit", "code": 0, "signal": None}
            assert proc.wait(timeout=2) == 0
        finally:
            timer.cancel()
            timer.join()
            if proc.poll() is None:
                proc.kill()


if __name__ == "__main__":
    executable = str(Path(sys.argv[1]).resolve())
    with tempfile.TemporaryDirectory(prefix="poracode-device-test-") as root:
        environment = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR") if k in os.environ}
        environment.update(PORACODE_BASE_DIR=root, HOME=root, USERPROFILE=root, TEMP=root, TMP=root)
        for name in ("config", "start", "redirect", "deadline", "hinge", "preview"):
            exchange(executable, environment, name)
        launch(executable, environment)
    print("Device stdio passed for config, start, redirect, absolute deadline, hinge, preview and launch")
