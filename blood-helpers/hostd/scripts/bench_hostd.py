#!/usr/bin/env python3
"""Compare Rust and Blood poracode-hostd binaries across size, linkage, startup, RSS,
idle Node count, HTTP v3, SQLite/FTS5 reads, sustained WS fanout, and stdio streaming.
"""
from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import os
import platform
import sqlite3
import statistics
import subprocess as sp
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import WsClient, http_req, pair, read_line_with_timeout, start_hostd, stop_hostd  # noqa: E402

MACOS_ALLOWED_PREFIXES = ("/usr/lib/", "/System/Library/")
STREAM_PAYLOAD_BYTES = 8 * 1024 * 1024  # 8 MiB live stdio bridge streaming test
CU_LINE_BYTES = 31 * 1024 * 1024  # 31 MiB PR #1930 stdout line target


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, int(round((p / 100.0) * (len(ordered) - 1))))
    return ordered[idx]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def check_linkage(binary: Path) -> dict:
    """Inspect dynamic dependencies and verify system-only linkage on macOS / static ELF on Linux."""
    if sys.platform == "darwin":
        proc = sp.run(["otool", "-L", str(binary)], capture_output=True, text=True, check=True)
        deps: list[str] = []
        disallowed: list[str] = []
        for raw in proc.stdout.splitlines()[1:]:
            line = raw.strip()
            if not line:
                continue
            dep = line.split(" (", 1)[0].strip()
            if dep == str(binary):
                continue
            deps.append(dep)
            if not dep.startswith(MACOS_ALLOWED_PREFIXES):
                disallowed.append(dep)
        return {
            "platform": "darwin",
            "ok": len(disallowed) == 0,
            "deps": deps,
            "disallowed": disallowed,
        }
    if sys.platform.startswith("linux"):
        proc = sp.run(["ldd", str(binary)], capture_output=True, text=True)
        out = (proc.stdout + "\n" + proc.stderr).strip()
        is_static = "not a dynamic executable" in out or "statically linked" in out
        deps = [] if is_static else [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
        return {"platform": "linux", "ok": is_static, "static": is_static, "deps": deps, "disallowed": []}
    return {"platform": sys.platform, "ok": True, "deps": [], "disallowed": []}


def measure_rss_kib(pid: int) -> int | None:
    if os.name == "nt":
        return None
    proc = sp.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True)
    if proc.returncode != 0:
        return None
    raw = proc.stdout.strip()
    return int(raw) if raw.isdigit() else None


def count_descendant_node_processes(root_pid: int) -> list[str]:
    """Return any descendant process command lines running Node under root_pid."""
    if os.name == "nt":
        return []
    proc = sp.run(["ps", "-eo", "pid=,ppid=,comm=,args="], capture_output=True, text=True)
    if proc.returncode != 0:
        return []
    children_by_ppid: dict[int, list[tuple[int, str, str]]] = {}
    for line in proc.stdout.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
        except ValueError:
            continue
        comm = parts[2]
        args = parts[3] if len(parts) > 3 else comm
        children_by_ppid.setdefault(ppid, []).append((pid, comm, args))

    nodes: list[str] = []
    queue = [root_pid]
    seen = {root_pid}
    while queue:
        cur = queue.pop(0)
        for cpid, comm, args in children_by_ppid.get(cur, []):
            if cpid in seen:
                continue
            seen.add(cpid)
            queue.append(cpid)
            base = os.path.basename(comm).lower()
            if base in {"node", "node.exe"} or "sidecaretry" in args.lower() or "sidecarentry" in args.lower():
                nodes.append(f"{cpid}:{args[:120]}")
    return nodes


def measure_hello_ms(binary: Path, runs: int) -> tuple[float, float]:
    samples: list[float] = []
    for _ in range(runs):
        t0 = time.perf_counter()
        proc = sp.run([str(binary), "--hello"], capture_output=True, check=True)
        samples.append((time.perf_counter() - t0) * 1000.0)
        assert b"remoteProtocolVersion" in proc.stdout, f"{binary.name} --hello invalid"
    return statistics.median(samples), percentile(samples, 95)


