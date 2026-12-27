"""Independent v5/v6 client. The executable always owns the custody store."""
from __future__ import annotations

import base64
import contextlib
import hmac
import json
import secrets
import socket
import struct
import tempfile
import time
import uuid
from pathlib import Path

from lab import WINDOWS, compact, identical, line, require, running

ROOT_ID = "3b241101-e2bb-4255-8caf-4136c566a962"
AUTH_ID = "3b241101-e2bb-4255-8caf-4136c566a963"
MIGRATION = "3b241101-e2bb-4255-8caf-4136c566a964"
MAX = 1024 * 1024
PROOF = dict(executorConfirmed=True, kernelEmpty=True, resourcesJoined=True, launchEffectsFenced=True)


def uid(n):
    return str(uuid.UUID(int=0x48804CB29415497F91A7000000000000 + n, version=4))


def identity(seq=1):
    return dict(operationId=uid(3 * seq), operationSeq=seq, executionGenerationId=uid(3 * seq),
                leaseId=uid(3 * seq + 1), streamGenerationId=uid(3 * seq + 2))


def encoded(data):
    return base64.b64encode(data).decode()


def unpack(data):
    return base64.b64decode(data, validate=True)


def endpoint(short, instance):
    if WINDOWS:
        return "\\\\.\\pipe\\poracode-execd-" + ROOT_ID + "-" + instance
    return str(Path(short) / "control.sock")


def provision(short, version=5, create=True):
    instance = str(uuid.uuid4())
    data = dict(rootId=ROOT_ID, executorInstanceId=instance, pipeEndpoint=endpoint(short, instance),
                protocolVersion=version, controlKey=secrets.token_hex(32), storeMode="create" if create else "open")
    if version == 6:
        data["migrationId"] = MIGRATION
    return data


@contextlib.contextmanager
def local_endpoint():
    if WINDOWS:
        yield None
    else:
        with tempfile.TemporaryDirectory(prefix="bh-uds-", dir="/tmp") as work:
            yield Path(work).resolve()


class Wire:
    def __init__(self, path):
        self.socket = None
        self.pipe = None
        self.buf = bytearray()
        if WINDOWS:
            import ctypes as c
            import msvcrt
            from ctypes import wintypes as w
            api = c.WinDLL("kernel32", use_last_error=True)
            api.WaitNamedPipeW.argtypes = (w.LPCWSTR, w.DWORD)
            api.PeekNamedPipe.argtypes = (w.HANDLE, c.c_void_p, w.DWORD, c.c_void_p,
                                          c.POINTER(w.DWORD), c.c_void_p)
            if not api.WaitNamedPipeW(path, 5000):
                raise c.WinError(c.get_last_error())
            self.pipe = open(path, "r+b", buffering=0)
            handle = msvcrt.get_osfhandle(self.pipe.fileno())

            def read_one(deadline):
                n = w.DWORD()
                while time.monotonic() < deadline:
                    if not api.PeekNamedPipe(handle, None, 0, None, c.byref(n), None):
                        if c.get_last_error() in (109, 232, 233):
                            return b""
                        raise c.WinError(c.get_last_error())
                    if n.value:
                        return self.pipe.read(min(n.value, 65536))
                    time.sleep(0.001)
                raise TimeoutError("named-pipe frame")
            self.read_one = read_one
        else:
            self.socket = socket.socket(socket.AF_UNIX)
            self.socket.settimeout(8)
            self.socket.connect(path)

    def close(self):
        if self.socket:
            self.socket.close()
        if self.pipe:
            self.pipe.close()

    def send(self, raw):
        if self.socket:
            self.socket.sendall(raw)
        else:
            pos = 0
            while pos < len(raw):
                n = self.pipe.write(raw[pos:])
                require(n > 0, "short control write")
                pos += n

    def read_one(self, deadline):
        self.socket.settimeout(max(0.001, deadline - time.monotonic()))
        return self.socket.recv(65536)

    def read(self, length=None, timeout=12):
        deadline = time.monotonic() + timeout
        scan = 0
        while True:
            if length is None:
                lf = self.buf.find(b"\n", scan)
                if lf >= 0:
                    require(lf < MAX, "oversized NDJSON reply")
                    raw = bytes(self.buf[:lf])
                    del self.buf[:lf+1]
                    return raw
                scan = len(self.buf)
                require(scan < MAX, "unbounded NDJSON")
            elif len(self.buf) >= length:
                raw = bytes(self.buf[:length])
                del self.buf[:length]
                return raw
            data = self.read_one(deadline)
            if not data:
                raise EOFError(f"incomplete frame ({len(self.buf)} bytes)")
            self.buf.extend(data)


