"""Loopback host -> MSP fixture -> real stdio relay -> scoped App Controls."""
import argparse
import base64
import contextlib
from concurrent.futures import ThreadPoolExecutor
import tempfile
import http.client
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time
import uuid
from urllib.parse import urlsplit

from diff_common import read_line_with_timeout
from diff_integration_phase6_live import host
from diff_integration_requests import runtime_until

# Capture only the session-local transport in the disposable fixture home.
# Leave turns open so waits see a genuinely running worker.
MSP = r'''
import json, os, sys
from pathlib import Path
if "--version" in sys.argv:
    print("1.5.5")
    sys.exit()
tid = os.environ["PORACODE_THREAD_ID"]
turn = 0
for line in sys.stdin:
    frame = json.loads(line)
    op = frame.get("method")
    result = {}
    if op == "initialize":
        assert "sessionMcp" in frame["params"]["capabilities"]["requestedCapabilities"]
        result = dict(serverInfo=dict(name="muse", version="1"), schema=dict(version=1),
                      grantedCapabilities=["sessionMcp"])
    elif op == "model/list":
        result = dict(models=[], providerId="")
    elif op == "permissionProfile/list":
        result = dict(profiles=[dict(profileId=":read-only", available=True)])
    elif op == "session/start":
        assert "--trust-workspace" in sys.argv
        bypass = frame["params"]["approvalMode"] == "allowAll"
        servers = frame["params"]["config"]["mcpServers"]
        path = Path.home() / tid
        path.with_suffix(".profile").write_text(frame["params"].get("permissionProfile", ""))
        path.with_suffix(".tmp").write_text(json.dumps(servers))
        path.with_suffix(".tmp").rename(path)
        result = dict(session=dict(sessionId=tid))
    elif op == "approval/decide":
        params = frame["params"]
        assert params["choiceId"] == ("allow" if bypass else "deny") and params["sessionId"] == tid
        assert params["requirementId"]["sourceIndex"] == 0
    elif op == "turn/start":
        turn += 1
        result = dict(turnId=f"turn-{turn}", disposition="started")
    elif op == "turn/steer":
        result = dict(turnId=f"turn-{turn}", commandId=frame["params"]["commandId"], status="accepted")
    if "id" in frame:
        print(json.dumps(dict(jsonrpc="2.0", id=frame["id"], result=result)), flush=True)
    if op == "turn/interrupt":
        print(json.dumps(dict(jsonrpc="2.0", method="turn/completed",
                              params=dict(sessionId=tid, turnId=f"turn-{turn}", terminal="cancelled"))), flush=True)
    if op == "turn/start":
        print(json.dumps(dict(jsonrpc="2.0", method="turn/started",
                              params=dict(sessionId=tid, turnId=f"turn-{turn}"))), flush=True)
        if "ask for approval" in line:
            print(json.dumps(dict(jsonrpc="2.0", method="approval/requested", params=dict(
                sessionId=tid, approvalId="private-approval", toolName="mcp__poracode__create_thread",
                currentRequirementId=dict(approvalId="private-approval", sourceIndex=0),
                availableChoices=[dict(choiceId="allow", label="Allow", decision="approved"),
                                  dict(choiceId="deny", label="Deny", decision="denied")]))), flush=True)
    if op == "approval/decide":
        print(json.dumps(dict(jsonrpc="2.0", method="approval/resolved", params=dict(
            sessionId=tid, approvalId="private-approval", decision="approved" if bypass else "denied"))), flush=True)
        print(json.dumps(dict(jsonrpc="2.0", method="turn/completed",
                              params=dict(sessionId=tid, turnId=f"turn-{turn}", terminal="completed"))), flush=True)
'''
PI = r'''
import base64, json, os, sys
from pathlib import Path
if "--version" in sys.argv:
    print("0.70.0")
    sys.exit()
path = Path(os.environ["PORACODE_PI_MCP_FILE"])
servers = json.loads(base64.urlsafe_b64decode(path.read_bytes() + b"==="))["servers"]
controls = next(server for server in servers if server["name"] == "poracode")
for line in sys.stdin:
    msg = json.loads(line)
    if msg["type"] == "prompt":
        path = Path.home() / "pi-controls"
        path.with_suffix(".tmp").write_text(json.dumps(controls))
        path.with_suffix(".tmp").rename(path)
    if "id" in msg:
        print(json.dumps(dict(type="response", id=msg["id"], command=msg["type"],
                              success=True, data=dict(sessionId="pi", commands=[]))), flush=True)
'''
V3 = "PORACODE_MCP_FILTER_CONFIG_V3"


