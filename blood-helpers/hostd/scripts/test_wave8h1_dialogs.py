"""Drive interactive provider fixtures through the real loopback owner and DB."""

from contextlib import closing
from pathlib import Path
import sys
import tempfile
import uuid

from diff_integration_phase6_live import host
from diff_integration_requests import runtime_until


PREAMBLE = f"#!{sys.executable}\n" + """
import json, sys

if "--version" in sys.argv:
    print("1.2.3")
    sys.exit()

def emit(**frame):
    print(json.dumps(frame), flush=True)

for line in sys.stdin:
    msg = json.loads(line)
"""
STREAM = PREAMBLE + """
    if msg["type"] == "user":
        emit(type="control_request", request_id="private-id",
             request=dict(subtype="can_use_tool", tool_name="Write",
                          input=dict(path="draft"), permission_suggestions=[dict(private="omit")]))
    elif msg["type"] == "control_response":
        assert msg["response"] == dict(request_id="private-id", subtype="success",
                                       response=dict(behavior="allow", updatedInput=dict(path="approved")))
        emit(type="result", subtype="success", is_error=False)
    elif msg["type"] == "control_request":
        emit(type="control_response", response=dict(request_id=msg["request_id"], subtype="success",
                                                    response=dict(added=[], removed=[], errors={})))
"""
DIALOG = PREAMBLE + """
    if msg["type"] == "prompt":
        prompt = msg["id"]
        emit(type="extension_ui_request", method="select", title="Pick", id="private-id",
             options=["blue","red"])
    elif msg["type"] == "extension_ui_response" and msg["id"] == "private-id":
        assert msg["value"] == "blue"
        emit(type="extension_ui_request", method="input", title="Expire", id="expired", timeout=250)
    elif msg["type"] == "extension_ui_response" and msg["id"] == "expired":
        assert msg["cancelled"]
        emit(type="response", id=prompt, command="prompt", success=True, data=dict(disposition="handled"))
"""


def run_case(binary, kind, program, method, response, helpers):
    env = {"PORACODE_CLAUDE_RUST_SPIKE": "1", "PORACODE_WSL_HELPERS_DIR": helpers}
    with host(binary, agent=(kind, program), extra_env=env) as (client, project, _), closing(client.ws()) as ws:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        client.call(path + "/command", {
            "kind": "start",
            "worktreePath": project["location"]["path"],
            "projectId": project["id"],
            "agentKind": kind,
            "presentationMode": "gui",
            "config": {"model": "default"},
            "title": "Dialog",
            "prompt": "ask",
        })
        opened = runtime_until(ws, tid, "request.opened")[-1]
        assert "wire" not in opened and "requestToken" not in opened
        assert "private-id" not in str(opened["requestId"])
        assert "omit" not in str(opened)
        client.call(path + "/requests/resolve", {
            "requestId": opened["requestId"], "method": method, "response": response,
        })
        rest = runtime_until(ws, tid, "turn.completed")
        assert rest[-1]["state"] == "completed", rest
        resolved = [e for e in rest if e["type"] == "request.resolved"]
        assert resolved[0]["requestId"] == opened["requestId"]
        expected = ["accepted", "cancelled"] if kind == "pi" else ["accepted"]
        assert [e["outcome"] for e in resolved] == expected, rest
        items = client.call(path + "/history?runtimePage=1&notices=v1")["runtimeItems"]
        cards = [i for i in items if i["type"] == "pending_request"]
        assert len(cards) == len(expected) and all(i["state"] == "completed" for i in cards)
        if kind == "pi":
            assert any(i["type"] == "question_answer" and "blue" in str(i) for i in items)
        client.call(path + "/close", {})
        print(kind, "interactive response and request settlement passed")


if __name__ == "__main__":
    executable = Path(sys.argv[1])
    with tempfile.TemporaryDirectory(prefix="poracode-dialog-") as helpers:
        # The Python fixture accepts --extension but never executes JavaScript.
        (Path(helpers) / "pi-mcp-extension.mjs").write_text("throw Error('fixture only')")
        run_case(executable, "claude", STREAM, "can_use_tool",
                 {"optionId": "allow", "updatedInput": {"path": "approved"}}, helpers)
        run_case(executable, "pi", DIALOG, "extension_ui_request", {"optionId": "blue"}, helpers)