class Peer:
    def __init__(self, owner, epoch=1, incarnation=1, authority=AUTH_ID):
        self.owner = owner
        self.cfg = owner.cfg
        self.version = self.cfg["protocolVersion"]
        self.wire = Wire(self.cfg["pipeEndpoint"])
        self.auth = dict(rootEpoch=epoch, authorityInstanceId=authority)
        self.incarnation = incarnation
        self.opened = False
        self.barrier = None

    def close(self):
        self.wire.close()

    def authenticate(self, *, bad_key=False, nonce=None, overrides=None, chunks=False):
        raw = self.wire.read()
        hello = json.loads(raw)
        ready = self.owner.ready
        require(hello["type"] == "server-challenge", "missing executor challenge")
        for key in ["executorStoreId", "executorInstanceId", "protocolVersion", "executorVersion",
                    "capabilities", "pid", "bootId", "creationTicks", "migrationId"]:
            identical("challenge " + key, ready.get(key), hello.get(key))
        require(hello["pipeEndpoint"] == self.cfg["pipeEndpoint"], "wrong endpoint")
        require(len(bytes.fromhex(hello["serverNonce"])) == 24, "invalid server nonce")
        nonce = nonce or secrets.token_hex(24)
        fields = [b"execd-v3"] if self.version == 5 else [b"execd-v6", self.cfg["migrationId"].encode()]
        fields.extend([raw, hello["pipeEndpoint"].encode(), self.cfg["rootId"].encode(),
                       str(self.auth["rootEpoch"]).encode(), self.auth["authorityInstanceId"].encode(),
                       str(self.incarnation).encode(), nonce.encode()])
        transcript = b"".join(field + b"\0" for field in fields)
        key = bytes.fromhex(self.cfg["controlKey"])
        proof = hmac.digest(bytes(32) if bad_key else key, transcript, "sha256").hex()
        request = dict(type="connect", rootId=self.cfg["rootId"], executorInstanceId=self.cfg["executorInstanceId"],
                       protocolVersion=self.version, clientNonce=nonce, clientProof=proof,
                       incarnation=self.incarnation, **self.auth)
        if self.version == 6:
            request["migrationId"] = self.cfg["migrationId"]
        request.update(overrides or {})
        raw = compact(request) + b"\n"
        if chunks:
            for i in range(0, len(raw), 7):
                self.wire.send(raw[i:i + 7])
        else:
            self.wire.send(raw)
        reply = json.loads(self.wire.read())
        if reply["type"] == "connect-accept":
            expected = hmac.digest(key, transcript + b"\1", "sha256").hex()
            require(hmac.compare_digest(reply["serverProof"], expected), "invalid server proof")
            self.owner.current = self
            self.barrier = self.read("barrier" if self.version == 5 else "inventory-begin")
            if self.version == 6:
                binding = self.barrier["binding"]
                for name, value in {**self.auth, "incarnation": self.incarnation, "rootId": ROOT_ID,
                                    "executorStoreId": hello["executorStoreId"],
                                    "executorInstanceId": hello["executorInstanceId"], "migrationId": MIGRATION}.items():
                    identical("snapshot " + name, value, binding[name])
            return "accepted"
        require(reply["type"] == "connect-reject" and reply["detail"] == "Connection rejected",
                "unexpected authentication failure")
        return reply["reason"]

    def frame(self, kind, fields=None):
        value = {"type": kind, "v": self.version, "rootId": ROOT_ID}
        if kind in ("open", "inventory", "shutdown", "start", "readopt", "inventory-next", "inventory-commit"):
            value.update(self.auth)
        value.update(fields or {})
        return compact(value) + b"\n"

    def send(self, kind, fields=None, **extra):
        self.wire.send(self.frame(kind, {**(fields or {}), **extra}))

    def read(self, expected=None, timeout=12):
        if self.owner.binary:
            length, kind = struct.unpack(">IB", self.wire.read(5, timeout))
            require(0 < length <= MAX and kind in (1, 2), "invalid binary frame header")
            raw = self.wire.read(length, timeout)
            if kind == 2:
                size, = struct.unpack_from(">I", raw)
                require(size == 36, "bad output generation id length")
                start, end = struct.unpack_from(">QQ", raw, 4 + size)
                chunk = raw[20 + size:]
                require(len(chunk) == end - start, "invalid binary cursor span")
                frame = {"type": "output", "executionGenerationId": raw[4:4+size].decode(),
                         "fromByte": start, "toByte": end, "data": encoded(chunk)}
                if expected:
                    identical("binary output frame", expected, "output")
                return frame
        else:
            raw = self.wire.read(timeout=timeout)
        frame = json.loads(raw)
        identical("frame version", self.version, frame["v"])
        identical("frame root", ROOT_ID, frame["rootId"])
        if expected and frame.get("type") != expected:
            raise AssertionError(f"expected {expected}, received {str(frame)[:380]}")
        return frame

    def pages(self, repeat=False):
        binding = self.barrier["binding"]
        snapshot = binding["snapshotId"]
        cursor, ordinal, items = 0, 0, []
        sizes = []
        while True:
            args = dict(snapshotId=snapshot, ordinal=ordinal, afterSeq=cursor)
            self.send("inventory-next", args)
            frame = self.read()
            if repeat:
                self.send("inventory-next", args)
                identical("last page replay", frame, self.read())
            if frame["type"] == "inventory-end":
                require(frame["pageCount"] == ordinal and frame["lastSeq"] == cursor, "wrong final cursor")
                break
            require(frame["type"] == "inventory-page" and frame["ordinal"] == ordinal and
                    frame["afterSeq"] == cursor and frame["snapshotId"] == snapshot and
                    len(compact(frame)) + 8 <= 256 * 1024, "bad recovery page")
            batch = frame["items"]
            require(0 < len(batch) <= 128 and batch[0]["operationSeq"] > cursor, "non-advancing recovery page")
            items.extend(batch)
            cursor = batch[-1]["operationSeq"]
            sizes.append(len(batch))
            ordinal += 1
        identical("snapshot count", binding["recordCount"], len(items))
        return items, sizes

    def open(self, repeat=False):
        if self.version == 6:
            items, _ = self.pages(repeat)
            args = dict(snapshotId=self.barrier["binding"]["snapshotId"], receiptId=str(uuid.uuid4()))
            for kind, expected in [("inventory-commit", "inventory-fenced"), ("open", "opened")]:
                for _ in range(2 if repeat else 1):
                    self.send(kind, args)
                    frame = self.read(expected)
                    for key, value in {**args, **self.auth}.items():
                        identical("recovery acknowledgement " + key, value, frame[key])
        else:
            items = self.barrier["items"]
            self.send("open")
            self.read("opened")
        self.opened = True
        return items

    def until(self, kind, *, timeout=10):
        frames = []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            response = self.read(timeout=max(0.01, deadline - time.monotonic()))
            frames.append(response)
            if response["type"] == kind:
                return frames
            require(response["type"] != "error", f"executor returned {response}")
        raise TimeoutError(f"missing {kind}")

    def shutdown(self):
        self.send("shutdown")
        self.until("shutdown-complete")
        self.owner.wait(0)


