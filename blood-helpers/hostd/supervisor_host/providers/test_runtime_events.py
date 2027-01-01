"""Exercise the actual serve owner, runtime adapter, SQLite and two WS subscribers."""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from diff_integration_phase6_live import host  # noqa: E402
from diff_integration_requests import runtime_until  # noqa: E402
from diff_integration_structured_stream import turn  # noqa: E402


FIXTURE = r'''
import json
import sys

def send(**fields):
    print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)

def notify(method, **params):
    send(method=method, params={"threadId": "owned", "turnId": "active", **params})

if "--version" in sys.argv:
    print("codex-cli 0.130.0")
    sys.exit()

for line in sys.stdin:
    call = json.loads(line)
    op = call.get("method")
    if op == "initialize":
        result = dict(userAgent="fixture", codexHome="/tmp", platformFamily="unix", platformOs="macos")
    elif op == "thread/start":
        result = {"thread": {"id": "owned"}}
    elif op == "config/read":
        result = dict(config={}, origins={})
    elif op == "turn/start":
        send(id=call["id"], result={"turn": {"id": "active", "status": "inProgress"}})
        send(id=84, method="item/permissions/requestApproval",
             params={"threadId": "owned", "permissions": {"network": {"enabled": True}}})
        continue
    elif call.get("id") == 84 and not op:
        assert call["result"] == {"permissions": {}, "scope": "turn"}, call
        notify("item/agentMessage/delta", itemId="1", threadId="other", delta="private")
        notify("item/reasoning/summaryTextDelta", itemId="2", delta="reason", summaryIndex=0)
        notify("item/completed", item={"id": "2", "type": "reasoning"})
        notify("item/completed", item={"id": "3", "type": "fileChange", "changes": [
            {"kind": {"type": "add"}, "path": "foo", "diff": "new"}]})
        tool = {"id": "4", "type": "mcpToolCall", "server": "fixture", "tool": "read"}
        notify("item/started", item=tool)
        notify("item/mcpToolCall/progress", itemId="4", message="querying")
        notify("item/completed", item={**tool, "result": {"content": []}})
        notify("item/completed", item={"id": "5", "type": "functionCallOutput", "output": "result"})
        notify("item/agentMessage/delta", itemId="1", delta="finished")
        notify("item/completed", item={"id": "1", "type": "agentMessage", "text": "finished"})
        for _ in range(2):
            notify("thread/tokenUsage/updated", tokenUsage={"modelContextWindow": 500,
                   "last": {"totalTokens": 12}, "total": {"totalTokens": 34, "inputTokens": 30, "outputTokens": 4}})
        notify("turn/completed", turn={"id": "active", "status": "completed"})
        continue
    else:
        result = {}
    if "id" in call:
        send(id=call["id"], result=result)
'''


def verify(binary):
    agent = ("codex", f"#!{sys.executable}\n" + FIXTURE)
    with host(binary, agent=agent) as (client, project, root), closing(client.ws()) as a, closing(client.ws()) as b:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        client.call(path + "/command", dict(kind="start", worktreePath=project["location"]["path"],
                                             projectId=project["id"], agentKind=agent[0], presentationMode="gui",
                                             config={"model": "default"}, title="Events", prompt="Hello"))
        pending = runtime_until(a, tid, "request.opened")[-1]
        assert "wire" not in pending and "requestToken" not in pending
        client.call(path + "/requests/resolve", dict(requestId=pending["requestId"],
                                                     method="item/permissions/requestApproval",
                                                     response={"optionId": "deny"}))
        for ws in (a, b):
            events = turn(ws, tid, "completed")
            assert any(e["type"] == "request.resolved" for e in events)
            assert [e["delta"] for e in events if e["type"] == "content.delta"] == ["reason", "finished"]
            assert any(e["type"] == "item.updated" and "querying" in str(e) for e in events)
            assert any(e["type"] == "usage.spent" and e["usage"]["counter"] == 34 for e in events)
            assert any(e["type"] == "context.updated" and e["usage"]["usedTokens"] == 12 for e in events)
        client.call(path + "/close", {})
        items = client.call(path + "/history?runtimePage=1&notices=v1")["runtimeItems"]
        assert [i["type"] for i in items] == ["user_message", "pending_request", "reasoning", "file_change",
                                              "mcp_tool_call", "tool_call", "assistant_message"], items
        assert all(i["state"] == "completed" for i in items)
        with closing(sqlite3.connect((root / "state.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("SELECT SUM(value) FROM usage_events WHERE kind='tokens_v2'").fetchone() == (34,)
        print("PASS runtime events, permissions, two subscribers, history and idempotent usage")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    verify(parser.parse_args().binary)
