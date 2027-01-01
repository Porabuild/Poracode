"""Private managed storage RPC with real image handles and a disposable owner."""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess as sp
import tempfile
from pathlib import Path

from diff_common import read_line_with_timeout


def registry_args():
    source = (Path(__file__).resolve().parents[2] / "hostdb-writer/migrations/registry.blood").read_text()
    version = re.search(r"LATEST_SCHEMA_VERSION: i64 = (\d+)", source)[1]
    digest = re.search(r'PINNED_REGISTRY_DIGEST: str = "([0-9a-f]{64})"', source)[1]
    return [version, digest]


def read(proc):
    return json.loads(read_line_with_timeout(proc.stdout, 10))


def request(proc, op, params=None, *, ok=True):
    proc.stdin.write(json.dumps({"id": op, "op": op, "params": params or {}}) + "\n")
    proc.stdin.flush()
    reply = read(proc)
    assert reply["id"] == op and reply["ok"] is ok, str(reply)[:500]
    if ok:
        return reply["result"]
    assert reply["error"]["code"] == "host-refused", reply


def exercise(proc, root):
    preview = {"dir": str(root / "cache" / "image-previews-v1")}
    variant = {"dir": str(root / "cache" / "image-card-variants-v1")}
    assert request(proc, "ping", {"activityVersion": 2})["pong"]
    request(proc, "host.imagePreview.list", variant, ok=False)
    request(proc, "host.imagePreview.write", {**preview, "key": "x", "preview": "javascript:alert()"}, ok=False)
    record = {"key": "x", "preview": "data:image/png;base64,AAAA"}
    assert request(proc, "host.imagePreview.write", {**preview, **record}) == {"ok": True}
    assert request(proc, "host.imagePreview.list", preview) == {"entries": [record]}
    image = b"PCV1\timage/png" + b"x" * (2**21 + 7)
    job = {**variant, "key": "x", "totalBytes": len(image)}
    write = request(proc, "host.imageVariant.writeBegin", job)
    upload = {**variant, "writeId": write["writeId"]}
    block = write["chunkBytes"]
    request(proc, "host.imageVariant.writeCommit", upload, ok=False)
    for offset in range(0, len(image), block):
        part = image[offset : offset + block]
        chunk = {**upload, "offset": offset, "dataBase64": base64.b64encode(part).decode()}
        assert request(proc, "host.imageVariant.writeChunk", chunk)["received"] == offset + len(part)
    assert request(proc, "host.imageVariant.writeCommit", upload)["ok"]
    assert request(proc, "host.imageVariant.list", variant)["entries"][0]["size"] == len(image)
    for offset in (0, block, len(image)):
        result = request(proc, "host.imageVariant.readChunk", {**variant, "key": "x", "offset": offset})
        assert result["totalBytes"] == len(image)
        assert base64.b64decode(result["dataBase64"]) == image[offset : offset + block]
    assert request(proc, "host.imageVariant.remove", {**variant, "key": "x"})["ok"]
    assert request(proc, "host.imageVariant.readChunk", {**variant, "key": "x", "offset": 0}) is None
    local = root / "photo.png"
    local.write_bytes(image)
    opened = request(proc, "host.localImage.open", {"path": str(local)})
    assert opened["mime"] == "image/png" and opened["size"] == len(image)
    handle = {"readId": opened["readId"]}
    result = request(proc, "host.localImage.read", {**handle, "offset": 0})
    assert result["totalBytes"] == len(image) and base64.b64decode(result["dataBase64"]) == image[:block]
    assert request(proc, "host.localImage.read", {**handle, "offset": 0})["error"]["status"] == 404
    assert request(proc, "host.localImage.close", handle)["closed"]
    assert request(proc, "host.localImage.open", {"path": "relative.png"})["error"]["status"] == 400
    assert request(proc, "host.imageVariant.writeBegin", job)["writeId"]
    staging = root / "cache" / "thread-transfers" / "owner" / "exports" / "job"
    staging.mkdir(parents=True)
    ops = [
        {"id": 1, "op": "stage_thread_transfer", "params": {"threadId": "missing", "itemsGzipPath": str(staging / "items.json.gz")}},
        {"id": 2, "op": "host.imagePreview.list", "params": preview},
        {"id": 3, "op": "ping"},
        {"id": 4, "op": "shutdown"},
    ]
    proc.stdin.write("".join(json.dumps(op) + "\n" for op in ops))
    proc.stdin.flush()
    assert read(proc) == {"id": 1, "snapshotReady": True}
    results = [read(proc) for _ in range(3)]
    assert {item["id"] for item in results if item["ok"]} == {1, 2, 3}, results
    assert read(proc) == {"id": 4, "ok": True, "result": None}
    assert not list(Path(variant["dir"]).glob(".variant-write-*.tmp"))


def finish(proc):
    try:
        proc.stdin.close()
    except BrokenPipeError:
        pass
    try:
        assert proc.wait(timeout=10) == 0
    except sp.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise


def run(binary: Path, delegated: bool) -> None:
    with tempfile.TemporaryDirectory(prefix="poracode-managed-") as tmp:
        base = Path(tmp).resolve() / "testing"
        root = Path(str(base) + ".host-v1")
        env = {k: v for k, v in os.environ.items() if k.upper() in ("SYSTEMROOT", "WINDIR", "COMSPEC")}
        env.update({k: tmp for k in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR")})
        env.update(PORACODE_BASE_DIR=str(base), DO_NOT_TRACK="1", PORACODE_TELEMETRY_ENABLED="0")
        args = [binary.resolve(), "--own-desktop-v1" if delegated else "--own-headless-v1", root, *registry_args()]
        proc = sp.Popen(args, text=True, stdin=sp.PIPE, stdout=sp.PIPE, env=env)
        try:
            admission = read(proc)
            root.mkdir()
            (root / "host-root.json").write_text(json.dumps({
                "layoutVersion": 1, "profileNamespace": str(base), "dataRoot": str(root),
                "createdAt": "2026-01-01T00:00:00.000Z", "source": {"kind": "empty", "activation": "ready"},
            }))
            if delegated:
                Path(str(base) + ".host-owner.json").write_text(json.dumps({
                    "formatVersion": 1, "managedHostProtocol": 1, "generation": admission["generation"],
                    "kind": "desktop", "phase": "ready", "profileNamespace": str(base), "dataRoot": str(root),
                }))
                args = [binary.resolve(), "--managed-stdio-v2", root, admission["generation"], *registry_args()]
                writer = sp.Popen(args, text=True, stdin=sp.PIPE, stdout=sp.PIPE, env=env)
                try:
                    exercise(writer, root)
                finally:
                    finish(writer)
            else:
                proc.stdin.write(admission["generation"] + "\n")
                exercise(proc, root)
            assert proc.poll() is None
        finally:
            finish(proc)
    print("Managed admission, database, transfer receipts, image RPC, and shutdown passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--blood", required=True, type=Path)
    binary = parser.parse_args().blood
    for delegated in (False, True):
        run(binary, delegated)