def session_file(path):
    deadline = time.monotonic() + 8
    while not path.exists():
        assert time.monotonic() < deadline, "Missing session/start MCP config"
        time.sleep(.025)
    return json.loads(path.read_text())


def launch(home, tid):
    servers = session_file(home / tid)
    assert "crossagents" not in servers and "poracode" in servers
    spec = servers["poracode"]
    assert spec["transport"] == "stdio"
    encoded = spec["env"][V3]
    cfg = json.loads(base64.urlsafe_b64decode(encoded + "==="))
    assert cfg["schemaOnly"] and cfg["server"]["timeoutMs"] == 270000
    return cfg


def rpc(method, **kwargs):
    return dict(jsonrpc="2.0", method=method, **kwargs)


def post(cfg, message, status, session="test"):
    transport = cfg["server"]["transport"]
    url = urlsplit(transport["url"])
    assert url.hostname == "127.0.0.1"
    with contextlib.closing(http.client.HTTPConnection(url.hostname, url.port, timeout=4)) as conn:
        conn.request("POST", url.path, json.dumps(message), {
            **transport["headers"], "Content-Type": "application/json", "Mcp-Session-Id": session,
        })
        response = conn.getresponse()
        assert response.status == status
        return response.read()


class Relay:
    def __init__(self, process):
        self.process = process
        self.seq = 0

    def send(self, message):
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def request(self, method, params=None, wait=True):
        self.seq += 1
        self.send(rpc(method, id=self.seq, params=params or {}))
        if not wait:
            return self.seq
        line = read_line_with_timeout(self.process.stdout, 12)
        assert line, "Relay closed stdio"
        reply = json.loads(line)
        assert reply["id"] == self.seq, reply.get("id")
        return reply

    def call(self, name, **args):
        reply = self.request("tools/call", dict(name=name, arguments=args))
        result = reply["result"]
        text = result["content"][0]["text"]
        assert not result.get("isError"), (name, text[:300])
        return json.loads(text)


@contextlib.contextmanager
def connect(binary, cfg, timeout=None, *, plain=False):
    if timeout:
        cfg = json.loads(json.dumps(cfg))
        cfg["server"]["timeoutMs"] = timeout
    key = V3
    if plain:
        key = "PORACODE_MCP_HTTP_RELAY_CONFIG"
        server = cfg["server"]
        transport = server["transport"]
        cfg = dict(version=1, url=transport["url"], headers=transport["headers"],
                   timeoutMs=server["timeoutMs"], disabledTools=[])
    encoded = base64.urlsafe_b64encode(json.dumps(cfg).encode()).decode().rstrip("=")
    with subprocess.Popen([binary], stdin=-1, stdout=-1, text=True, env={key: encoded}) as process:
        try:
            relay = Relay(process)
            assert "result" in relay.request("initialize")
            relay.send(rpc("notifications/initialized"))
            yield relay
        finally:
            process.stdin.close()
            try:
                assert process.wait(timeout=5) == 0
            except subprocess.TimeoutExpired:
                process.kill()
                raise


