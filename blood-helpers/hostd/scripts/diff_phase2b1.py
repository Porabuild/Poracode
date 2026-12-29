#!/usr/bin/env python3
"""Rust-vs-Blood differential suite for Phase 2B-1 media, uploads, images, and static web."""
from __future__ import annotations

import argparse
import base64
import gzip
import json
import sqlite3
import subprocess as sp
import sys
import tempfile
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_phase1 import http_req, start_hostd, stop_hostd  # noqa: E402
from diff_phase2a import pair  # noqa: E402


def hdr_get(hdrs: dict[str, str], name: str) -> str:
    low = name.lower()
    for k, v in hdrs.items():
        if k.lower() == low:
            return v
    return ""


def start_hostd_web(binary: Path, root: Path, web_root: Path):
    env_args = ["--web-root", str(web_root)]
    proc = sp.Popen(
        [
            str(binary),
            "--serve",
            "--root",
            str(root),
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--mint-pairing-token",
            "--exit-on-stdin-eof",
            *env_args,
        ],
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        stderr=sp.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    line = proc.stdout.readline().strip()
    assert line, f"hostd exited before ready: {proc.stderr.read() if proc.stderr else ''}"
    ready = json.loads(line)
    assert ready.get("type") == "ready", f"unexpected ready line: {ready}"
    return proc, ready


def exercise_phase2b1(binary: Path, label: str) -> dict:
    with tempfile.TemporaryDirectory(prefix=f"poracode-diff2b1-{label}-") as tmp:
        base = Path(tmp)
        root = base / "profile.host-v1"
        proj = base / "proj"
        web_root = base / "web"
        outside = base / "outside"
        proj.mkdir()
        web_root.mkdir()
        (web_root / "assets").mkdir()
        outside.mkdir()
        sp.run(["git", "init", "-q", str(proj)], check=True)

        index_html = (
            '<!doctype html><html><head><script type="module" src="./assets/app.js"></script>'
            "</head><body>poracode-shell</body></html>"
        )
        big_js = ("console.log('poracode-gzip-parity');\n" * 80).encode("utf-8")
        (web_root / "index.html").write_text(index_html, encoding="utf-8")
        (web_root / "assets" / "app.js").write_bytes(big_js)
        (web_root / "service-worker.js").write_text(
            "const v='__PORACODE_BUILD_VERSION__';", encoding="utf-8"
        )
        media_file = proj / "clip.png"
        media_bytes = b"0123456789ABCDEF"
        media_file.write_bytes(media_bytes)
        bad_file = proj / "notes.xyz"
        bad_file.write_text("nope", encoding="utf-8")
        svg_file = base / "pic.svg"
        svg_bytes = b'<svg xmlns="http://www.w3.org/2000/svg"></svg>'
        svg_file.write_bytes(svg_bytes)
        secret_file = outside / "secret.png"
        secret_file.write_bytes(b"SECRET")

        proc, ready = start_hostd_web(binary, root, web_root)
        try:
            host, port = ready["host"], ready["port"]
            _, auth = pair(host, port, ready["pairingToken"])
            wauth = {**auth, "x-poracode-protocol-version": "17"}
            jauth = {**auth, "content-type": "application/json"}
            jwauth = {**wauth, "content-type": "application/json"}

            # 1. /api/v1/attachments
            att_payload = b"hello-v1-attachment"
            st, _, data = http_req(
                host, port, "POST", "/api/v1/attachments", headers=jauth,
                body=json.dumps({
                    "mimeType": "text/plain",
                    "dataBase64": base64.b64encode(att_payload).decode(),
                    "filename": "note.txt",
                }).encode(),
            )
            assert st == 201, f"{label} v1 att post: {st} {data}"
            aid = json.loads(data)["id"]
            st2, _, data2 = http_req(
                host, port, "POST", "/api/v1/attachments", headers=jauth,
                body=json.dumps({
                    "mimeType": "text/plain",
                    "dataBase64": base64.b64encode(att_payload).decode(),
                    "filename": "note.txt",
                }).encode(),
            )
            assert st2 == 201 and json.loads(data2)["id"] == aid
            st, _, bad = http_req(
                host, port, "POST", "/api/v1/attachments", headers=jauth,
                body=json.dumps({"mimeType": "text/html", "dataBase64": "PHg+"}).encode(),
            )
            assert st == 400, f"{label} bad mime: {st} {bad}"
            st, _, bad_id = http_req(host, port, "GET", "/api/v1/attachments/not-a-hex-id", headers=auth)
            assert st == 400, f"{label} bad id: {st} {bad_id}"
            st, hdrs, got = http_req(host, port, "GET", f"/api/v1/attachments/{aid}", headers=auth)
            assert st == 200 and got == att_payload, f"{label} v1 att get: {st} {got}"
            assert "immutable" in hdr_get(hdrs, "cache-control"), f"{label} cc: {hdrs}"
            assert hdr_get(hdrs, "x-content-type-options").lower() == "nosniff"

            # 2. POST /api/files/attachment
            st, _, _ = http_req(
                host, port, "POST", "/api/files/attachment?threadId=t1&name=a.txt",
                headers=auth, body=b"abc",
            )
            assert st == 409, f"{label} file att missing proto: {st}"
            st, _, _ = http_req(
                host, port, "POST", "/api/files/attachment?threadId=t1&name=a.txt",
                headers=wauth, body=b"",
            )
            assert st == 400, f"{label} file att empty: {st}"
            st, _, data = http_req(
                host, port, "POST", "/api/files/attachment?threadId=t1&name=a.txt",
                headers=wauth, body=b"saved-bytes",
            )
            assert st == 200, f"{label} file att ok: {st} {data}"
            saved_p = Path(json.loads(data)["path"])
            assert saved_p.read_bytes() == b"saved-bytes"

            # 3. Chunked attachment uploads
            st, _, data = http_req(
                host, port, "POST", "/api/files/attachment-uploads", headers=jwauth,
                body=json.dumps({"threadId": "t1", "name": "chunked.bin", "size": 10}).encode(),
            )
            assert st == 200, f"{label} upload create: {st} {data}"
            created = json.loads(data)
            uid = created["uploadId"]
            cb = created["chunkBytes"]
            assert cb >= 10
            st, _, _ = http_req(
                host, port, "POST", f"/api/files/attachment-uploads/{uid}/chunk?offset=1",
                headers=wauth, body=b"0123456789",
            )
            assert st == 409, f"{label} bad offset: {st}"
            st, _, data = http_req(
                host, port, "POST", f"/api/files/attachment-uploads/{uid}/chunk?offset=0",
                headers=wauth, body=b"0123456789",
            )
            assert st == 200, f"{label} final chunk: {st} {data}"
            ch_path = Path(json.loads(data)["path"])
            assert ch_path.read_bytes() == b"0123456789"

            st, _, data = http_req(
                host, port, "POST", "/api/files/attachment-uploads", headers=jwauth,
                body=json.dumps({"threadId": "t1", "name": "drop.bin", "size": 5}).encode(),
            )
            uid2 = json.loads(data)["uploadId"]
            st, _, data = http_req(
                host, port, "POST", f"/api/files/attachment-uploads/{uid2}/cancel", headers=wauth,
            )
            assert st == 200 and json.loads(data).get("ok") is True, f"{label} cancel: {st} {data}"

            # 4. File media ticket / range / headers / renew / 409 changed / release
            loc = {"kind": "posix", "path": str(proj)}
            st, _, _ = http_req(
                host, port, "POST", "/api/files/media-ticket", headers=jauth,
                body=json.dumps({"access": "project", "path": "clip.png", "projectLocation": loc}).encode(),
            )
            assert st == 403, f"{label} unregistered project: {st}"

            st, _, data = http_req(
                host, port, "POST", "/api/projects/command", headers=jwauth,
                body=json.dumps({"kind": "add-existing", "path": str(proj), "name": "Proj"}).encode(),
            )
            assert st == 200, f"{label} add proj: {st} {data}"

            st, _, _ = http_req(
                host, port, "POST", "/api/files/media-ticket", headers=jauth,
                body=json.dumps({"access": "project", "path": "../outside/secret.png", "projectLocation": loc}).encode(),
            )
            assert st == 403, f"{label} traversal: {st}"
            st, _, _ = http_req(
                host, port, "POST", "/api/files/media-ticket", headers=jauth,
                body=json.dumps({"access": "project", "path": "notes.xyz", "projectLocation": loc}).encode(),
            )
            assert st == 415, f"{label} bad media ext: {st}"

            st, _, data = http_req(
                host, port, "POST", "/api/files/media-ticket", headers=jauth,
                body=json.dumps({"access": "project", "path": "clip.png", "projectLocation": loc}).encode(),
            )
            assert st == 200, f"{label} media ticket: {st} {data}"
            mtk = json.loads(data)["ticket"]
            assert mtk.startswith("pc_media_")

            st, hdrs, body = http_req(host, port, "GET", f"/api/files/media?ticket={mtk}")
            assert st == 200 and body == media_bytes, f"{label} media get: {st} {body}"
            assert hdr_get(hdrs, "x-content-type-options").lower() == "nosniff"
            assert "sandbox" in hdr_get(hdrs, "content-security-policy").lower()
            assert hdr_get(hdrs, "x-poracode-media-expires-at") != ""

            st, hdrs, part = http_req(
                host, port, "GET", f"/api/files/media?ticket={mtk}", headers={"range": "bytes=0-3"}
            )
            assert st == 206 and part == b"0123", f"{label} media range: {st} {part}"
            assert hdr_get(hdrs, "content-range") == "bytes 0-3/16"

            st, hdrs, _ = http_req(
                host, port, "GET", f"/api/files/media?ticket={mtk}", headers={"range": "bytes=99999-"}
            )
            assert st == 416 and hdr_get(hdrs, "content-range") == "bytes */16", f"{label} range 416: {st}"

            st, _, _ = http_req(
                host, port, "POST", "/api/files/media-renew", headers=jauth,
                body=json.dumps({"ticket": mtk}).encode(),
            )
            assert st == 200, f"{label} media renew: {st}"

            media_file.write_bytes(b"MODIFIED-CLIP-CONTENT-BYTES")
            st, _, data = http_req(host, port, "GET", f"/api/files/media?ticket={mtk}")
            assert st == 409 and "media_file_changed" in data.decode(), f"{label} changed 409: {st} {data}"

            st, _, _ = http_req(
                host, port, "POST", "/api/files/media-release", headers=jauth,
                body=json.dumps({"ticket": mtk}).encode(),
            )
            assert st == 200
            st, _, _ = http_req(host, port, "GET", f"/api/files/media?ticket={mtk}")
            assert st == 401, f"{label} post-release 401: {st}"

            # 5. Image tickets + local image + SVG disposition + ETag/304
            st, _, data = http_req(
                host, port, "POST", "/api/files/image-ticket", headers=jauth,
                body=json.dumps({"path": str(svg_file)}).encode(),
            )
            assert st == 200, f"{label} img ticket: {st} {data}"
            itk = json.loads(data)["ticket"]
            enc_svg = urllib.parse.quote(str(svg_file), safe="")
            st, hdrs, body = http_req(host, port, "GET", f"/api/files/image?path={enc_svg}&ticket={itk}")
            assert st == 200 and body == svg_bytes, f"{label} img get: {st}"
            assert hdr_get(hdrs, "content-disposition").startswith("attachment"), f"{label} svg disp: {hdrs}"
            assert hdr_get(hdrs, "content-security-policy") == "sandbox"
            etag = hdr_get(hdrs, "etag")
            assert etag.startswith('"')
            st, _, _ = http_req(host, port, "GET", f"/api/files/image?path={enc_svg}&ticket={itk}")
            assert st == 401, f"{label} img replay: {st}"
            st, _, body = http_req(
                host, port, "GET", f"/api/files/image?path={enc_svg}",
                headers={**auth, "if-none-match": etag},
            )
            assert st == 304 and body == b"", f"{label} img 304: {st}"

            # 6. Runtime image route (bad path 400, missing 404, seeded inline image 200 + 304)
            st, _, _ = http_req(host, port, "GET", "/api/threads/t1/items/i1/image?path=bad", headers=auth)
            assert st == 400, f"{label} runtime bad path: {st}"
            enc_ref = urllib.parse.quote('["url"]', safe="")
            st, _, _ = http_req(host, port, "GET", f"/api/threads/t1/items/i1/image?path={enc_ref}", headers=auth)
            assert st == 404, f"{label} runtime missing: {st}"

            # Seed inline image directly in SQLite and fetch via runtime-image.
            con = sqlite3.connect(str(root / "state.sqlite"))
            try:
                data_url = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode()
                con.execute(
                    "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, presentation_mode, sort_order, created_at, updated_at) "
                    "VALUES ('rt-t1', (SELECT id FROM projects LIMIT 1), 'T', 'custom', '{}', 'idle', 'none', 'chat', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
                )
                con.execute(
                    "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload) "
                    "VALUES ('rt-t1', 'rt-i1', 1, 'message', 'completed', ?)",
                    (json.dumps({"url": data_url}),),
                )
                con.commit()
            finally:
                con.close()
            st, hdrs, body = http_req(host, port, "GET", f"/api/threads/rt-t1/items/rt-i1/image?path={enc_ref}", headers=auth)
            assert st == 200 and body == b"\x89PNG\r\n\x1a\nfake", f"{label} runtime seeded: {st} {body}"
            assert "immutable" in hdr_get(hdrs, "cache-control")
            ret_etag = hdr_get(hdrs, "etag")
            st, _, _ = http_req(
                host, port, "GET", f"/api/threads/rt-t1/items/rt-i1/image?path={enc_ref}",
                headers={**auth, "if-none-match": ret_etag},
            )
            assert st == 304, f"{label} runtime 304: {st}"

            # 7. Static web (--web-root)
            st, _, body = http_req(host, port, "GET", "/")
            text = body.decode("utf-8")
            assert st == 200 and 'src="/assets/app.js"' in text and "poracode-build-asset-base" in text, f"{label} index: {st} {text}"
            expected_len = len(body)
            st, hdrs, hbody = http_req(host, port, "HEAD", "/")
            assert st == 200 and hbody == b"" and int(hdr_get(hdrs, "content-length")) == expected_len, f"{label} HEAD /: {st} {hdrs}"
            st, hdrs, rbody = http_req(host, port, "GET", "/", headers={"range": "bytes=0-15"})
            assert st == 206 and len(rbody) == 16 and hdr_get(hdrs, "content-range").startswith("bytes 0-15/"), f"{label} range /: {st}"
            st, hdrs, gbody = http_req(host, port, "GET", "/assets/app.js", headers={"accept-encoding": "gzip"})
            assert st == 200 and hdr_get(hdrs, "content-encoding") == "gzip", f"{label} gzip: {st} {hdrs}"
            assert "immutable" in hdr_get(hdrs, "cache-control")
            assert gzip.decompress(gbody) == big_js
            st, _, _ = http_req(host, port, "GET", "/service-worker.js")
            assert st == 404, f"{label} sw: {st}"
            st, hdrs, _ = http_req(host, port, "GET", "/app?x=1")
            assert st == 308 and hdr_get(hdrs, "location") == "/?x=1", f"{label} 308: {st} {hdrs}"
            st, _, _ = http_req(host, port, "GET", "/thread/abc", headers={"accept": "text/html"})
            assert st == 200, f"{label} spa: {st}"
            st, _, _ = http_req(host, port, "GET", "/thread/abc", headers={"accept": "application/json"})
            assert st == 404, f"{label} non-nav spa: {st}"
            st, _, _ = http_req(host, port, "GET", "/api/does-not-exist", headers={**auth, "accept": "text/html"})
            assert st == 404, f"{label} reserved api: {st}"

            return {
                "v1AttachmentsOk": True,
                "singleAndChunkedUploadsOk": True,
                "fileMediaRangeAnd409Ok": True,
                "localAndRuntimeImagesOk": True,
                "staticWebHeadRangeGzipSpaOk": True,
            }
        finally:
            stop_hostd(proc)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    args = ap.parse_args()
    rust_res = exercise_phase2b1(args.rust.resolve(), "rust")
    blood_res = exercise_phase2b1(args.blood.resolve(), "blood")
    assert rust_res == blood_res, f"mismatch:\nrust={rust_res}\nblood={blood_res}"
    print("OK: Phase 2B-1 differential parity passed:", json.dumps(blood_res))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
