"""Write transcripts into a store of the newest schema, sound or damaged on purpose."""
import base64
import hashlib
import json
import sqlite3

import hostdb_seed as seed

BLOCK = 8192


def units(text):
    return text.encode("utf-16-le", "surrogatepass")


def dumps(value):
    return value if value is None or isinstance(value, (str, bytes, int)) else json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Store:
    """Use it as a context. Constraints are off, so that damage can be stored."""

    def __init__(self, path):
        self.db = sqlite3.connect(path, isolation_level=None)

    def __enter__(self):
        # Triggers normalize search text. No case reads what this returns.
        self.db.create_function("schedule_search_text", 1, lambda s: s)
        self.db.execute("PRAGMA foreign_keys=OFF")
        self.db.execute("PRAGMA ignore_check_constraints=ON")
        self.db.execute("BEGIN")
        self.row("projects", id="p1", name="P", location_kind="posix", location_path="/tmp/p1", created_at="2026-01-01T00:00:00.000Z")
        self.places = {}
        self.head_id = 0
        return self

    def __exit__(self, kind, *_):
        self.db.execute("COMMIT" if kind is None else "ROLLBACK")
        self.db.close()

    def row(self, table, **values):
        names = ",".join(values)
        self.db.execute(f"INSERT INTO {table} ({names}) VALUES ({','.join('?' * len(values))})", list(values.values()))

    def thread(self, name="t1", **values):
        self.row("threads", **{**dict(id=name, project_id="p1", title=f"T {name}", agent_kind="claude", config="{}", status="inactive", attention="none",
                                      created_at="2026-01-01T00:00:00.000Z", updated_at="2026-01-02T00:00:00.000Z"), **values})

    def item(self, name, kind="assistant_message", payload=None, streams="{}", state="completed", parent=None, at=None, thread="t1"):
        at = self.places.get(thread, 0) if at is None else at
        self.places[thread] = max(self.places.get(thread, 0), at + 1)
        self.row("thread_runtime_items", thread_id=thread, item_id=name, position=at, type=kind, state=state, payload=dumps(payload),
                 streams=dumps(streams), parent_item_id=parent)

    def head(self, item, stream, text, seeded=0, thread="t1", order=0, key=None, blocks=None, **change):
        """`seeded` units of the text are in the seed, the rest in blocks."""
        self.head_id += 1
        data = units(text)
        rest = [data[i:i + 2 * BLOCK] for i in range(2 * seeded, len(data), 2 * BLOCK)] if blocks is None else blocks
        size = len(data) // 2
        left = (size - seeded) % BLOCK
        whole = json.dumps(text, ensure_ascii=False)[1:-1]
        row = dict(seed_chars=seeded, head_chars=size, next_seq=len(rest), open_seq=len(rest) - 1 if left else None, open_chars=left,
                   head_wire_bytes=len(whole.encode("utf-8", "surrogatepass")), head_json_units=len(units(whole)) // 2,
                   head_has_content=1 if text.strip() else 0, head_last_unit=int.from_bytes(data[-2:], "little") if data else -1)
        self.row("thread_runtime_item_stream_heads", head_id=self.head_id, thread_id=thread, item_id=item,
                 stream_key=key or json.dumps(stream, ensure_ascii=False), stream_order=order, **{**row, **change})
        for i, block in enumerate(rest):
            seq, chars, block = block if isinstance(block, tuple) else (i, len(block) // 2, block)
            self.row("thread_runtime_item_stream_head_blocks", head_id=self.head_id, seq=seq, chars=chars, data=block)

    def tail(self, item, stream, texts, elided=0, thread="t1"):
        for i, text in enumerate(texts):
            self.row("thread_runtime_item_stream_chunks", thread_id=thread, item_id=item, stream=stream, seq=i, chars=len(units(text)) // 2, text=text)
        if elided is not None:
            self.row("thread_runtime_item_stream_state", thread_id=thread, item_id=item, stream=stream, next_seq=len(texts),
                     tail_chars=sum(len(units(t)) // 2 for t in texts), elided_chars=elided)

    def blob(self, data, encoding="data_url", header="data:image/png;base64,", mime="image/png", inline=None, digest=None):
        text = {"data_url": lambda: header + base64.b64encode(data).decode(), "raw_base64": lambda: base64.b64encode(data).decode()}.get(
            encoding, lambda: data.decode(errors="replace"))()
        digest = digest or hashlib.sha256(text.encode()).hexdigest()
        inline = inline or len(text.encode())
        self.db.execute("INSERT OR IGNORE INTO runtime_inline_image_blobs VALUES (?,?,?,?,?,?,NULL,NULL)", (digest, encoding, header, mime, data, inline))
        return {"$poracodeInlineImageBlob": 1, "hash": digest, "mime": mime, "bytes": inline}

    def ref(self, item, path, digest, thread="t1"):
        self.row("thread_runtime_item_image_refs", thread_id=thread, item_id=item, path_json=dumps(path), blob_hash=digest)

    def origin(self, item, owner="codex.file-change/v1", thread="t1", version=1):
        self.row("thread_runtime_item_payload_origins", thread_id=thread, item_id=item, format_owner_key=owner, origin_format_version=version)

    def turn(self, i, start="s", end="e", anchor=None, thread="t1"):
        self.row("thread_completed_turns", thread_id=thread, idx=i, started_at=start, ended_at=end, anchor_item_id=anchor)

    def output(self, text, thread="t1", chunked=False, length=None, **more):
        data = units(text)
        self.row("thread_terminal_scrollback", thread_id=thread, transcript="" if chunked else text, chunked=int(chunked),
                 output_length=len(data) // 2 if length is None else length, **more)
        for i in range(0, len(data) if chunked else 0, 2 * BLOCK):
            part = data[i:i + 2 * BLOCK]
            self.row("thread_terminal_scrollback_chunks", thread_id=thread, seq=i, chars=len(part) // 2, data=part)


def message(text, **more):
    return {"content": [{"kind": "text", "text": text}], **more}


def picture(width=64, height=48, size=9000):
    return seed.url("image/png", seed.png(width, height, size))