def check_cancel(cfg, other, worker):
    # The HTTP wait must actually exit. A relay which merely hides late replies
    # cannot satisfy the HTTP caller. Another grant/session must not cancel it.
    wait = rpc("tools/call", id="4", params=dict(name="wait_for_thread",
               arguments=dict(threadIds=[worker], timeoutSeconds=1500)))
    cancel = rpc("notifications/cancelled", params=dict(requestId="4"))
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(post, cfg, wait, 200)
        time.sleep(.25)
        assert not post(other, cancel, 202)
        assert not post(cfg, cancel, 202, "other")
        time.sleep(.55)
        assert not future.done()
        assert not post(cfg, cancel, 202)
        result = json.loads(future.result(timeout=2))["result"]
        assert result["isError"] and "cancelled" in result["content"][0]["text"]


def check_approval(client, supervisor, args):
    with contextlib.closing(client.ws()) as ws:
        tid = supervisor.call("create_thread", **dict(args, prompt="ask for approval"))["threadId"]
        request = runtime_until(ws, tid, "request.opened")[-1]
        assert "private-approval" not in str(request)
        assert request["requestType"] == "tool_call_approval"
        client.call(f"/api/threads/{tid}/requests/resolve", dict(
            requestId=request["requestId"], method="approval/decide", response=dict(optionId="deny")))
        assert runtime_until(ws, tid, "turn.completed")[-1]["state"] == "completed"
        unattended = dict(args, config=dict(args["config"], approvalPolicy="never"), prompt="ask for approval")
        tid = supervisor.call("create_thread", **unattended)["threadId"]
        events = runtime_until(ws, tid, "turn.completed")
        assert events[-1]["state"] == "completed" and not any(e["type"] == "request.opened" for e in events)


