"""Run an explicit manifest and a saved ACP instance against isolated hostd."""
from __future__ import annotations

import argparse
import http.client
import json
import os
import sys
import tempfile
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit


def agent(mode: str) -> None:
    def send(**fields):
        print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)

    assert os.environ["PORACODE_THREAD_ID"]
    assert os.environ.get("TEST_PROFILE") == ("selected" if mode == "profile" else None)
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg["method"]
        if method == "initialize":
            result = {"protocolVersion": 1, "agentCapabilities": {"mcpCapabilities": {"http": True}}, "authMethods": []}
        elif method == "session/new":
            servers = {row["name"]: row for row in msg["params"]["mcpServers"]}
            assert {"poracode", "crossagents"} <= servers.keys()
            names = {}
            for name in ("poracode", "crossagents"):
                endpoint = servers[name]
                url = urlsplit(endpoint["url"])
                assert url.scheme == "http" and url.hostname == "127.0.0.1" and url.path == "/mcp"
                headers = {h["name"]: h["value"] for h in endpoint["headers"]}
                assert headers["Authorization"].startswith("Bearer ")
                payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
                with closing(http.client.HTTPConnection(url.hostname, url.port, timeout=4)) as conn:
                    conn.request("POST", url.path, payload, {**headers, "Content-Type": "application/json"})
                    response = conn.getresponse()
                    assert response.status == 200
                    names[name] = {tool["name"] for tool in json.loads(response.read())["result"]["tools"]}
            assert "poracode_discover" in names["poracode"]
            assert "poracode_discover" not in names["crossagents"] and "list_agents" in names["crossagents"]
            result = {"sessionId": "fixture-" + mode}
        elif method == "session/prompt":
            send(method="session/update", params={"sessionId": "fixture-" + mode, "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": mode},
            }})
            result = {"stopReason": "end_turn"}
        else:
            continue
        send(id=msg["id"], result=result)


def run(binary: Path) -> None:
    from diff_common import start_hostd, stop_hostd
    from diff_integration_phase6_live import Client, event_until, expect_turn

    with tempfile.TemporaryDirectory(prefix="poracode-launch-") as tmp:
        home = Path(tmp).resolve()
        repo = home / "workspace with spaces"
        root = home / "profile"
        repo.mkdir()
        root.mkdir()
        manifest_path = home / "agents.json"
        executable = str(Path(sys.executable).absolute())
        args = ["-I", "-B", str(Path(__file__).resolve()), "--fixture"]
        manifest = {"displayName": "Fixture", "supportsMcp": True, "supportsSteering": False,
                    "supportsSessionResume": False, "hookSupported": False}
        manifest_path.write_text(json.dumps([
            {**manifest, "id": "test-provider", "binary": executable, "acpArgs": [*args, "manifest"]},
            {**manifest, "id": "acp-generic", "binary": "", "acpArgs": []},
        ]), encoding="utf-8")
        (root / "settings.json").write_text(json.dumps({"$poracodeSettingsVersion": 5, "agentInstances": {
            "fixture": {"driver": "acp-generic", "enabled": True,
                        "environment": {"TEST_PROFILE": {"value": "selected"}},
                        "config": {"binary": executable, "args": [*args, "profile"]}},
        }}), encoding="utf-8")
        env = {k: str(home) for k in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR")}
        env["PATH"] = str(home)
        proc, ready = start_hostd(binary.resolve(), root, ["--acp-manifests", str(manifest_path)], env=env)
        try:
            client = Client(ready)
            project = client.call("/api/projects/command", {"kind": "add-existing", "path": str(repo), "name": "Demo"})["project"]
            for kind, expected in (("test-provider", "manifest"), ("acp-generic:fixture", "profile")):
                tid = str(uuid.uuid4())
                path = f"/api/threads/{tid}"
                with closing(client.ws()) as ws:
                    client.call(path + "/command", {
                        "kind": "start", "worktreePath": str(repo), "projectId": project["id"],
                        "agentKind": kind, "presentationMode": "gui", "config": {"model": "default", "crossagentMcp": True},
                        "title": "Launch", "prompt": "verify",
                    })
                    expect_turn(ws, tid, expected)
                    client.call(path + "/close", {})
                    event_until(ws, tid, lambda e, _: e["type"] == "thread-exited")
            assert "Bearer " not in json.dumps(client.call("/api/threads"))
        finally:
            stop_hostd(proc)
    print("Explicit ACP manifest, saved profile, and separate authenticated MCP catalogs passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fixture", choices=("manifest", "profile"))
    mode.add_argument("--blood", type=Path)
    opts = parser.parse_args()
    if opts.fixture:
        agent(opts.fixture)
    else:
        run(opts.blood)
