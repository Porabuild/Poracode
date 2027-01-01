"""Optional live Muse probe. All completions and extra catalog entries are local fixtures."""
import base64
import http.server
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_json(self, data):
        self.send_response(200 if data is not None else 202)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if data is not None:
            self.wfile.write(json.dumps(data).encode())

    def do_GET(self):
        self.send_json({"data": []})

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.path == "/mcp":
            # Make the catalog large enough to trigger deferred tools.
            if "id" not in data:
                return self.send_json(None)
            if data["method"] == "initialize":
                result = dict(protocolVersion="2025-03-26", capabilities={"tools": {}},
                              serverInfo=dict(name="extras", version="1"))
            else:
                result = dict(tools=[dict(name=f"extra_{i}", description="Unused fixture",
                                          inputSchema={"type": "object"}) for i in range(110)])
            return self.send_json(dict(jsonrpc="2.0", id=data["id"], result=result))

        # Muse submits ancillary requests as well as the actual turn.
        main = any(group.get("name") == "muse" and len(group.get("tools", [])) > 5
                   for group in data.get("tools", []))
        index = len(self.server.outputs) if main else len(self.server.calls)
        if main:
            self.server.outputs.append(data["input"][-1].get("output", ""))
            if index == 1:
                self.server.loaded = [tool["name"] for group in data["tools"]
                                      if group["name"] == "mcp__poracode" for tool in group["tools"]]
        if index < len(self.server.calls):
            name, args = self.server.calls[index]
            item = dict(type="function_call", name=name, call_id=f"call_{index}", id=f"fc_{index}",
                        arguments=json.dumps(args), status="completed")
        else:
            item = dict(type="message", id="msg1", role="assistant", status="completed",
                        content=[dict(type="output_text", text="done", annotations=[])])
        response = dict(id=f"resp_{index}", object="response", model=data["model"], created_at=1,
                        status="completed", output=[item],
                        usage=dict(input_tokens=20, output_tokens=20, total_tokens=40))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for seq, (kind, body) in enumerate([
            ("response.output_item.done", dict(output_index=0, item=item)),
            ("response.completed", dict(response=response)),
        ], 1):
            event = json.dumps(dict(type=kind, sequence_number=seq, **body))
            self.wfile.write(f"event: {kind}\ndata: {event}\n\n".encode())


def probe(executable, relay, config, worker, seconds):
    """Use the installed binary directly to avoid launcher updates and user settings."""
    with (
        tempfile.TemporaryDirectory(prefix="poracode-muse-") as home,
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server,
    ):
        server.outputs = []
        server.loaded = []
        server.calls = [
            ("tool_search", dict(prefix="poracode", limit=18)),
            ("mcp__poracode__list_threads", {}),
            ("tool_search", dict(query="wait_for_thread")),
            ("mcp__poracode__wait_for_thread", dict(threadIds=[worker], timeoutSeconds=seconds)),
            ("mcp__poracode__list_threads", {}),
        ]
        url = f"http://127.0.0.1:{server.server_port}"
        encoded = base64.urlsafe_b64encode(json.dumps(config).encode()).decode().rstrip("=")
        controls = dict(type="stdio", command=str(relay.resolve()), args=[],
                        env={"PORACODE_MCP_FILTER_CONFIG_V3": encoded})
        servers = dict(extras=dict(type="http", url=url + "/mcp"), poracode=controls)
        Path(home, ".mcp.json").write_text(json.dumps({"mcpServers": servers}))
        listener = threading.Thread(target=server.serve_forever)
        listener.start()
        start = time.monotonic()
        try:
            subprocess.run([executable.resolve(), "exec", "--approval-mode", "never", "--trust-workspace",
                            "--provider", "meta", "--model", "muse-ember-1.1",
                            "--base-url", url + "/v1", "Run the fixture."],
                           env=dict(HOME=home, PATH=os.defpath, MUSE_NO_AUTO_UPDATE="1",
                                    MUSE_API_KEY="fixture", META_API_KEY="fixture"),
                           cwd=home, timeout=330, check=True)
        finally:
            server.shutdown()
            listener.join()
        assert len(server.loaded) == 18 and "list_threads" in server.loaded
        assert json.loads(server.outputs[2])["count"] >= 3
        wait = json.loads(server.outputs[4])
        assert wait["timedOut"] and wait["statuses"][worker]["status"] == "working"
        assert json.loads(server.outputs[5])["count"] >= 3
        print(f"Muse loaded 18 tools, waited and listed threads again in {time.monotonic() - start:.1f}s")
