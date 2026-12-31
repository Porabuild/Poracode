"""Deterministic, local child processes for PTY and pipe checks."""
import hashlib
import os
import signal
import sys
import time
from pathlib import Path


def emit(data, fd=1):
    while data:
        n = os.write(fd, data)
        if not n:
            raise OSError("closed descriptor")
        data = data[n:]


def read(n):
    got = bytearray()
    while len(got) < n:
        chunk = os.read(0, n - len(got))
        if not chunk:
            break
        got += chunk
    return bytes(got)


def main():
    if os.name == "nt":
        import msvcrt
        for fd in (0, 1, 2):
            if not os.isatty(fd):
                msvcrt.setmode(fd, os.O_BINARY)
    mode = sys.argv[1]
    if mode in ("echo", "multiplex"):
        emit(b"ready.")
        if mode == "multiplex":
            emit(read(6))
            Path(sys.argv[2]).touch()
            # More than a full Windows read (48 KiB) must remain paused.
            emit(bytes(range(256)) * 256)
        end = time.monotonic() + 40
        while time.monotonic() < end:
            data = os.read(0, 65536)
            if not data or data == b"FINISH":
                break
            emit(data)
        return 17
    if mode == "pipe":
        emit(b"ready.")
        count = int(sys.argv[2])
        data = read(count)
        emit(b"private-stderr", 2)
        emit(data)
        return 19
    if mode == "tail":
        emit(b"PRIVATE_TEST_MARKER:x" * 32768 + b"END", 2)
        emit(b"one.")
        read(1)
        emit(b"two", 2)
        emit(b"two.")
        read(1)
        return 0
    if mode == "pause":
        emit(b"ready.")
        read(1)
        emit(b"x" * (4 * 1024 * 1024 + 8192))
        return 0
    if mode == "once":
        emit(bytes.fromhex(sys.argv[2]))
        return 0
    if mode == "record":
        Path(sys.argv[2]).write_text("started")
        emit(b"live")
        time.sleep(20)
        return 0
    if mode == "gap":
        emit(b"\x1b]2;prior")
        until = time.monotonic() + 15
        while not Path(sys.argv[2]).exists() and time.monotonic() < until:
            time.sleep(0.005)
        emit(b"-gap")
        Path(sys.argv[3]).touch()
        read(1)
        emit(b"-after\x07")
        read(1)
        return 0
    if mode == "osc":
        emit(b"\x1b]2;Term")
        read(1)
        emit(b"inal\x07\x1b]7;file://host/demo\x1b\\\x1b]7501;state=working:app=task\x07")
        emit(b"\x1b]9;{\"test\":true}\x07\x1b]99;p=title:hello\x07\x1b]777;notify;title;body\x07")
        emit(b"\x1b]133;A\x07\x1b]133;D;-2;other\x07\x1b]633;E;echo\\x20hi;n\x07\x1b]633;P;key=abc\x07")
        emit(b"\x1b[32mready-for-prompt\x1b[0m\r\n")
        read(1)
        return 0
    if mode == "groups":
        import subprocess
        grandchild = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(2)"],
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, process_group=0)
        emit(f"{grandchild.pid:010d}".encode())
        return grandchild.wait()
    if mode == "alias":
        emit(os.environ["BH_ALIAS"].encode())
        return 0
    if mode == "lease":
        emit(b"live")
        time.sleep(70)
        return 0
    if mode == "trigger":
        emit(b"live")
        until = time.monotonic() + 15
        while not Path(sys.argv[2]).exists() and time.monotonic() < until:
            time.sleep(0.005)
        return 7
    if mode == "pressure":
        emit(b"blocked")
        time.sleep(20)
        return 0
    if mode == "pty":
        def caught(*_):
            emit(b"caught-int")
            sys.exit(22)
        signal.signal(signal.SIGINT, caught)
        emit(b"pty-online\r\n")
        while True:
            data = sys.stdin.buffer.readline().rstrip(b"\r\n")
            if data == b"exit":
                return 23
            cols, rows = os.get_terminal_size(1)
            digest = hashlib.sha256(data).hexdigest()
            emit(f"{cols}/{rows}/{digest}/pty-ack\r\n".encode())
    if mode == "throughput":
        if os.name != "nt":
            import tty
            tty.setraw(0)
        block = bytes(range(256)) * 256
        for _ in range(176):
            emit(block)
        return 0
    raise ValueError(mode)


if __name__ == "__main__":
    sys.exit(main())
