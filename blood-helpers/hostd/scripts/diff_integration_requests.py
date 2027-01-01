"""Private ACP fixture for request, command and user event persistence."""

import json
import sys
import uuid
from contextlib import closing
from pathlib import Path

from diff_integration_phase6_live import host

AGENT = (
    "qwen",
    f"#!{sys.executable}\n"
    + r"""
import json,sys
if "--version" in sys.argv:
    print("1.2.3")
    sys.exit()

def send(**msg):
    print(json.dumps(dict(jsonrpc="2.0", **msg)), flush=True)

def update(**item):
    send(method="session/update", params=dict(sessionId="fixture",update=item))

for line in sys.stdin:
    msg = json.loads(line)
    op = msg.get("method")
    if op == "initialize":
        result = dict(protocolVersion=1,agentCapabilities={},authMethods=[])
    elif op == "session/new":
        result = dict(sessionId="fixture")
    elif op == "session/prompt":
        turn = msg["id"]
        tool = dict(toolCallId="cmd",title="Run ls",kind="execute",rawInput=dict(command="ls"))
        update(sessionUpdate="tool_call",status="in_progress",**tool)
        send(id=99,method="session/request_permission",params=dict(sessionId="fixture",toolCall=tool,
             options=[dict(optionId="once",name="Allow",kind="allow_once"),dict(optionId="no",name="Deny",kind="reject_once")]))
        continue
    elif msg.get("id") == 99:
        assert msg["result"]["outcome"]["optionId"] == "once",msg
        update(sessionUpdate="tool_call_update",toolCallId="cmd",status="completed")
        send(id=100,method="elicitation/create",params=dict(sessionId="fixture",mode="form",message="Branch?",
             requestedSchema=dict(type="object",properties=dict(branch=dict(type="string")))))
        continue
    elif msg.get("id") == 100:
        assert msg["result"] == dict(action="accept",content=dict(branch="main")),msg
        update(sessionUpdate="agent_message_chunk",content=dict(type="text",text="confirmed"))
        send(id=turn,result=dict(stopReason="end_turn"))
        continue
    else:
        continue
    send(id=msg["id"],result=result)
""",
)


def requests(binary):
    with host(binary, agent=AGENT) as (c, project, _), closing(c.ws()) as ws:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        c.call(
            path + "/command",
            {
                "kind": "start",
                "worktreePath": project["location"]["path"],
                "projectId": project["id"],
                "agentKind": AGENT[0],
                "presentationMode": "gui",
                "config": {"model": "default"},
                "title": "Request",
                "prompt": "list files",
            },
        )
        seen = []
        ended = False
        while not ended:
            frame = json.loads(ws.recv_frame()[1])
            env = frame.get("event", frame)
            if env.get("threadId") != tid:
                continue
            for event in env.get("events", [env.get("event", env)]):
                seen.append(event)
                if event["type"] == "request.opened":
                    question = event["requestType"] == "tool_user_input"
                    method = "elicitation/create" if question else "session/request_permission"
                    answer = (
                        {"action": "accept", "content": {"branch": "main"}}
                        if question
                        else {"optionId": "once"}
                    )
                    c.call(
                        path + "/requests/resolve",
                        {"requestId": event["requestId"], "method": method, "response": answer},
                    )
                if event["type"] == "turn.completed":
                    ended = True
        items = c.call(path + "/history?runtimePage=1&notices=v1")["runtimeItems"]
        opened = next(e for e in seen if e["type"] == "request.opened")
        assert opened["requestType"] == "command_execution_approval"
        assert opened["payload"]["options"][0] == {"optionId": "once", "label": "Allow"}
        assert not {"requestToken", "wire"}.intersection(opened)
        question = next(e for e in seen if e.get("requestType") == "tool_user_input")
        assert question["payload"]["summary"] == "Branch?"
        assert [e["requestId"] for e in seen if e["type"] == "request.resolved"] == [
            opened["requestId"],
            question["requestId"],
        ]
        assert items[4]["payload"]["questions"][0]["customAnswer"] == "main"
        assert [i["type"] for i in items] == [
            "user_message",
            "command_execution",
            "pending_request",
            "pending_request",
            "question_answer",
            "assistant_message",
        ]
        assert all(i["state"] == "completed" for i in items)
        assert items[0]["payload"]["content"] == [{"kind": "text", "text": "list files"}]
        assert items[1]["payload"]["command"] == "ls" and items[1]["payload"]["status"] == "success"
        assert items[2]["payload"]["requestId"] == opened["requestId"]
        assert "confirmed" in str(items[-1]["streams"])
        print(binary.name, "request, command and prompt persisted")
        c.call(path + "/close", {})


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        requests(Path(arg))