def run(binary, relay, muse=None, seconds=1):
    target = "darwin-universal" if sys.platform == "darwin" else (
        "linux-arm64" if platform.machine() == "aarch64" else "linux-x64")
    with tempfile.TemporaryDirectory(prefix="poracode-helpers-") as directory:
        staged = Path(directory) / "mcp-relay" / target / "poracode-mcp-relay"
        staged.parent.mkdir(parents=True)
        shutil.copy2(relay, staged)
        # The Pi fixture consumes the real extension launch envelope itself.
        Path(directory, "pi-mcp-extension.mjs").write_text("export default () => {}")
        env = dict(PORACODE_WSL_HELPERS_DIR=directory, PORACODE_MCP_RELAY_BIN=str(staged))
        agent = ("muse", f"#!{sys.executable}\n" + MSP)
        with host(binary, agent=agent, extra_env=env) as (client, project, root):
            pi = root.parent / "pi"
            pi.write_text(f"#!{sys.executable}\n" + PI)
            pi.chmod(0o700)
            tid = str(uuid.uuid4())
            config = dict(model="default", crossagentMcp=False, mcpServerOverrides={})
            args = dict(projectId=project["id"], agentKind="muse", presentationMode="gui",
                        config=config, prompt="work")
            client.call(f"/api/threads/{tid}/command", dict(kind="start", title="Parent",
                        disabledBuiltInMcpTools={"app-controls": ["get_thread"]},
                        worktreePath=project["location"]["path"], **args))
            direct_cfg = launch(root.parent, tid)
            with connect(staged, direct_cfg) as direct:
                assert "get_thread" not in {t["name"] for t in direct.request("tools/list")["result"]["tools"]}
                denied = direct.request("tools/call", dict(name="get_thread", arguments=dict(threadId=tid)))
                assert denied["result"]["isError"] and "enable" in denied["result"]["content"][0]["text"]
            pi_id = str(uuid.uuid4())
            client.call(f"/api/threads/{pi_id}/command", dict(kind="start", title="Pi",
                        worktreePath=project["location"]["path"], **dict(args, agentKind="pi")))
            parent = {"server": session_file(root.parent / "pi-controls")}
            create = rpc("tools/call", id=7, params=dict(name="create_thread", arguments=args))
            created = json.loads(post(parent, create, 200))["result"]
            assert not created.get("isError"), created["content"][0]["text"][:300]
            child = json.loads(created["content"][0]["text"])["threadId"]
            cfg = launch(root.parent, child)
            notes = [rpc("notifications/cancelled", params=dict(requestId=42)),
                     rpc("notifications/arbitrary"), rpc("unknown"), rpc("tools/call")]
            for msg in [*notes, notes]:
                assert post(cfg, msg, 202) == b""
            with connect(staged, cfg) as supervisor:
                tools = supervisor.request("tools/list")["result"]["tools"]
                names = {t["name"] for t in tools}
                create_schema = next(t["inputSchema"] for t in tools if t["name"] == "create_thread")
                props = create_schema["properties"]["config"]["properties"]
                assert props["crossagentMcp"]["type"] == "boolean"
                assert {"approvalPolicy", "mcpServerOverrides"} <= props.keys()
                print(binary.name, len(names), "direct tools", flush=True)
                assert {"list_threads", "create_thread", "get_thread", "send_to_thread", "wait_for_thread"} <= names
                assert supervisor.call("list_threads")["count"] >= 2
                worker = supervisor.call("create_thread", **args)["threadId"]
                launch(root.parent, worker)
                assert supervisor.call("get_thread", threadId=worker)["threadId"] == worker
                assert supervisor.call("send_to_thread", threadId=worker, prompt="continue")["delivered"]
                check_cancel(cfg, parent, worker)
                check_approval(client, supervisor, args)
                read_only = dict(args, config=dict(config, approvalPolicy="read-only"))
                reader = supervisor.call("create_thread", **read_only)["threadId"]
                launch(root.parent, reader)
                assert (root.parent / reader).with_suffix(".profile").read_text() == ":read-only"
                wait = dict(threadIds=[worker], timeoutSeconds=1)
                result = supervisor.call("wait_for_thread", **wait)
                assert result["timedOut"] and not result["settled"], result
                assert result["statuses"][worker]["status"] == "working"
                assert "wait_for_thread again" in result["note"]
                assert supervisor.call("list_threads")["count"] >= 3
                wait["timeoutSeconds"] = 1800
                req = supervisor.request("tools/call", dict(name="wait_for_thread", arguments=wait), wait=False)
                time.sleep(.25)
                supervisor.send(rpc("notifications/cancelled", params=dict(requestId=req)))
                supervisor.send(rpc("notifications/arbitrary"))
                assert supervisor.call("list_threads")["count"] >= 3
                supervisor.call("read_thread", threadId=worker)
                operations = supervisor.call("poracode_discover", operations=["list_threads"])
                assert operations["operations"][0]["name"] == "list_threads"
                assert supervisor.call("poracode_read", operation="get_thread", params=dict(threadId=worker))["threadId"] == worker
                assert supervisor.call("poracode_run", operation="send_to_thread",
                                       params=dict(threadId=worker, prompt="next"))["delivered"]
            if muse:
                from muse_controls_live import probe
                probe(muse, staged, cfg, worker, seconds)
            for plain in [True, False]:
                with connect(staged, cfg, timeout=500, plain=plain) as short:
                    wait["timeoutSeconds"] = 1500
                    reply = short.request("tools/call", dict(name="wait_for_thread", arguments=wait))
                    assert "timed out" in reply["error"]["message"], reply
                    assert short.call("list_threads")["count"] >= 3
                    if not plain:
                        client.call(f"/api/threads/{child}/close", {})
                        refused = short.request("tools/call", dict(name="list_threads", arguments={}))
                        assert "401" in refused["error"]["message"] or "revoked" in refused["error"]["message"]
    print("Scoped MSP launch, wait timeout, cancellation and recovery passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="hostd with sibling execd and git-helper binaries")
    parser.add_argument("relay", type=Path)
    parser.add_argument("--muse", type=Path, help="optional installed Muse binary, without the launcher")
    parser.add_argument("--seconds", choices=(1, 1500, 1800), type=int, default=1)
    run(**vars(parser.parse_args()))
