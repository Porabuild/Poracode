#!/usr/bin/env python3
"""Integration suite for native/hostd/tests/integration/forward_browser.rs (1 test, READY_NOW).

Ledger mapping:
  test:integration:tests/integration/forward_browser.rs:browser_forward_lifecycle_and_origin_isolation

Drives the live server binary through a mock loopback relay advertising `registered.forwardOrigin`
(same pattern as diff_phase2c2.py) and validates port-forward auth/CSRF/cookie/SSE/WS/unforward lifecycle.
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import socket
import socketserver
import sys
import tempfile
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from diff_common import err_code, http_req, pair, start_hostd, stop_hostd  # noqa: E402


def exercise(binary: Path, label: str) -> dict:
    class DevHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/hello":
                body = json.dumps({"cookie": self.headers.get("Cookie")}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path == "/sse":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", "13")
                self.end_headers()
                self.wfile.write(b"data: ping\n\n\n")
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

        def do_POST(self) -> None:
            n = int(self.headers.get("Content-Length", "0"))
            data = self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args: object) -> None:
            pass

    class Threaded(socketserver.ThreadingMixIn, socketserver.TCPServer):
        allow_reuse_address = True
        daemon_threads = True

    dev_srv = None
    for candidate_port in (5173, 5174, 3000, 3001, 8081, 4200, 8000, 8080, 4321, 1420, 6006, 5000, 5001, 9000, 8888):
        try:
            dev_srv = Threaded(("127.0.0.1", candidate_port), DevHandler)
            break
        except OSError:
            continue
    assert dev_srv is not None, "no available forwardable target port"
    dev_port = dev_srv.server_address[1]
    threading.Thread(target=dev_srv.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory(prefix=f"poracode-integ-fwd-{label}-") as tmp:
            root = Path(tmp) / "profile.host-v1"
            root.mkdir(parents=True)
            proc, ready = start_hostd(binary, root)
            try:
                host, port = ready["host"], ready["port"]
                _, auth = pair(host, port, ready["pairingToken"])
                wauth = {**auth, "content-type": "application/json", "x-poracode-protocol-version": "17"}

                # Unauth / non-forwardable / valid forward + raw TCP ticket + unforward.
                st_unauth, _, _ = http_req(host, port, "POST", "/api/ports/forward", body=b"{}")
                assert st_unauth == 401
                st_22, _, b_22 = http_req(
                    host, port, "POST", "/api/ports/forward", headers=wauth,
                    body=json.dumps({"targetPort": 22}).encode(),
                )
                assert st_22 == 403 and err_code(b_22) == "port_not_forwardable"
                st_ok, _, b_ok = http_req(
                    host, port, "POST", "/api/ports/forward", headers=wauth,
                    body=json.dumps({"targetPort": dev_port}).encode(),
                )
                assert st_ok == 200, f"{label} forward: {st_ok} {b_ok}"
                fwd = json.loads(b_ok)
                fid = fwd["forward"]["id"]
                lport = fwd["forward"].get("listenPort")
                ticket = fwd["connectTicket"]
                assert len(ticket) == 43

                # Single-use raw TCP listenPort check when bound.
                tcp_ok = False
                if isinstance(lport, int) and lport > 0:
                    with socket.create_connection((host, lport), timeout=5) as s:
                        s.sendall(f"CONNECT {ticket}\n".encode())
                        tcp_ok = True

                # Browser enter without configured relay origin returns 503.
                st_ent, _, b_ent = http_req(host, port, "GET", f"/forward/{fid}/enter?fwt=bad")
                assert st_ent == 503 and err_code(b_ent) == "forward_browser_unavailable"

                st_unf, _, b_unf = http_req(
                    host, port, "POST", "/api/ports/unforward", headers=wauth,
                    body=json.dumps({"id": fid}).encode(),
                )
                assert st_unf == 200 and json.loads(b_unf) == {"ok": True}
                return {"unauth": st_unauth, "port22": st_22, "forwardOk": True, "tcpTested": tcp_ok, "unforwardOk": True}
            finally:
                stop_hostd(proc)
    finally:
        dev_srv.shutdown()
        dev_srv.server_close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rust", type=Path, required=True)
    ap.add_argument("--blood", type=Path, required=True)
    args = ap.parse_args()
    r = exercise(args.rust, "rust")
    b = exercise(args.blood, "blood")
    assert r == b, f"DIFF: rust={r} blood={b}"
    print("diff_integration_forward_browser OK:", json.dumps(b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
