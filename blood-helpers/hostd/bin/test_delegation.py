"""Drive the scoped controls from a disposable structured worker and its child."""
import http.client
import json
import os
import shutil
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
            if "crossagents" in servers:
                # The grant can bootstrap, but a worker cannot run before a turn.
                tool(servers["crossagents"], "list_agents", {}, refused=True)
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
                    found = tool(controls, "poracode_read", {"operation": "find_files",
                        "params": {"query": "example", "limit": 1}})
                    assert found["count"] == 1 and found["entries"][0]["path"] == "example.txt", found
                    search = tool(controls, "search", {"scope": "files", "projectId": found["projectId"], "query": "example"})
                    assert [row["path"] for row in search["files"]["entries"]] == ["example.txt"], search
                    assert search["files"]["totalIndexed"] >= 1
                    tool(controls, "poracode_read", {"operation": "git_log", "params": {"head": "--output=other"}}, refused=True)
                    cross = servers["crossagents"]
                    tool(cross, "list_agents", {})
                    child = tool(cross, "spawn_agent", {"prompt": "work", "timeout_s": 3})
                    assert child["status"] == "completed" and child["output"] == "private delegate output", child
                    assert len(tool(cross, "list_runs", {})) == 1
                    tool(cross, "get_status", {"run_id": "unrelated"}, refused=True)
                    text = "delegation verified"
                else:
                    tool(servers["poracode"], "poracode_read", {"operation": "get_app_info"}, refused=True)
                    assert "computer_use" not in servers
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
        helper = binary.resolve().with_name("poracode-git-helper.exe" if os.name == "nt" else "poracode-git-helper")
        assert helper.is_file(), helper
        env["PORACODE_GIT_HELPER_BIN"] = str(helper)
        git = shutil.which("git")
        assert git is not None, "Git is required for project search."
        env["PATH"] = os.pathsep.join((str(home), str(helper.parent), str(Path(git).parent), os.defpath))
        for key in ("SystemRoot", "WINDIR", "COMSPEC"):
            if key in os.environ:
                env[key] = os.environ[key]
        env["GIT_CONFIG_NOSYSTEM"] = "1"
        (repo / "example.txt").write_text("one")
        (repo / ".gitignore").write_text("example-hidden.txt\n")
        (repo / "example-hidden.txt").write_text("ignored")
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
                    "agentKind": "test-provider", "presentationMode": "gui", "config": {"model": "default", "crossagentMcp": True},
                    "disabledBuiltInMcpTools": {"app-controls": ["get_app_info"]},
                    "disabledBuiltInMcpServerIds": ["computer-use"],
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
