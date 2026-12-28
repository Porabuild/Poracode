"""A host that answers the signed local requests of the CLI from a script.

It checks every signature as the real host does, keeps the commands that it
got, and can misbehave in the ways that a client must notice.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import socketserver
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


class Fail(Exception):
    """The host refuses a command with these words."""


class Host:
    def __init__(self, profile, replies=None, fault=None):
        self.profile, self.fault = profile, fault
        self.root = profile.with_name(profile.name + ".host-v1")
        self.replies = {} if replies is None else replies
        self.key, self.generation, self.commands, self.problems = os.urandom(32), str(uuid.uuid4()), [], []
        self.nonces = set()
        host = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                host.serve(self)

            def log_message(self, *args):
                pass

        self.server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        # A stopped command closes its connection before the answer.
        self.server.handle_error = lambda *_: None
        self.port = self.server.server_address[1]

    def __enter__(self):
        self.publish()
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()

    @property
    def name(self):
        return "default" if self.fault == "unnamed" else str(self.profile)

    def publish(self):
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        beside = lambda suffix: self.profile.with_name(self.profile.name + suffix)
        beside(".host-owner.sqlite").write_bytes(b"")
        paths = {"profileNamespace": str(self.profile), "dataRoot": str(self.root)}
        beside(".host-owner.json").write_text(compact({"formatVersion": 1, "generation": self.generation, "pid": os.getpid(), "kind": "headless", "phase": "ready", "startedAt": "2026-01-01T00:00:00.000Z", **paths}))
        control = self.root / "host-control.json"
        control.write_text(compact({"formatVersion": 1, **paths, "profileNamespace": self.name, "ownerGeneration": self.generation, "transport": {"kind": "http-loopback", "port": self.port}, "token": b64(self.key)}))
        control.chmod(0o600)

    def sign(self, direction, fields, body):
        return b64(hmac.new(self.key, f"poracode-control-{direction}:2\0{compact(fields)}\0".encode() + body, hashlib.sha256).digest())

    def serve(self, request):
        body = request.rfile.read(int(request.headers["content-length"]))
        given = request.headers["authorization"] or ""
        issued, nonce, proof = given.removeprefix("Poracode-Control ").split(".")
        right = self.sign("request", ["POST", "/control", f"127.0.0.1:{self.port}", int(issued), nonce], body)
        if request.path != "/control" or proof != right or nonce in self.nonces or abs(time.time() * 1000 - int(issued)) > 5000 or request.headers["host"] != f"127.0.0.1:{self.port}":
            self.problems.append("a request without a valid signature")
        self.nonces.add(nonce)
        message = json.loads(body)
        if sorted(message) != ["operation", "ownerGeneration", "payload", "requestId", "version"] or message["version"] != 2:
            self.problems.append(f"a request of the wrong form: {message}")
        admin = message["operation"] == "admin"
        if self.fault == "old" or (self.fault == "no-admin" and admin):
            return self.send(request, 400, b"", None)
        if admin:
            command = message["payload"]["command"]
            self.commands.append((message["payload"]["adminVersion"], command))
            try:
                outcome = {"ok": True, "data": self.reply(command)}
            except Fail as error:
                outcome = {"ok": False, "error": str(error)}
            result = {"adminVersion": message["payload"]["adminVersion"] + (self.fault == "version"), "outcome": outcome}
        else:
            result = {"profileNamespace": self.name, "dataRoot": str(self.root), "mode": "headless", "state": "ready", "operations": ["describe", "issue-pairing"], "capabilities": {}, "remoteProtocolVersion": 3, "endpoint": None}
        reply = {"version": 2, "requestId": str(uuid.uuid4()) if self.fault == "request-id" else message["requestId"], "ownerGeneration": self.generation, "ok": True, "result": result}
        if self.fault == "refused":
            del reply["result"]
            reply.update(ok=False, error={"code": "stopping"})
        data = compact(reply).encode()
        if self.fault == "syntax":
            data = data[:-1]
        proof = self.sign("response", [given, 200], data)
        if self.fault == "proof":
            proof = self.sign("response", [given, 201], data)
        if self.fault == "cut":
            request.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n{}")
            request.close_connection = True
            return None
        return self.send(request, 200, data, None if self.fault == "unsigned" else proof)

    def send(self, request, status, body, proof):
        request.send_response(status)
        request.send_header("Content-Length", str(len(body)))
        request.send_header("Connection", "close")
        if proof:
            request.send_header("X-Poracode-Control-Proof", proof)
        request.end_headers()
        request.wfile.write(body)
        request.close_connection = True

    def reply(self, command):
        found = self.replies.get(command["action"])
        if callable(found):
            return found(command)
        if isinstance(found, Exception):
            raise found
        if found is None:
            raise Fail(f"no reply for {command['action']}")
        return found
