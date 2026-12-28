"""Security assertions for deliberate fail-closed behavior outside parity counts.

Exercise only the candidate, with disposable keys, local services and an isolated
owner. Running this file never rewrites the paired comparison receipts.
"""
from __future__ import annotations

import contextlib
import json
import os
import shutil
import subprocess as sp
from pathlib import Path
import socket
import tempfile

from executor import local_endpoint, provision
from lab import BIN, ROOT, RUST, SYSTEM, WINDOWS, compact, disposable, executable, identical, require, running, sandbox
from verify_credstore import DELETE, GET, KEY, OTHER, SEAL, VAULT, invoke
from verify_mcp_relay import ask, finish, message, proxy, proxy_config, send, stdio
from verify_relay_server import relay, response


def concurrent_seals():
    binary = executable(BIN, "credstore")
    with sandbox("publication") as (root, env):
        for first, second in [(KEY, OTHER), (OTHER, KEY)]:
            keys = [first, second]
            with contextlib.ExitStack() as stack:
                writers = [stack.enter_context(running([binary, "--op"], root, env)) for _ in keys]
                for child, key in zip(writers, keys):
                    child.stdin.write(compact({**SEAL, "keyBase64": key}) + b"\n")
                    child.stdin.flush()
                replies = []
                for child in writers:
                    out, err = child.communicate(timeout=10)
                    require(child.returncode == 0 and not err, "writer process failed")
                    replies.append(json.loads(out))
            winners = [i for i, obj in enumerate(replies) if obj == {"ok": True, "created": True}]
            require(len(winners) == 1, "concurrent publication lost exclusivity")
            identical("losing writer", "collision", replies[1 - winners[0]]["code"])
            identical("stored winner", keys[winners[0]], invoke(binary, root, env, GET)["keyBase64"])
            require(invoke(binary, root, env, DELETE)["deleted"], "winner cleanup")
            require(not list(Path(env[VAULT]).iterdir()), "orphan credential file")


def linked_record():
    binary = executable(BIN, "credstore")
    with sandbox("private") as (root, env), tempfile.TemporaryDirectory() as work:
        outside = Path(work).resolve()
        require(not outside.is_relative_to(ROOT.parent), "linked test would be in the repository")
        source = outside / "original"
        source.write_bytes(compact(SEAL))
        vault = outside / "vault"
        vault.mkdir()
        link = vault / "vault-unit.json"
        link.symlink_to(source)
        env[VAULT] = str(vault)
        for value in (GET, DELETE, SEAL):
            result = invoke(binary, root, env, value)
            require(not result["ok"] and "keyBase64" not in result, "accepted linked credential")
        require(link.is_symlink() and source.read_bytes() == compact(SEAL), "mutated external file")


def relay_boundaries():
    with relay(executable(BIN, "relay-server")) as server:
        owner, _ = server.host()
        conn = server.send(b"GET /s/test/api HTTP/1.1\r\nHost: localhost\r\n\r\n")
        request = owner.recv("req")["id"]
        for fields in [dict(headers={"X-A": "a\r\nX-B: unsafe"}),
                       dict(headers={"X-A\n": "danger"}),
                       dict(headers={}, setCookies=["cookie=0\r\nX-B: unsafe"])]:
            owner.json(dict(t="res", id=request, status=200, body="", **fields))
        owner.json(dict(t="res", id=request, status=204, headers={}, body=""))
        data = response(conn)
        require(data.startswith(b"HTTP/1.1 204 ") and b"unsafe" not in data, "invalid response not refused")


def hidden_names():
    """Rust maps a name with a NUL to the project root, and so removes the project."""
    with sandbox("nul") as (root, env):
        project = root / "project"
        (project / "folder").mkdir(parents=True)
        (project / "folder/file").write_bytes(b"kept")
        before = sorted(str(path) for path in project.rglob("*"))
        frames = [dict(protocolVersion=2, id=index, kind=kind, projectRoot=str(project), path=path, recursive=True, force=True, contentBase64="eA==", **{"from": path, "to": path})
                  for index, (kind, path) in enumerate((kind, path) for kind in ("rm", "write", "writeNew", "mkdir", "read", "stat", "readdir", "find", "rename", "moveNoReplace") for path in ("x\0", "\0", "folder/\0", "folder\0/file"))]
        done = sp.run([executable(BIN, "wslfs"), "--serve-v2"], input=b"\n".join(map(compact, frames)) + b"\n", capture_output=True, cwd=root, env=env, timeout=20)
        replies = [json.loads(line) for line in done.stdout.splitlines()]
        require(len(replies) == len(frames) and all("error" in reply or reply["result"].get("exists") is False or reply["result"].get("entries") == [] for reply in replies),
            f"a hidden name was accepted {replies}")
        identical("project after refused names", before, sorted(str(path) for path in project.rglob("*")))
        identical("file after refused names", b"kept", (project / "folder/file").read_bytes())


