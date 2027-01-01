"""Private login PTY and correlated sidecar controls on the live Blood owner."""
from __future__ import annotations

import argparse
import json
import shutil
import tempfile
import time
import uuid
from contextlib import closing
from pathlib import Path

from diff_integration_phase6_live import event_until, host
from diff_phase2d2b import admin_err, admin_ok


def login_case(binary):
    agent = ("codex", """#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.130.0'; exit; fi
[ "$1" = "login" ] || exit 5
echo 'private-login-ready'
read -r answer
[ "$answer" = "ok" ] || exit 6
echo 'private-login-confirmed'
""")
    with host(binary, flags=("--host-control",), agent=agent) as (c, project, root), closing(c.ws()) as ws:
        methods = admin_ok(root, 1, dict(action="auth-methods", agentKind=agent[0]))
        assert methods["terminalLogin"]
        session = admin_ok(root, 1, dict(action="auth-login", agentKind=agent[0]))
        private_id = session["sessionId"]
        assert "expired" in admin_err(root, 1, dict(action="auth-read", sessionId=str(uuid.uuid4()), cursor=0))
        c.call("/api/git/call", {"procedure": "readTerminalSnapshot",
                                "payload": {"threadId": "login-" + private_id}}, 400)
        position = 0
        data = ""
        deadline = time.monotonic() + 6
        sent = False
        while time.monotonic() < deadline:
            reply = admin_ok(root, 1, dict(action="auth-read", sessionId=private_id, cursor=position))
            data += reply["data"]
            position = reply["cursor"]
            if reply["finished"]:
                assert reply["exitCode"] == 0
                break
            if "private-login-ready" in data and not sent:
                assert admin_ok(root, 1, dict(action="auth-write", sessionId=private_id, data="ok\r"))["accepted"]
                sent = True
            time.sleep(.025)
        else:
            raise AssertionError("Login process did not finish")
        assert "private-login-confirmed" in data
        assert admin_ok(root, 1, dict(action="auth-close", sessionId=private_id))["closed"]
        assert "expired" in admin_err(root, 1, dict(action="auth-read", sessionId=private_id, cursor=0))
        ws.send_text({"type": "ping", "id": "barrier"})
        while True:
            frame = json.loads(ws.recv_frame()[1])
            assert private_id not in str(frame) and "private-login" not in str(frame)
            if frame["type"] == "pong":
                break


def sidecar_steer_case(binary):
    node = shutil.which("node")
    assert node
    with tempfile.TemporaryDirectory() as tmp:
        entry = Path(tmp) / "fixture.cjs"
        entry.write_text("""
const send = msg => console.log(JSON.stringify(msg));
let active;
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {type, sessionId, rpcId, turnId, prompt} = JSON.parse(line);
  if (type === "hello") send({type, protocolVersion:6, sidecarVersion:"test"});
  if (type === "start_session") send({type:"session_started", sessionId});
  if (type === "send_prompt") {
    active = turnId;
    send({type:"runtime_event", sessionId, event:{type:"item.started", itemId:"fixture", itemType:"assistant_message"}});
    send({type:"runtime_event", sessionId, event:{type:"content.delta", itemId:"fixture", stream:"assistant_text", delta:"holding"}});
  }
  if (type === "steer_turn") {
    if (!active || active !== turnId || !rpcId) process.exit(3);
    send({type:"rpc_result", rpcId:"another", sessionId, ok:false});
    send({type:"rpc_result", rpcId, sessionId, ok:prompt === "next"});
    if (prompt === "next") send({type:"turn_completed", sessionId, turnId, stopReason:"end_turn"});
  }
  if (type === "end_session") process.exit(0);
});
""")
        flags = ["--supervisor-executable", node, "--supervisor-entry", str(entry)]
        with host(binary, flags=flags, extra_env={"PORACODE_NODE_PATH": node, "PORACODE_SIDECAR_PATH": str(entry)}) as (c, project, _), closing(c.ws()) as ws:
            tid = str(uuid.uuid4())
            path = f"/api/threads/{tid}"
            base = dict(agentKind="grok", projectId=project["id"], config=dict(model="default", runtimeVariant="sdk"),
                        presentationMode="gui", title="Steer")
            c.call(path + "/command", dict(base, kind="create"))
            c.call("/api/v1/thread-runtime/start", dict(base, threadId=tid, prompt="start",
                                                       projectLocation=project["location"], initialSize={"cols": 90, "rows": 24}))
            event_until(ws, tid, lambda e, _: "holding" in json.dumps(e))
            steer = {"prompt": "reject", "config": {"model": "default"}}
            assert c.call(path + "/steer/set", steer, 409)["error"]["code"] == "steer_rejected"
            assert c.call(path + "/steer/set", dict(steer, prompt="next"))["ok"]
            event_until(ws, tid, lambda e, _: "turn.completed" in json.dumps(e))
            c.call(path + "/close", {})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()
    for case in (login_case, sidecar_steer_case):
        case(args.blood)
        print("OK", case.__name__)
