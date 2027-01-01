"""Drive real owner sessions against isolated local structured executables."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sys
import uuid

from diff_integration_phase6_live import host


AGENT = r'''
import json, sys
msp = "serve" in sys.argv
if "--version" in sys.argv:
    print("1.2.3" if sys.argv[0].endswith("muse") else "codex-cli 0.130.0")
    sys.exit()

def emit(**frame):
    print(json.dumps(dict(jsonrpc="2.0", **frame)), flush=True)

def notify(method, **params):
    emit(method=method, params=dict(sessionId="s1", **params))

listed = False
initialized = False
count = 0
for line in sys.stdin:
    msg = json.loads(line)
    op = msg.get("method")
    if op == "initialize":
        result = (dict(serverInfo=dict(name="muse", version="1"), schema=dict(version=1)) if msp
                  else dict(userAgent="fixture", codexHome="/tmp", platformFamily="unix", platformOs="macos"))
    elif op == "initialized":
        initialized = True
        continue
    elif op == "model/list":
        listed = True
        result = dict(models=[], providerId="")
    elif op == "session/start":
        assert initialized and listed and "--trust-workspace" in sys.argv
        result = dict(session=dict(sessionId="s1"))
    elif op == "config/read":
        result = dict(config={}, origins={})
    elif op == "thread/start":
        result = dict(thread=dict(id="owned"))
    elif op == "turn/start" and msp:
        count += 1
        turn = f"turn-{count}"
        item = dict(kind="agentMessage", itemId=f"item-{count}", status="completed", text=f"response-{count}")
        emit(id=msg["id"], result=dict(turnId=turn, disposition="started"))
        notify("turn/started", turnId=turn)
        if count == 1:
            notify("item/started", item=dict(item, status="inProgress", text=""))
            notify("item/delta", itemId=item["itemId"], delta=item["text"])
        notify("item/completed", item=item)
        notify("turn/completed", turnId=turn, terminal="completed")
        continue
    elif op == "turn/start":
        turn = dict(id="active", status="inProgress")
        emit(id=msg["id"], result=dict(turn=turn))
        emit(method="turn/started", params=dict(threadId="owned", turn=turn))
        emit(method="item/agentMessage/delta", params=dict(threadId="owned", turnId="active",
                                                           itemId="item", delta="partial"))
        sys.exit(EXIT_CODE)
    else:
        result = {}
    if "id" in msg:
        emit(id=msg["id"], result=result)
'''


def turn(ws, tid, expected):
    events = []
    while True:
        frame = json.loads(ws.recv_frame()[1])
        envelope = frame.get("event", frame)
        if envelope.get("threadId") != tid or envelope["type"] not in ("thread-runtime-event", "thread-runtime-events"):
            continue
        for event in envelope.get("events", [envelope.get("event")]):
            assert event["threadId"] == tid, event
            events.append(event)
            if event["type"] == "turn.completed":
                assert event["state"] == expected, events
                return events


def run(binary, provider, exit_code=0):
    agent = (provider, f"#!{sys.executable}\nEXIT_CODE={exit_code}\n" + AGENT)
    with host(binary, agent=agent) as (c, project, _), closing(c.ws()) as a, closing(c.ws()) as b:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        config = dict(model="default")
        c.call(path + "/command", dict(kind="start", worktreePath=project["location"]["path"],
                                       projectId=project["id"], agentKind=provider, presentationMode="gui",
                                       config=config, title="Streaming", prompt="hello"))
        failed = provider == "codex"
        for index in range(1, 2 if failed else 3):
            if index == 2:
                c.call(path + "/send", dict(config=config, prompt="again"))
            for ws in (a, b):
                events = turn(ws, tid, "failed" if failed else "completed")
                kinds = [event["type"] for event in events]
                assert "item.completed" in kinds, events
                if failed:
                    assert "error" in kinds, events
                else:
                    assert [e["delta"] for e in events if e["type"] == "content.delta"] == [f"response-{index}"]
        items = c.call(path + "/history?runtimePage=1&notices=v1")["runtimeItems"]
        replies = [item for item in items if item["type"] == "assistant_message"]
        assert len(replies) == (1 if failed else 2) and all(i["state"] == "completed" for i in replies), replies
        print(binary.name, provider, exit_code, "OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binaries", type=Path, nargs="+")
    args = parser.parse_args()
    for binary in args.binaries:
        run(binary, "muse")
        for code in (0, 23):
            run(binary, "codex", code)
