"""Verify listener ownership with disposable children. Never enumerate other users' ports."""

import ctypes
from contextlib import contextmanager
import ipaddress
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SHELL = ROOT / "blood/packages/shell_desktop"


class Row(ctypes.LittleEndianStructure):
    _fields_ = [
        ("pid", ctypes.c_uint32), ("port", ctypes.c_uint32),
        ("birth", ctypes.c_uint64), ("permitted", ctypes.c_uint32),
        ("address", ctypes.c_char * 64), ("name", ctypes.c_char * 300),
    ]


def library(folder):
    assert ctypes.sizeof(Row) == 384
    path = folder / ("device.dll" if os.name == "nt" else "device.so")
    command = [os.getenv("BLOOD_TEST_CC", "clang"), "-std=c17", "-Wall", "-Wextra",
               "-Werror", str(SHELL / "local_ports.c"), "-o", str(path)]
    if os.name == "nt":
        command.extend(["-shared", "-DPC_DEVICE_LIBRARY", "-liphlpapi", "-lws2_32"])
    else:
        command.extend(["-fPIC", "-dynamiclib" if sys.platform == "darwin" else "-shared"])
    subprocess.run(command, cwd=folder, check=True)
    lib = ctypes.CDLL(str(path))
    lib.pc_listener_list.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
    lib.pc_listener_list.restype = ctypes.c_int32
    lib.pc_listener_close.argtypes = [ctypes.c_uint32, ctypes.c_uint64, ctypes.c_uint32,
                                      ctypes.c_char_p, ctypes.c_size_t]
    lib.pc_listener_close.restype = ctypes.c_int32
    return lib


@contextmanager
def child(folder, ignore=False):
    code = """
import json, signal, socket, sys
if sys.argv[1] == 'yes':
    signal.signal(signal.SIGTERM,signal.SIG_IGN)
sockets = []
for _ in range(2):
    item = socket.socket()
    item.bind(('127.0.0.1', 0))
    sockets.append(item)
sockets[0].listen(1)
print(json.dumps([s.getsockname()[1] for s in sockets]),flush=True)
sys.stdin.readline()
"""
    p = subprocess.Popen([sys.executable, "-I", "-c", code, "yes" if ignore else "no"],
                         cwd=folder, stdout=subprocess.PIPE, stdin=subprocess.PIPE, text=True)
    try:
        assert p.stdout is not None
        ports = json.loads(p.stdout.readline())
        yield p, ports
    finally:
        if p.stdin:
            p.stdin.close()
        if p.stdout:
            p.stdout.close()
        if p.poll() is None:
            p.wait(timeout=5)


def inspect(lib, p):
    assert p.poll() is None
    rows = (Row * 128)()
    count = lib.pc_listener_list(p.pid, rows, ctypes.sizeof(rows))
    assert 0 <= count <= len(rows), count
    assert all(r.pid == p.pid for r in rows[:count])
    return rows[:count]


def check(lib, folder):
    with child(folder) as (p, ports):
        records = inspect(lib, p)
        assert [r.port for r in records] == [ports[0]], "Only the listening socket can be listed"
        row = records[0]
        assert row.name and ipaddress.ip_address(row.address.decode()).is_loopback
        assert row.permitted and row.birth and row.pid == p.pid
        assert lib.pc_listener_list(p.pid, ctypes.byref(row), 1) == -1
        for birth, port, address in [(0, row.port, row.address), (row.birth+1, row.port, row.address),
                                     (row.birth, ports[1], row.address), (row.birth, row.port, b"::1")]:
            assert p.poll() is None
            assert not lib.pc_listener_close(p.pid, birth, port, address, len(address))
            assert [r.port for r in inspect(lib, p)] == [row.port]
        print("PASS  stale PID identity, wrong address and a bound non-listener are rejected")
        assert p.poll() is None
        assert lib.pc_listener_close(p.pid, row.birth, row.port, row.address, len(row.address)) == 1
        assert p.wait(timeout=4) != 0
        print("PASS  verified the confirmed child's listener disappeared")
    if os.name != "nt":
        with child(folder, True) as (p, _):
            row = inspect(lib, p)[0]
            assert not lib.pc_listener_close(p.pid, row.birth, row.port, row.address, len(row.address))
            assert [r.port for r in inspect(lib, p)] == [row.port]
            print("PASS  an ignored stop is reported as retained without escalation")


def device():
    from isolated_workspace import SOURCE, isolated_workspace, run_guarded

    with isolated_workspace("listener") as (work, env), child(work.parent) as (p, ports):
        target = "packages/shell_desktop/listener_device_tests.blood"
        shutil.copyfile(SOURCE / "tests/listener_device.blood", work / target)
        env.update(PC_FIXTURE_PID=str(p.pid), PC_FIXTURE_PORT=str(ports[0]))
        run_guarded(work, env, [target])
        assert p.wait(timeout=4) != 0
        print("PASS  isolated desktop confirmation through the Blood device adapter")


if __name__ == "__main__":
    path = ROOT / "tmp/blood"
    path.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path, prefix="listener-test-") as directory:
        loaded = library(Path(directory))
        try:
            check(loaded, Path(directory))
        finally:
            if os.name == "nt":
                import _ctypes
                _ctypes.FreeLibrary(loaded._handle)
    if "--device" in sys.argv:
        device()