def measure_http_path(
    host: str,
    port: int,
    path: str,
    headers: dict[str, str],
    iters: int,
) -> dict[str, float]:
    samples: list[float] = []
    t_wall = time.perf_counter()
    for _ in range(iters):
        t0 = time.perf_counter()
        status, _, _ = http_req(host, port, "GET", path, headers=headers)
        samples.append((time.perf_counter() - t0) * 1000.0)
        assert status == 200, f"GET {path} returned {status}"
    elapsed_s = max(time.perf_counter() - t_wall, 1e-9)
    return {
        "medianMs": round(statistics.median(samples), 3),
        "p95Ms": round(percentile(samples, 95), 3),
        "reqPerSec": round(iters / elapsed_s, 1),
    }


def seed_sqlite_dataset(db_path: Path, *, num_threads: int = 25, items_per_thread: int = 4) -> None:
    """Seed projects, threads, and runtime items directly into an initialized state.sqlite."""
    conn = sqlite3.connect(str(db_path))
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        now_ms = int(time.time() * 1000)
        now_iso = "2026-12-30T12:00:00.000Z"
        if "projects" in tables:
            cols = [r[1] for r in conn.execute("PRAGMA table_info(projects)").fetchall()]
            if {"id", "name", "path"}.issubset(cols):
                proj_row = {
                    "id": "bench-proj-1",
                    "name": "Benchmark Project",
                    "path": str(db_path.parent / "repo"),
                    "created_at": now_iso,
                    "updated_at": now_iso,
                }
                present = [k for k in proj_row if k in cols]
                placeholders = ",".join("?" for _ in present)
                conn.execute(
                    f"INSERT OR IGNORE INTO projects ({','.join(present)}) VALUES ({placeholders})",
                    [proj_row[k] for k in present],
                )
        if "threads" in tables:
            cols = [r[1] for r in conn.execute("PRAGMA table_info(threads)").fetchall()]
            for i in range(num_threads):
                tid = f"bench-thread-{i:03d}"
                row_data = {
                    "id": tid,
                    "project_id": "bench-proj-1",
                    "title": f"Benchmark conversation {i} needle_token_{i % 5}",
                    "status": "inactive",
                    "created_at": now_iso,
                    "updated_at": now_iso,
                    "last_active_at": now_iso,
                    "sort_order": i,
                    "archived": 0,
                }
                present = [k for k in row_data if k in cols]
                placeholders = ",".join("?" for _ in present)
                conn.execute(
                    f"INSERT OR IGNORE INTO threads ({','.join(present)}) VALUES ({placeholders})",
                    [row_data[k] for k in present],
                )
        if "thread_runtime_items" in tables:
            cols = [r[1] for r in conn.execute("PRAGMA table_info(thread_runtime_items)").fetchall()]
            for i in range(num_threads):
                tid = f"bench-thread-{i:03d}"
                for j in range(items_per_thread):
                    item_id = f"item-{i:03d}-{j:02d}"
                    text = f"Benchmark FTS5 payload needle_token_{i % 5} row {j} for thread {tid}"
                    payload_json = json.dumps({"id": item_id, "kind": "message", "role": "assistant", "text": text})
                    row_data = {
                        "thread_id": tid,
                        "item_id": item_id,
                        "position": j,
                        "kind": "message",
                        "role": "assistant",
                        "status": "completed",
                        "text": text,
                        "searchable_text": text,
                        "payload_json": payload_json,
                        "created_at": now_iso,
                        "updated_at": now_iso,
                        "created_at_ms": now_ms + j,
                        "updated_at_ms": now_ms + j,
                    }
                    present = [k for k in row_data if k in cols]
                    placeholders = ",".join("?" for _ in present)
                    conn.execute(
                        f"INSERT OR IGNORE INTO thread_runtime_items ({','.join(present)}) VALUES ({placeholders})",
                        [row_data[k] for k in present],
                    )
        conn.commit()
    finally:
        conn.close()


