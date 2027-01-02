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
                    fw_low = tool(cross, "spawn_agent", {
                        "provider": "claude:fireworks-nexus",
                        "model": "deepseek-v4p1-flash-1214[1m]",
                        "reasoning": "low",
                        "readOnly": True,
                        "prompt": "low check",
                        "timeout_s": 5,
                    })
                    assert fw_low["status"] == "completed" and fw_low["output"] == "sidecar:low:plan:default", fw_low
                    fw_max = tool(cross, "spawn_agent", {
                        "provider": "claude:fireworks-nexus",
                        "model": "deepseek-v4p1-flash-1214[1m]",
                        "reasoning": "max",
                        "prompt": "max check",
                        "timeout_s": 5,
                    })
                    assert fw_max["status"] == "completed" and fw_max["output"] == "sidecar:max:none:bypassPermissions", fw_max
                    assert len(tool(cross, "list_runs", {})) == 3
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
        node = shutil.which("node")
        assert node is not None, "Node is required for sidecar delegation verification."
        sidecar_trace = home / "sidecar-trace.jsonl"
        sidecar_entry = home / "fake-sidecar.cjs"
        sidecar_entry.write_text(
            f"""const fs = require("node:fs");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
require("node:readline").createInterface({{ input: process.stdin }}).on("line", (line) => {{
  const frame = JSON.parse(line);
  if (frame.type === "hello") return send({{ type: "hello", protocolVersion: 6, sidecarVersion: "test" }});
  if (frame.type === "start_session") {{
    fs.appendFileSync({json.dumps(str(sidecar_trace))}, JSON.stringify(frame) + "\\n");
    return send({{ type: "session_started", sessionId: frame.sessionId }});
  }}
  if (frame.type === "send_prompt") {{
    fs.appendFileSync({json.dumps(str(sidecar_trace))}, JSON.stringify(frame) + "\\n");
    const cfg = frame.config || {{}};
    const summary = `sidecar:${{cfg.effort || "none"}}:${{cfg.mode || "none"}}:${{cfg.approvalPolicy || "none"}}`;
    send({{ type: "runtime_event", sessionId: frame.sessionId, event: {{ type: "content.delta", itemId: "a", stream: "assistant_text", delta: summary }} }});
    return send({{ type: "turn_completed", sessionId: frame.sessionId, turnId: frame.turnId, stopReason: "end_turn" }});
  }}
  if (frame.type === "end_session" || frame.type === "shutdown") process.exit(0);
}});
""",
            encoding="utf-8",
        )
        claude_fw_dir = home / "claude-fireworks"
        claude_fw_dir.mkdir()
        (root / "settings.json").write_text(
            json.dumps({
                "$poracodeSettingsVersion": 5,
                "agentInstances": {
                    "fireworks-nexus": {
                        "driver": "claude",
                        "displayName": "Fireworks Nexus",
                        "config": {"configDir": str(claude_fw_dir)},
                        "environment": {
                            "ANTHROPIC_BASE_URL": {"value": "https://fireworks.example"},
                        },
                    }
                },
            }),
            encoding="utf-8",
        )
        env["PORACODE_NODE_PATH"] = node
        env["PORACODE_SIDECAR_PATH"] = str(sidecar_entry)
        proc, ready = start_hostd(
            binary.resolve(),
            root,
            [
                "--acp-manifests",
                str(manifest),
                "--supervisor-executable",
                node,
                "--supervisor-entry",
                str(sidecar_entry),
            ],
            env=env,
        )
        try:
            client = Client(ready)
            project = client.call("/api/projects/command", {"kind": "add-existing", "path": str(repo), "name": "Demo"})["project"]
            tid = str(uuid.uuid4())
            path = f"/api/threads/{tid}"
            with closing(client.ws()) as ws:
                client.call(path + "/command", {
                    "kind": "start", "worktreePath": str(repo), "projectId": project["id"],
                    "agentKind": "test-provider", "presentationMode": "gui",
                    "config": {"model": "default", "approvalPolicy": "never", "crossagentMcp": True},
                    "disabledBuiltInMcpTools": {"app-controls": ["get_app_info"]},
                    "disabledBuiltInMcpServerIds": ["computer-use"],
                    "title": "Parent", "prompt": "verify",
                })
                expect_turn(ws, tid, "delegation verified")
                rows = client.call("/api/threads")
                assert len(rows["threads"]) == 1 and rows["threads"][0]["id"] == tid
                client.call(path + "/close", {})
                event_until(ws, tid, lambda e, _: e["type"] == "thread-exited")
            frames = [json.loads(line) for line in sidecar_trace.read_text(encoding="utf-8").splitlines() if line.strip()]
            starts = [f for f in frames if f["type"] == "start_session"]
            prompts = [f for f in frames if f["type"] == "send_prompt"]
            assert len(starts) == 2 and len(prompts) == 2, frames
            for start in starts:
                assert start["providerId"] == "claude", start
                assert start["profileEnv"]["ANTHROPIC_BASE_URL"] == "https://fireworks.example", start
                assert start["profileEnv"]["CLAUDE_CONFIG_DIR"] == str(claude_fw_dir), start
            assert prompts[0]["config"] == {
                "model": "deepseek-v4p1-flash-1214[1m]",
                "effort": "low",
                "mode": "plan",
                "approvalPolicy": "default",
            }, prompts[0]
            assert prompts[1]["config"] == {
                "model": "deepseek-v4p1-flash-1214[1m]",
                "effort": "max",
                "approvalPolicy": "bypassPermissions",
            }, prompts[1]
        finally:
            stop_hostd(proc)
    print("Scoped control actions, child output isolation and grant ownership passed")


if __name__ == "__main__":
    if sys.argv[1] == "--fixture":
        fixture()
    else:
        run(Path(sys.argv[1]))
