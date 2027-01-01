"""Authenticated review_submit discovery and submission with a local fake forge."""
from __future__ import annotations

import argparse
import http.client
import json
import subprocess
import sys
import tempfile
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit


def call(endpoint, name, arguments, *, error=False):
    url = urlsplit(endpoint["url"])
    assert url.scheme == "http" and url.hostname == "127.0.0.1" and url.path == "/mcp"
    headers = {h["name"]: h["value"] for h in endpoint["headers"]}
    body = dict(jsonrpc="2.0", method="tools/call", id=1, params=dict(name=name, arguments=arguments))
    with closing(http.client.HTTPConnection(url.hostname, url.port, timeout=5)) as client:
        client.request("POST", url.path, json.dumps(body), {**headers, "Content-Type": "application/json"})
        result = json.loads(client.getresponse().read())["result"]
    assert bool(result.get("isError")) is error, result
    return result["content"][0]["text"]


def fixture_agent(project_file):
    for line in sys.stdin:
        item = json.loads(line)
        method = item.get("method")
        if method == "initialize":
            result = dict(protocolVersion=1, agentCapabilities={"mcpCapabilities": {"http": True}}, authMethods=[])
        elif method == "session/new":
            endpoint = next(s for s in item["params"]["mcpServers"] if s["name"] == "poracode")
            discovery = call(endpoint, "poracode_discover", {"operations": ["review_submit"]})
            schema = json.loads(discovery)["operations"][0]["inputSchema"]
            assert set(schema["required"]) == {"prNumber", "decision", "body"}
            assert schema["properties"]["decision"]["enum"] == ["approve", "request-changes", "comment"]
            scope = dict(projectId=project_file.read_text(), prNumber=7, forgeRepository="example/project",
                         forgeAccount=dict(forge="github", host="https://github.com", login="fixture"))

            def submit(*, error=False, **fields):
                return call(endpoint, "poracode_run", dict(operation="review_submit", params={**scope, **fields}), error=error)

            submit(decision="comment", body="review via MCP")
            submit(event="REQUEST_CHANGES", body="legacy review")
            submit(decision="approve", body="", forgeRepository="example/changed", error=True)
            submit(decision="not-a-decision", body="invalid", error=True)
            submit(event="APPROVE", decision="comment", body="conflict", error=True)
            result = dict(sessionId="review")
        elif method == "session/prompt":
            print(json.dumps(dict(jsonrpc="2.0", method="session/update", params={
                "sessionId": "review", "update": {"sessionUpdate": "agent_message_chunk",
                                                   "content": {"type": "text", "text": "reviewed"}},
            })), flush=True)
            result = dict(stopReason="end_turn")
        else:
            continue
        print(json.dumps(dict(jsonrpc="2.0", id=item["id"], result=result)), flush=True)


def run(binary):
    from diff_integration_phase6_live import expect_turn, host

    cli = f"#!{sys.executable}\n" + r"""
import json, sys
from pathlib import Path
args = sys.argv[1:]
if "user" in args:
    print("fixture")
elif args[:2] == ["pr", "review"]:
    with (Path(__file__).parent / "submissions").open("a") as out:
        print(json.dumps([args, sys.stdin.read()]), file=out)
    print("{}")
else:
    raise SystemExit(1)
"""
    with tempfile.TemporaryDirectory(prefix="poracode-review-") as tmp:
        manifest = Path(tmp) / "agents.json"
        project_file = Path(tmp) / "project"
        manifest.write_text(json.dumps([dict(
            id="test-provider", displayName="Fixture", supportsMcp=True, supportsSteering=False,
            supportsSessionResume=False, hookSupported=False, binary=str(Path(sys.executable).absolute()),
            acpArgs=["-I", "-B", str(Path(__file__).resolve()), "--fixture", str(project_file)],
        )]))
        with host(binary, agent=("gh", cli), extra_env={"GH_CONFIG_DIR": tmp},
                  flags=("--acp-manifests", str(manifest))) as (client, project, root):
            project_file.write_text(project["id"])
            repo = project["location"]["path"]
            subprocess.run(["git", "remote", "add", "origin", "https://github.com/example/project.git"],
                           cwd=repo, check=True, env={"PATH": "/usr/bin:/bin", "HOME": str(root.parent),
                                                     "GIT_CONFIG_NOSYSTEM": "1"})
            tid = str(uuid.uuid4())
            with closing(client.ws()) as ws:
                client.call(f"/api/threads/{tid}/command", dict(
                    kind="start", worktreePath=repo, projectId=project["id"], agentKind="test-provider",
                    presentationMode="gui", config={"model": "default"}, title="Review", prompt="verify"))
                expect_turn(ws, tid, "reviewed")
                client.call(f"/api/threads/{tid}/close", {})
            first, second = [json.loads(row) for row in (root.parent / "submissions").read_text().splitlines()]
            assert "--comment" in first[0] and first[1] == "review via MCP", first
            assert "--request-changes" in second[0] and second[1] == "legacy review", second
            assert all(args[2:5] == ["7", "--repo", "github.com/example/project"] for args, _ in (first, second))
    print("OK: review_submit discovery, decision, legacy event, invalid verdicts and scoped writes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path, nargs="?")
    parser.add_argument("--fixture", type=Path)
    opt = parser.parse_args()
    if opt.fixture:
        fixture_agent(opt.fixture)
    else:
        run(opt.binary)