def measure_ws_sustained(
    host: str,
    port: int,
    auth_hdr: dict[str, str],
    *,
    connect_runs: int,
    ping_iters: int,
) -> dict:
    connect_samples: list[float] = []
    for _ in range(connect_runs):
        st, _, tk_raw = http_req(host, port, "POST", "/api/auth/websocket-ticket", headers=auth_hdr)
        assert st == 200, f"ws ticket failed: {st} {tk_raw}"
        ticket = json.loads(tk_raw)["ticket"]
        tw0 = time.perf_counter()
        ws = WsClient(host, port, f"/ws?ticket={ticket}")
        try:
            op, payload = ws.recv_frame(timeout=5.0)
            connect_samples.append((time.perf_counter() - tw0) * 1000.0)
            assert op == 1 and json.loads(payload)["type"] == "ready"
        finally:
            ws.close()

    # Sustained WS throughput via JSON ping/pong frames on one live /ws connection.
    st, _, tk_raw = http_req(host, port, "POST", "/api/auth/websocket-ticket", headers=auth_hdr)
    assert st == 200
    ticket = json.loads(tk_raw)["ticket"]
    ws = WsClient(host, port, f"/ws?ticket={ticket}")
    rtt_samples: list[float] = []
    completed = 0
    try:
        op, ready_raw = ws.recv_frame(timeout=5.0)
        assert op == 1 and json.loads(ready_raw)["type"] == "ready"
        t_wall = time.perf_counter()
        for seq in range(ping_iters):
            pid = f"bench-p-{seq}"
            t0 = time.perf_counter()
            ws.send_text({"type": "ping", "id": pid, "sentAt": seq})
            while True:
                fop, fpayload = ws.recv_frame(timeout=5.0)
                if fop == 1:
                    msg = json.loads(fpayload)
                    if msg.get("type") == "pong" and msg.get("id") == pid:
                        rtt_samples.append((time.perf_counter() - t0) * 1000.0)
                        completed += 1
                        break
        elapsed_s = max(time.perf_counter() - t_wall, 1e-9)
    finally:
        ws.close()

    return {
        "connectMedianMs": round(statistics.median(connect_samples), 3),
        "connectP95Ms": round(percentile(connect_samples, 95), 3),
        "pingMessages": completed,
        "rttMedianMs": round(statistics.median(rtt_samples), 3),
        "rttP95Ms": round(percentile(rtt_samples, 95), 3),
        "msgPerSec": round(completed / elapsed_s, 1),
    }