def occupied_endpoint():
    with local_endpoint() as short, sandbox("occupied") as (root, env):
        cfg = provision(short)
        endpoint = Path(cfg["pipeEndpoint"])
        for as_socket in (False, True):
            with socket.socket(socket.AF_UNIX) as sock:
                if as_socket:
                    sock.bind(str(endpoint))
                    sock.listen()
                else:
                    endpoint.write_bytes(b"fixture")
                before = endpoint.stat()
                folder = root / ("socket" if as_socket else "file")
                with running([executable(BIN, "execd"), "--serve", folder], root, env) as child:
                    out, _ = child.communicate(compact(cfg) + b"\n", timeout=10)
                    require(child.returncode != 0 and b"service-ready" not in out, "unrelated endpoint replaced")
                identical("endpoint identity", before.st_ino, endpoint.stat().st_ino)
                if not as_socket:
                    identical("unrelated file", b"fixture", endpoint.read_bytes())
            endpoint.unlink()


def cursor_cycle():
    with sandbox("cursor") as (root, env):
        cfg = proxy_config(stdio("cycle"))
        with proxy(executable(BIN, "mcp-relay"), root, env, cfg) as child:
            ask(child, "initialize", 1, {"protocolVersion": "2025-11-25"})
            send(child, message("notifications/initialized"))
            result = ask(child, "tools/list", 2, {})
            identical("cycle error", -32000, result["error"]["code"])
            require("cursor" in result["error"]["message"], "cycle not detected")
            finish(child)


def schannel_revocation():
    from mcp_http import fixture
    from tls_fixture import certificates
    from verify_mcp_relay import network, payload, probe

    with sandbox("revocation") as (root, env), certificates() as pki:
        local = env | {"SSL_CERT_FILE": str(pki / "ca.pem")}
        # Same issuing CA, loopback address and signed CRL. Only the second
        # certificate's serial is revoked. No request may reach its handler.
        for certificate in ("local", "revoked"):
            with fixture(pki=pki, certificate=certificate) as mock:
                result = probe(executable(BIN, "mcp-relay"), root, local, payload(network(mock)))
                if certificate == "local":
                    require(result["status"] == "available" and mock.calls, "valid endpoint unavailable")
                else:
                    require(result["status"] == "unavailable" and not mock.calls, "revoked endpoint accepted")


def deep_search():
    """Git on Windows leaves out folders beyond MAX_PATH unless long paths are on."""
    from verify_git_helper import batch, repo, req
    with repo() as (root, env, path):
        # Only the extended form of a path can create and remove such a tree.
        top = "\\\\?\\" + str(path / "deep")
        folder = "\\".join([top, *["folder-" + "x" * 40] * 6])
        try:
            os.makedirs(folder)
            Path(folder, "needle.txt").write_bytes(b"found")
            found = []
            for folder_of in (RUST, BIN):
                rows, _ = batch(executable(folder_of, "git-helper"), "--serve-v3", root, env,
                                [req("searchFiles", rootPath=str(path), query="needle")])
                found.append([entry for entry in rows[0].get("fileEntries", [])])
            require(len(found[1]) == 1, f"a file beyond MAX_PATH is missing: {found}")
            print(f"deep search: Rust found {len(found[0])}, Blood found {len(found[1])}")
        finally:
            shutil.rmtree(top)


def custody_faults():
    # Keep fault injection out of the shipped code and differential receipts.
    from lab import TMP, isolated
    TMP.mkdir(exist_ok=True)
    with disposable(TMP, "custody-") as root:
        env = isolated(root)
        source = ROOT / "scripts/fixtures" / ("custody_" + SYSTEM + ".c")
        output = root / ("kernel.exe" if WINDOWS else "kernel")
        flags = ["--target=x86_64-pc-windows-msvc", "-fms-runtime-lib=static", "-ladvapi32"] if WINDOWS else []
        sp.run([os.environ.get("BLOOD_CC", "clang"), "-std=c11", "-O2", source, "-o", output, *flags],
               cwd=root, check=True, timeout=30)
        sp.run([output], cwd=root, env=env, check=True, timeout=15)


if __name__ == "__main__":
    checks = [concurrent_seals, relay_boundaries, cursor_cycle]
    if not WINDOWS:
        checks.extend([linked_record, occupied_endpoint])
    if WINDOWS:
        from executor_faults import windows_drain
        checks.extend([windows_drain, schannel_revocation, deep_search])
    if SYSTEM == "linux":
        checks.append(hidden_names)
    if SYSTEM in ("windows", "linux"):
        checks.append(custody_faults)
    for check in checks:
        check()
        print(check.__name__, "passed", flush=True)
