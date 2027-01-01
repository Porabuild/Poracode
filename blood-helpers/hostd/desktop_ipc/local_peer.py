"""Private, byte-stream application peer for native listener tests."""
from contextlib import contextmanager
import os
from pathlib import Path
import socket
import tempfile
import uuid


if os.name == "nt":
    import _winapi

    class PipePeer:
        def __init__(self, handle):
            self.handle = handle
            self.timeout = 8000

        def __enter__(self):
            return self

        def __exit__(self, *_):
            _winapi.CloseHandle(self.handle)

        def settimeout(self, seconds):
            self.timeout = int(seconds * 1000)

        def finish(self, operation):
            if _winapi.WaitForSingleObject(operation.event, self.timeout) != _winapi.WAIT_OBJECT_0:
                operation.cancel()
                operation.GetOverlappedResult(True)
                raise TimeoutError("application pipe")
            count, error = operation.GetOverlappedResult(True)
            if error:
                raise OSError(error, "application pipe")
            return count

        def recv(self, size):
            op, _ = _winapi.ReadFile(self.handle, size, overlapped=True)
            count = self.finish(op)
            return op.getbuffer()[:count]

        def sendall(self, data):
            op, _ = _winapi.WriteFile(self.handle, data, overlapped=True)
            assert self.finish(op) == len(data)

    class PipeServer:
        def __init__(self):
            self.address = rf"\\.\pipe\poracode-test-{uuid.uuid4()}"
            self.next = self.create(_winapi.FILE_FLAG_FIRST_PIPE_INSTANCE)

        def create(self, extra=0):
            return _winapi.CreateNamedPipe(
                self.address, _winapi.PIPE_ACCESS_DUPLEX | _winapi.FILE_FLAG_OVERLAPPED | extra,
                _winapi.PIPE_WAIT, 8, 65536, 65536, 0, _winapi.NULL,
            )

        def accept(self):
            peer = PipePeer(self.next)
            self.next = self.create()
            try:
                peer.finish(_winapi.ConnectNamedPipe(peer.handle, overlapped=True))
            except BaseException:
                _winapi.CloseHandle(peer.handle)
                raise
            return peer, self.address

        def close(self):
            _winapi.CloseHandle(self.next)


@contextmanager
def local_server():
    if os.name == "nt":
        server = PipeServer()
        try:
            yield server, server.address
        finally:
            server.close()
    else:
        # Keep the Unix socket path below the Darwin sockaddr_un limit.
        with tempfile.TemporaryDirectory(prefix="poracode-pipe-", dir="/tmp") as directory, socket.socket(socket.AF_UNIX) as server:
            path = str(Path(directory) / "app")
            server.bind(path)
            server.listen()
            server.settimeout(8)
            yield server, path