def measure_bridge_streaming(binary: Path, payload_bytes: int = STREAM_PAYLOAD_BYTES) -> dict:
    """Measure live multi-MiB NDJSON streaming through `poracode-hostd --remote-http-bridge-v1`."""
    body_bytes = b"A" * payload_bytes

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body_bytes)))
            self.end_headers()
            self.wfile.write(body_bytes)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    srv_port = server.server_address[1]
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    env = {
        k: v
        for k, v in os.environ.items()
        if k in {"PATH", "LANG", "LC_ALL", "SYSTEMROOT", "WINDIR"}
    }
    env["PORACODE_TELEMETRY_ENABLED"] = "0"
    env["DO_NOT_TRACK"] = "1"
    proc = sp.Popen(
        [str(binary), "--remote-http-bridge-v1"],
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        stderr=sp.PIPE,
        text=True,
        env=env,
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        ready_line = read_line_with_timeout(proc.stdout, 10.0)
        ready_msg = json.loads(ready_line)
        assert ready_msg.get("kind") == "ready", f"unexpected bridge ready: {ready_msg}"

        req_id = "11111111-1111-4111-8111-111111111111"
        open_frame = json.dumps({
            "v": 3,
            "kind": "open",
            "requestId": req_id,
            "generation": 1,
            "senderId": 1,
            "url": f"http://127.0.0.1:{srv_port}/blob",
            "method": "GET",
            "headers": {},
            "hasBody": False,
            "bodyBytes": 0,
        })
        credit_window = 262144
        credit_frame = json.dumps({
            "v": 3,
            "kind": "credit",
            "requestId": req_id,
            "bytes": credit_window,
        })
        t0 = time.perf_counter()
        proc.stdin.write(open_frame + "\n" + credit_frame + "\n")
        proc.stdin.flush()
        chunks = 0
        total_b64_bytes = 0
        received_bytes = 0
        done_ok = False
        while True:
            line = read_line_with_timeout(proc.stdout, 30.0)
            if not line:
                break
            msg = json.loads(line)
            kind = msg.get("kind")
            if kind == "chunk":
                chunks += 1
                b64 = msg.get("dataBase64", "")
                total_b64_bytes += len(b64)
                raw_chunk_len = (len(b64) * 3) // 4
                if raw_chunk_len > 0:
                    proc.stdin.write(
                        json.dumps({
                            "v": 3,
                            "kind": "credit",
                            "requestId": req_id,
                            "bytes": raw_chunk_len,
                        }) + "\n"
                    )
                    proc.stdin.flush()
            elif kind == "settled":
                assert msg.get("outcome") == "completed", f"bridge settled non-completed: {msg}"
                received_bytes = int(msg.get("receivedBytes", 0))
                done_ok = True
                break
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert done_ok and received_bytes == payload_bytes, (
            f"bridge did not complete {payload_bytes}B (got {received_bytes}B, done={done_ok})"
        )
        proc.stdin.close()
        proc.wait(timeout=10)
        mib_per_sec = (payload_bytes / (1024 * 1024)) / max(elapsed_ms / 1000.0, 1e-9)
        return {
            "payloadMib": round(payload_bytes / (1024 * 1024), 2),
            "elapsedMs": round(elapsed_ms, 2),
            "throughputMibPerSec": round(mib_per_sec, 1),
            "chunks": chunks,
            "b64Bytes": total_b64_bytes,
        }
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.shutdown()
        server.server_close()


def measure_cu_31mib_stdout_line() -> dict:
    """Measure PR #1930 O(n) 64 KiB incremental newline scan on a real 31 MiB NDJSON line over a pipe."""
    chunk_size = 64 * 1024
    line_len = CU_LINE_BYTES - 1
    r_fd, w_fd = os.pipe()
    payload = b"x" * line_len + b"\n"

    def _writer() -> None:
        try:
            view = memoryview(payload)
            off = 0
            while off < len(view):
                n = os.write(w_fd, view[off : off + chunk_size])
                off += n
        finally:
            os.close(w_fd)

    wt = threading.Thread(target=_writer, daemon=True)
    t0 = time.perf_counter()
    wt.start()
    buf = bytearray()
    found_len = 0
    try:
        while True:
            chunk = os.read(r_fd, chunk_size)
            if not chunk:
                break
            nl = chunk.find(b"\n")
            if nl >= 0:
                buf.extend(chunk[:nl])
                found_len = len(buf)
                break
            buf.extend(chunk)
    finally:
        os.close(r_fd)
    wt.join(timeout=10)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert found_len == line_len, f"expected {line_len}, got {found_len}"
    return {
        "lineMib": round(CU_LINE_BYTES / (1024 * 1024), 1),
        "elapsedMs": round(elapsed_ms, 2),
        "throughputMibPerSec": round((CU_LINE_BYTES / (1024 * 1024)) / max(elapsed_ms / 1000.0, 1e-9), 1),
    }


def measure_binary(
    binary: Path,
    label: str,
    *,
    hello_runs: int,
    startup_runs: int,
    http_iters: int,
    ws_events: int,
) -> dict:
    binary = binary.resolve()
    size_bytes = binary.stat().st_size
    digest = sha256_file(binary)
    linkage = check_linkage(binary)
    assert linkage["ok"], f"{label} linkage check failed: {linkage}"
    hello_med, hello_p95 = measure_hello_ms(binary, hello_runs)

    startup_samples: list[float] = []
    shutdown_samples: list[float] = []
    rss_samples: list[int] = []
    idle_node_children: list[str] = []
    env_stats: dict[str, float] = {}
    projects_stats: dict[str, float] = {}
    settings_stats: dict[str, float] = {}
    describe_stats: dict[str, float] = {}
    sqlite_search: dict = {}
    ws_stats: dict = {}

    for idx in range(startup_runs):
        with tempfile.TemporaryDirectory(prefix=f"poracode-bench-{label}-{idx}-") as tmp:
            root = Path(tmp) / "profile.host-v1"
            root.mkdir(parents=True, exist_ok=True)
            is_last = idx == startup_runs - 1
            extra: list[str] = []
            t0 = time.perf_counter()
            proc, ready = start_hostd(binary, root, extra=extra)
            startup_samples.append((time.perf_counter() - t0) * 1000.0)
            try:
                if idx == 0:
                    time.sleep(0.1)
                rss = measure_rss_kib(proc.pid)
                if rss is not None:
                    rss_samples.append(rss)
                # Zero Node process at idle assertion (checked before HTTP/WS traffic).
                nodes = count_descendant_node_processes(proc.pid)
                idle_node_children.extend(nodes)
                assert not nodes, f"{label} spawned Node at idle: {nodes}"

                if is_last:
                    host, port = ready["host"], ready["port"]
                    _, auth_hdr = pair(host, port, ready["pairingToken"])
                    v17_hdr = {**auth_hdr, "x-poracode-protocol-version": "17"}
                    http_req(host, port, "GET", "/.well-known/poracode/environment")
                    env_stats = measure_http_path(
                        host, port, "/.well-known/poracode/environment", {}, http_iters
                    )
                    projects_stats = measure_http_path(
                        host, port, "/api/projects?reads=bounded-v1", v17_hdr, http_iters
                    )
                    settings_stats = measure_http_path(
                        host, port, "/api/settings", v17_hdr, http_iters
                    )
                    describe_stats = measure_http_path(
                        host, port, "/api/host/describe", v17_hdr, http_iters
                    )
                    ws_stats = measure_ws_sustained(
                        host,
                        port,
                        auth_hdr,
                        connect_runs=max(2, min(startup_runs, 5)),
                        ping_iters=ws_events,
                    )
            finally:
                ts0 = time.perf_counter()
                stop_hostd(proc)
                shutdown_samples.append((time.perf_counter() - ts0) * 1000.0)

            # Seed SQLite DB on last run and re-open to measure seeded SQLite/FTS5 read latency.
            if is_last:
                db_path = root / "state.sqlite"
                if db_path.is_file():
                    seed_sqlite_dataset(db_path)
                    s_proc, s_ready = start_hostd(binary, root)
                    try:
                        shost, sport = s_ready["host"], s_ready["port"]
                        _, sauth = pair(shost, sport, s_ready["pairingToken"])
                        sv17 = {**sauth, "x-poracode-protocol-version": "17"}
                        search_path = "/api/search/conversations?version=1&query=needle_token_1&limit=20"
                        probe_st, _, _ = http_req(
                            shost, sport, "GET", search_path, headers=sv17
                        )
                        search_iters = max(5, min(http_iters, 50))
                        if probe_st == 200:
                            search_m = measure_http_path(
                                shost, sport, search_path, sv17, search_iters
                            )
                            sqlite_search = {"route": "/api/search/conversations", "supported": True, **search_m}
                        else:
                            threads_m = measure_http_path(
                                shost, sport, "/api/threads?reads=bounded-v1", sv17, search_iters
                            )
                            sqlite_search = {
                                "route": "/api/threads?reads=bounded-v1",
                                "supported": False,
                                "searchStatus": probe_st,
                                **threads_m,
                            }
                    finally:
                        stop_hostd(s_proc)

    bridge_stream = measure_bridge_streaming(binary)

    return {
        "label": label,
        "binary": str(binary),
        "bytes": size_bytes,
        "mib": round(size_bytes / (1024 * 1024), 2),
        "sha256": digest,
        "linkage": linkage,
        "idleNodeChildren": len(idle_node_children),
        "helloMedianMs": round(hello_med, 3),
        "helloP95Ms": round(hello_p95, 3),
        "startupMedianMs": round(statistics.median(startup_samples), 3),
        "startupP95Ms": round(percentile(startup_samples, 95), 3),
        "shutdownMedianMs": round(statistics.median(shutdown_samples), 3),
        "idleRssMedianMib": round(statistics.median(rss_samples) / 1024.0, 2) if rss_samples else None,
        "httpEnv": env_stats,
        "httpProjects": projects_stats,
        "httpSettings": settings_stats,
        "httpDescribe": describe_stats,
        "sqliteSearch": sqlite_search,
        "ws": ws_stats,
        "bridgeStream8Mib": bridge_stream,
    }


def format_markdown(rust: dict, blood: dict, cu_pipe: dict) -> str:
    def row(metric: str, rv: object, bv: object) -> str:
        return f"| {metric} | {rv} | {bv} |"

    def fmt_http(d: dict) -> str:
        return f"{d['medianMs']} / {d['p95Ms']} ({d['reqPerSec']})"

    def fmt_search(d: dict) -> str:
        tag = d.get("route", "n/a")
        if not d:
            return "n/a"
        suffix = "" if d.get("supported", True) else f" (search={d.get('searchStatus')})"
        return f"{d['medianMs']} / {d['p95Ms']} ms [`{tag}`]{suffix}"

    lines = [
        "# `poracode-hostd` Rust vs Blood Benchmark Report",
        "",
        f"Host: `{platform.system().lower()}-{platform.machine().lower()}`",
        "",
        "| Metric | Rust (`ci-release`) | Blood (`0.0.28 --release`) |",
        "| --- | ---: | ---: |",
        row("Binary size (MiB)", f"{rust['mib']:.2f} ({rust['bytes']:,} B)", f"{blood['mib']:.2f} ({blood['bytes']:,} B)"),
        row("Dynamic linkage clean (`otool -L`/static)", f"{rust['linkage']['ok']} ({len(rust['linkage']['deps'])} OS libs)", f"{blood['linkage']['ok']} ({len(blood['linkage']['deps'])} OS libs)"),
        row("Idle Node child processes", rust["idleNodeChildren"], blood["idleNodeChildren"]),
        row("`--hello` median / p95 (ms)", f"{rust['helloMedianMs']} / {rust['helloP95Ms']}", f"{blood['helloMedianMs']} / {blood['helloP95Ms']}"),
        row("Cold startup median / p95 (ms)", f"{rust['startupMedianMs']} / {rust['startupP95Ms']}", f"{blood['startupMedianMs']} / {blood['startupP95Ms']}"),
        row("Idle RSS median (MiB)", rust["idleRssMedianMib"], blood["idleRssMedianMib"]),
        row("`GET /.well-known/.../environment` med / p95 ms (req/s)", fmt_http(rust["httpEnv"]), fmt_http(blood["httpEnv"])),
        row("`GET /api/projects?reads=bounded-v1` med / p95 ms (req/s)", fmt_http(rust["httpProjects"]), fmt_http(blood["httpProjects"])),
        row("`GET /api/settings` med / p95 ms (req/s)", fmt_http(rust["httpSettings"]), fmt_http(blood["httpSettings"])),
        row("`GET /api/host/describe` med / p95 ms (req/s)", fmt_http(rust["httpDescribe"]), fmt_http(blood["httpDescribe"])),
        row("Seeded SQLite/FTS5 read med / p95", fmt_search(rust["sqliteSearch"]), fmt_search(blood["sqliteSearch"])),
        row("WS connect + `ready` med / p95 (ms)", f"{rust['ws']['connectMedianMs']} / {rust['ws']['connectP95Ms']}", f"{blood['ws']['connectMedianMs']} / {blood['ws']['connectP95Ms']}"),
        row("WS sustained ping/pong med / p95 ms (msg/s)", f"{rust['ws']['rttMedianMs']} / {rust['ws']['rttP95Ms']} ({rust['ws']['msgPerSec']})", f"{blood['ws']['rttMedianMs']} / {blood['ws']['rttP95Ms']} ({blood['ws']['msgPerSec']})"),
        row("Stdio bridge 8 MiB stream ms (MiB/s)", f"{rust['bridgeStream8Mib']['elapsedMs']} ({rust['bridgeStream8Mib']['throughputMibPerSec']})", f"{blood['bridgeStream8Mib']['elapsedMs']} ({blood['bridgeStream8Mib']['throughputMibPerSec']})"),
        row("Graceful shutdown median (ms)", rust["shutdownMedianMs"], blood["shutdownMedianMs"]),
        "",
        f"PR `#1930` 31 MiB NDJSON pipe baseline (`O(n)` 64 KiB scan): **{cu_pipe['elapsedMs']} ms** ({cu_pipe['throughputMibPerSec']} MiB/s).",
    ]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    ap.add_argument("--iterations", type=int, default=None, help="Shorthand to scale startup/hello/http/ws iterations")
    ap.add_argument("--hello-runs", type=int, default=15)
    ap.add_argument("--startup-runs", type=int, default=5)
    ap.add_argument("--http-iters", type=int, default=200)
    ap.add_argument("--ws-events", type=int, default=50)
    ap.add_argument("--out", type=Path, default=None, help="Optional JSON output path")
    ap.add_argument("--markdown", type=Path, default=None, help="Optional Markdown report path (e.g. BENCHMARKS.md)")
    args = ap.parse_args()

    startup_runs = args.iterations if args.iterations is not None else args.startup_runs
    hello_runs = max(args.iterations * 2, 3) if args.iterations is not None else args.hello_runs
    http_iters = max(args.iterations * 10, 10) if args.iterations is not None else args.http_iters
    ws_events = max(args.iterations * 10, 10) if args.iterations is not None else args.ws_events

    rust = measure_binary(
        args.rust, "rust", hello_runs=hello_runs, startup_runs=startup_runs, http_iters=http_iters, ws_events=ws_events
    )
    blood = measure_binary(
        args.blood, "blood", hello_runs=hello_runs, startup_runs=startup_runs, http_iters=http_iters, ws_events=ws_events
    )
    cu_pipe = measure_cu_31mib_stdout_line()
    md = format_markdown(rust, blood, cu_pipe)
    result = {
        "platform": f"{platform.system().lower()}-{platform.machine().lower()}",
        "rust": rust,
        "blood": blood,
        "cu31MibPipe": cu_pipe,
    }
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    if args.markdown is not None:
        args.markdown.parent.mkdir(parents=True, exist_ok=True)
        args.markdown.write_text(md + "\n", encoding="utf-8")
    print(md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
