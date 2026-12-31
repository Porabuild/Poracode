"""Exercise the real owner/adapter path, including a turn with two paired readers."""
from contextlib import closing
import sys
import uuid

from diff_integration_phase6_live import event_until, host


def live_turn(binary):
    agent = ("codex", f"#!{sys.executable}\n" + r'''
import json, os, sys
if "--version" in sys.argv:
    print("codex-cli 0.130.0")
    sys.exit()

def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)

def delta(text):
    send(method="item/agentMessage/delta", params=dict(threadId="owned", turnId="active",
                                                       itemId="item", delta=text))

for line in sys.stdin:
    msg = json.loads(line)
    op = msg["method"]
    if op == "initialize":
        result = dict(userAgent="fixture", codexHome=os.getcwd(), platformFamily="unix", platformOs="macos")
    elif op in ("thread/start", "thread/resume"):
        resumed = op == "thread/resume"
        if resumed:
            assert msg["params"]["threadId"] == "owned"
        result = dict(thread=dict(id="owned"))
    elif op == "turn/start":
        turn = dict(id="active", status="inProgress")
        send(id=msg["id"], result=dict(turn=turn))
        send(method="turn/started", params=dict(threadId="owned", turn=turn))
        delta("resumed" if resumed else "initial")
        continue
    elif op == "turn/steer":
        params = msg["params"]
        assert params["threadId"] == "owned" and params["expectedTurnId"] == "active"
        if params["input"][0]["text"] == "refuse":
            send(id=msg["id"], error=dict(code=-32602, message="private fixture diagnostic"))
            continue
        send(id=msg["id"], result=dict(turnId="active"))
        delta("steered")
        continue
    elif op == "turn/interrupt":
        assert msg["params"] == dict(threadId="owned", turnId="active")
        send(id=msg["id"], result={})
        send(method="turn/completed", params=dict(threadId="owned", turn=dict(id="active", status="interrupted")))
        continue
    else:
        continue
    send(id=msg["id"], result=result)
''')
    with host(binary, agent=agent) as (c, project, _), closing(c.ws()) as first, closing(c.ws()) as second:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        config = dict(model="default")
        start = dict(kind="start", worktreePath=project["location"]["path"], projectId=project["id"],
                     agentKind=agent[0], presentationMode="gui", config=config, title="Live turn", prompt="hello")

        def observe(ws, **expected):
            def matches(frame, _):
                for event in frame.get("events", [frame.get("event", frame)]):
                    if expected.items() <= event.items():
                        return True
                return False
            event_until(ws, tid, matches)

        c.call(path + "/command", start)
        for ws in (first, second):
            observe(ws, type="content.delta", delta="initial")
        assert c.call("/api/threads")["threads"][0]["sessionRef"]["providerSessionId"] == "owned"
        refusal = c.call(path + "/steer/set", dict(config=config, prompt="refuse"), 409)
        assert refusal["error"]["code"] == "steer_rejected" and "private fixture" not in str(refusal)
        assert c.call(path + "/steer/set", dict(config=config, prompt="redirect"))["ok"]
        for ws in (first, second):
            observe(ws, type="content.delta", delta="steered")
        c.call(path + "/interrupt", {})
        observe(first, type="turn.completed", state="interrupted")
        c.call(path + "/command", dict(kind="stop"))
        observe(first, type="thread-exited")
        c.call(path + "/command", start)
        observe(first, type="content.delta", delta="resumed")
        c.call(path + "/close", {})
