"""Drive the scoped controls from a disposable structured worker and its child."""
import http.client
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
import uuid
from contextlib import closing
from urllib.parse import urlsplit


def tool(endpoint, name, arguments, *, refused=False):
    target = urlsplit(endpoint["url"])
    assert target.hostname == "127.0.0.1" and target.path == "/mcp"
    headers = {h["name"]: h["value"] for h in endpoint["headers"]}
    body = json.dumps({"id": 1, "jsonrpc": "2.0", "method": "tools/call",
                       "params": {"name": name, "arguments": arguments}})
    with closing(http.client.HTTPConnection(target.hostname, target.port, timeout=5)) as conn:
        conn.request("POST", target.path, body, {**headers, "Content-Type": "application/json"})
        response = conn.getresponse()
        assert response.status == 200, (name, response.status)
        result = json.loads(response.read())["result"]
    assert bool(result.get("isError")) == refused, (name, result)
    if not refused:
        return json.loads(result["content"][0]["text"])


def fixture():
    def reply(**fields):
        print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)

    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method == "initialize":
            result = {"protocolVersion": 1, "agentCapabilities": {"mcpCapabilities": {"http": True}}, "authMethods": []}
        elif method == "session/new":
            servers = {row["name"]: row for row in request["params"]["mcpServers"]}
            result = {"sessionId": "fixture-" + os.environ["PORACODE_THREAD_ID"]}
        elif method == "session/prompt":
            try:
                if "crossagents" in servers:
                    controls = servers["poracode"]
                    tool(controls, "poracode_run", {"operation": "update_settings", "params": {
                        "patch": {"privacy": {"productAnalytics": True}}}}, refused=True)
                    assert tool(controls, "poracode_read", {"operation": "list_schedules"}) == []
                    assert tool(controls, "list_terminals", {})["count"] == 0
                    history = tool(controls, "poracode_read", {"operation": "git_log", "params": {"maxCount": 1}})
                    assert history["commits"][0]["subject"] == "fixture", history
                    changed = tool(controls, "poracode_read", {"operation": "git_range_diff",
                        "params": {"commit": "HEAD", "format": "names"}})
                    assert "example.txt" in changed["diff"], changed
                    tool(controls, "poracode_read", {"operation": "git_log", "params": {"head": "--output=other"}}, refused=True)
                    cross = servers["crossagents"]
                    tool(cross, "list_agents", {})
                    child = tool(cross, "spawn_agent", {"prompt": "work", "timeout_s": 3})
                    assert child["status"] == "completed" and child["output"] == "private delegate output", child
                    assert len(tool(cross, "list_runs", {})) == 1
                    tool(cross, "get_status", {"run_id": "unrelated"}, refused=True)
                    text = "delegation verified"
                else:
                    text = "private delegate output"
            except Exception as error:
                text = f"fixture failed: {error!s}"
            reply(method="session/update", params={"sessionId": request["params"]["sessionId"], "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text},
            }})
            result = {"stopReason": "end_turn"}
        else:
            continue
        reply(id=request["id"], result=result)


def run(binary: Path) -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
    from diff_common import start_hostd, stop_hostd
    from diff_integration_phase6_live import Client, event_until, expect_turn

    with tempfile.TemporaryDirectory(prefix="poracode-delegation-") as tmp:
        home = Path(tmp).resolve()
        repo = home / "repo"
        root = home / "profile"
        repo.mkdir()
        root.mkdir()
        manifest = home / "agents.json"
        manifest.write_text(json.dumps([{
            "id": "test-provider", "displayName": "Fixture", "supportsMcp": True,
            "supportsSteering": False, "supportsSessionResume": False, "hookSupported": False,
            "binary": str(Path(sys.executable).absolute()),
            "acpArgs": ["-I", "-B", str(Path(__file__).resolve()), "--fixture"],
        }]), encoding="utf-8")
        env = {k: str(home) for k in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "PATH")}
        env["PATH"] = str(home) + os.pathsep + os.defpath
        env["GIT_CONFIG_NOSYSTEM"] = "1"
        (repo / "example.txt").write_text("one")
        for args in (["init", "-q", "-b", "main"], ["add", "example.txt"],
                     ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]):
            subprocess.run(["git", *args], env=env, cwd=repo, check=True)
        proc, ready = start_hostd(binary.resolve(), root, ["--acp-manifests", str(manifest)], env=env)
        try:
            client = Client(ready)
            project = client.call("/api/projects/command", {"kind": "add-existing", "path": str(repo), "name": "Demo"})["project"]
            tid = str(uuid.uuid4())
            path = f"/api/threads/{tid}"
            with closing(client.ws()) as ws:
                client.call(path + "/command", {
                    "kind": "start", "worktreePath": str(repo), "projectId": project["id"],
                    "agentKind": "test-provider", "presentationMode": "gui", "config": {"model": "default"},
                    "title": "Parent", "prompt": "verify",
                })
                expect_turn(ws, tid, "delegation verified")
                rows = client.call("/api/threads")
                assert len(rows["threads"]) == 1 and rows["threads"][0]["id"] == tid
                client.call(path + "/close", {})
                event_until(ws, tid, lambda e, _: e["type"] == "thread-exited")
        finally:
            stop_hostd(proc)
    print("Scoped control actions, child output isolation and grant ownership passed")


if __name__ == "__main__":
    if sys.argv[1] == "--fixture":
        fixture()
    else:
        run(Path(sys.argv[1]))
