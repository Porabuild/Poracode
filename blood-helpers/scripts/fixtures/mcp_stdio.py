"""Local deterministic MCP child. No external server or provider access."""
import json
import os
import sys
import time
from pathlib import Path


def receive():
    line = sys.stdin.buffer.readline()
    if not line:
        return None, False
    sized = line.lower().startswith(b"content-length:")
    if sized:
        size = int(line.partition(b":")[2])
        while sys.stdin.buffer.readline().strip():
            pass
        line = sys.stdin.buffer.read(size)
    return json.loads(line), sized


def send(data, sized):
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    if sized:
        prefix = f"Content-Length: {len(body)}\r\n\r\n".encode()
        sys.stdout.buffer.write(prefix[:4])
        sys.stdout.buffer.flush()
        body = prefix[4:] + body
    else:
        body += b"\n"
    sys.stdout.buffer.write(body)
    sys.stdout.buffer.flush()


def summary():
    keys = ("PORACODE_MCP_STDIO_CONFIG", "PORACODE_PI_MCP", "PORACODE_PI_MCP_FILE",
            "PORACODE_MCP_FILTER_CONFIG_V3", "PORACODE_MCP_HTTP_RELAY_CONFIG",
            "ELECTRON_RUN_AS_NODE", "CUSTOM_FIXTURE", "CUSTOM_AMBIENT", "CUSTOM_SHELL")
    return {"cwd": Path.cwd().name, "vars": {k: os.environ[k] for k in keys if k in os.environ},
            "args": sys.argv[2:]}


def tools(params):
    if params.get("cursor") == "more":
        return {"tools": [{"name": "private", "_meta": {"ui": {"visibility": ["app"]}}},
                          {"name": "disabled"}, {"name": "公開", "inputSchema": {"type": "object"}}]}
    return {"tools": [{"name": "echo", "inputSchema": {"type": "object", "properties": {
        "value": {"type": "string", "pattern": "["},
        "ok": {"type": "string", "pattern": "[a-z]+"}}}}], "nextCursor": "more"}


def main():
    mode = sys.argv[1]
    if mode == "signals":
        import signal
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(23))
        Path(sys.argv[2]).touch()
        time.sleep(20)
        return 2
    if mode == "grandchild":
        import subprocess
        with subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)"]) as child:
            Path(sys.argv[2]).write_text(str(child.pid))
            return child.wait()
    if mode == "env":
        send(summary(), False)
        return 17
    if mode == "hang":
        time.sleep(20)
        return 3
    if mode == "close":
        return 0
    while True:
        request, sized = receive()
        if request is None:
            return 0
        if mode == "malformed":
            print("{", flush=True)
            return 0
        if "id" not in request or "method" not in request:
            continue
        method = request["method"]
        reply = {"jsonrpc": "2.0", "id": request["id"]}
        if mode == "auth":
            reply["error"] = {"code": -32000, "message": "Unauthorised user: PRIVATE_TOKEN"}
        elif method == "initialize":
            version = mode if mode.startswith("20") else "2025-11-25"
            info = {"name": "   Local\tMCP\nfixture  ", "version": "0.2.0"}
            if mode == "sanitize":
                info["version"] = "界" * 203
            reply["result"] = {"protocolVersion": version, "serverInfo": info,
                               "capabilities": {} if mode == "empty" else {"tools": {}}}
        elif method == "tools/list":
            reply["result"] = tools(request.get("params", {}))
            if mode == "cycle":
                reply["result"]["nextCursor"] = "more"
            elif mode == "invalid":
                reply["result"] = {"tools": [{"name": "\t"}]}
        elif method == "tools/call":
            reply["result"] = {"content": [{"type": "text", "text": "echo"}], "environment": summary()}
        else:
            reply["result"] = {"untouched": request.get("params")}
        send(reply, sized)


if __name__ == "__main__":
    sys.exit(main())
