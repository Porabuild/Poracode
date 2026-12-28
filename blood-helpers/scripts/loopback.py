"""A raw loopback HTTP peer that records exact request bytes."""
from __future__ import annotations

import re
import socket
import threading


class Peer:
    """Answer each connection with the next canned reply, then keep listening."""

    def __init__(self, replies, *, silent=0.0, chunks=False):
        self.replies = list(replies)
        self.silent = silent
        self.chunks = chunks
        self.requests = []
        self.stopped = threading.Event()
        self.server = socket.create_server(("127.0.0.1", 0))
        self.port = self.server.getsockname()[1]
        self.thread = threading.Thread(target=self.run, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stopped.set()
        # accept() is not woken by close() on every system.
        try:
            socket.create_connection(("127.0.0.1", self.port), timeout=2).close()
        except OSError:
            pass
        self.thread.join(timeout=10)
        self.server.close()

    def run(self):
        while not self.stopped.is_set():
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            with conn:
                if self.stopped.is_set():
                    return
                conn.settimeout(10)
                try:
                    self.exchange(conn)
                except OSError:
                    pass

    def exchange(self, conn):
        data = b""
        while b"\r\n\r\n" not in data:
            part = conn.recv(65536)
            if not part:
                break
            data += part
        head, _, body = data.partition(b"\r\n\r\n")
        size = re.search(rb"(?i)\r\ncontent-length: *(\d+)", head)
        while size and len(body) < int(size[1]):
            part = conn.recv(65536)
            if not part:
                break
            body += part
        self.requests.append((head.replace(str(self.port).encode(), b"PORT"), body))
        if self.silent:
            self.stopped.wait(self.silent)
            return
        reply = self.replies.pop(0) if self.replies else b"HTTP/1.1 204 No Content\r\n\r\n"
        if self.chunks:
            for i in range(len(reply)):
                conn.sendall(reply[i:i + 1])
        else:
            conn.sendall(reply)


def status(code, reason=b"OK"):
    return b"HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" % (code, reason)


def closed_port():
    with socket.create_server(("127.0.0.1", 0)) as server:
        return server.getsockname()[1]