class Service:
    def __init__(self, proc, cfg, ready, binary):
        self.child = proc
        self.cfg = cfg
        self.ready = ready
        self.binary = binary
        self.current = None
        self.peers = []
        self.done = False

    def wait(self, code):
        status = self.child.wait(timeout=12)
        identical("executor exit", code, status)
        self.done = True
        if not WINDOWS:
            require(not Path(self.cfg["pipeEndpoint"]).exists(), "control socket left on disk")

    def connect(self, epoch=1, incarnation=1, authority=AUTH_ID, *, accept=True, **kwargs):
        peer = Peer(self, epoch, incarnation, authority)
        self.peers.append(peer)
        if not accept:
            return peer
        identical("executor authentication", "accepted", peer.authenticate(**kwargs))
        return peer

    def close(self):
        try:
            if not self.done and self.child.poll() is None and self.current and self.current.opened:
                with contextlib.suppress(EOFError, OSError, AssertionError, TimeoutError):
                    self.current.shutdown()
        finally:
            for peer in self.peers:
                peer.close()


@contextlib.contextmanager
def service(binary, folder, env, version=5, *, create=True, framing="ndjson", expect_ready=True, patch=None):
    with local_endpoint() as short:
        cfg = provision(short, version, create)
        cfg.update(patch or {})
        args = [binary, "--serve", folder]
        if framing == "flag":
            args.insert(1, "--binary-framing")
        if framing == "env":
            env = {**env, "PORACODE_EXECD_BINARY_FRAMING": "TrUe"}
        with running(args, folder.parent, env) as child:
            child.stdin.write(compact(cfg) + b"\n")
            child.stdin.close()
            child.stdin = None
            raw = line(child.stdout, timeout=16)
            require(raw, f"{binary.name} exited before readiness: {child.poll()}")
            ready = json.loads(raw)
            owner = Service(child, cfg, ready, framing != "ndjson")
            try:
                if expect_ready:
                    require(ready["type"] == "service-ready", f"store refused: {ready}")
                    for name, value in {"v": version, "rootId": ROOT_ID, "pid": child.pid,
                                        "executorVersion": "0.5.0", "protocolVersion": version,
                                        "executorInstanceId": cfg["executorInstanceId"]}.items():
                        identical("service " + name, value, ready[name])
                    for name in ("executorStoreId", "bootId"):
                        require(str(uuid.UUID(ready[name])) == ready[name], "noncanonical identity")
                    if version == 6:
                        identical("migration id", MIGRATION, ready["migrationId"])
                    if not WINDOWS:
                        require(Path(cfg["pipeEndpoint"]).stat().st_mode & 0o777 == 0o600, "socket mode")
                else:
                    require(ready["type"] == "error" and ready["code"] == "control", "unexpected store admission")
                    owner.wait(1)
                yield owner
            finally:
                owner.close()
