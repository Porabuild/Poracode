"""Start the isolated transport endpoints with an actual short-lived child."""

import hashlib
import http.server
import json
import struct
import subprocess as sp
import sys
import tempfile
import threading
from pathlib import Path


def packet(frame):
    body = json.dumps(frame).encode()
    return struct.pack(">IB", len(body), 1) + body


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-modes-") as home:
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": home,
            "TMPDIR": home,
            "PORACODE_BASE_DIR": home,
            "DO_NOT_TRACK": "1",
        }
        for mode in ("one-shot", "acp", "codex", "pi", "muse", "acp-terminal"):
            flag = "--" + mode + ("" if mode == "acp-terminal" else "-transport")
            hello = packet({"kind": "hello", "role": "host", "protocolVersion": 1})
            start = packet(
                {
                    "kind": "start",
                    "provider": mode,
                    "command": sys.executable,
                    "args": ["-I", "-S", "-c", "raise SystemExit(7)"],
                    "env": {},
                    "cwd": home,
                }
            )
            with sp.Popen(
                [binary, flag], cwd=home, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE
            ) as child:
                try:
                    child.stdin.write(hello + start)
                    child.stdin.flush()
                    assert child.wait(timeout=10) == 0, (flag, child.stderr.read()[:200])
                    raw = child.stdout.read()
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=5)
            replies = []
            while raw:
                n, kind = struct.unpack(">IB", raw[:5])
                assert kind == 1 and n <= len(raw) - 5
                replies.append(json.loads(raw[5 : 5 + n]))
                raw = raw[5 + n :]
            assert replies[0] == {"kind": "hello", "role": "supervisor", "protocolVersion": 1}
            assert replies[1]["kind"] == "ready" and replies[-1]["kind"] == "exit", replies
            assert replies[-1]["code"] == 7
            print(binary.name, flag, "exit status OK", flush=True)

        def document(flag, body):
            p = sp.run(
                [binary, flag],
                cwd=home,
                env=env,
                input=json.dumps(body).encode(),
                capture_output=True,
                timeout=8,
                check=True,
            )
            return json.loads(p.stdout)

        for request, reason in (
            ({"source": "npm-latest", "target": "../secret"}, "request-failed"),
            ({"source": "agent-version", "url": "http://localhost/"}, "request-failed"),
            ({"source": "acp-registry", "headers": {}}, "invalid-request"),
        ):
            assert document("--provider-registry-stdio", request) == {"ok": False, "error": reason}
        folder = Path(home) / "package"
        folder.mkdir()
        (folder / "readme").write_bytes(b"fixture")
        (folder / ".poracode-install.json").write_text("{}")
        assert document("--plugin-digest-stdio", {"root": str(folder)}) == {
            "digest": hashlib.sha256(b'["readme",7,0]fixture').hexdigest()
        }

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_HEAD(self):
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args):
                pass

        with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
            port = server.server_port
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                reply = document("--dev-servers-stdio", {"candidatePorts": [port], "timeoutMs": 500})
                assert reply["ports"] == [{"port": port, "protocol": "http"}], reply
                assert document("--dev-servers-stdio", {"candidatePorts": [0], "timeoutMs": 500}) == {
                    "error": "invalid-request"
                }
            finally:
                server.shutdown()
                thread.join()
        trail = Path(home) / "audit"
        line = json.dumps({"v": 1, "kind": "pair", "at": "2027-01-01T00:00:00Z"}) + "\n"
        for chunk, valid in ((line, True), ("{}\n", False)):
            data = json.dumps({"chunk": chunk, "maxFiles": 2, "maxBytes": 1}).encode()
            result = sp.run(
                [binary, "--drain-audit-v1", trail],
                input=data,
                capture_output=True,
                timeout=5,
                env=env,
                check=False,
            )
            assert (result.returncode == 0) == valid, result.stderr
        assert (trail / "remote-audit.jsonl.1").read_text() == line
        assert (trail / "remote-audit.jsonl").read_bytes() == b""
        invalid = sp.run(
            [binary, "--forge-http-stdio"],
            cwd=home,
            env=env,
            input=b"{}",
            capture_output=True,
            timeout=5,
            check=True,
        )
        assert json.loads(invalid.stdout) == {"ok": False, "error": "invalid-request"}, invalid.stdout


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        exercise(Path(arg).resolve())
