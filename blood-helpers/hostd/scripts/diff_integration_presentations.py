"""Submit the same catalog-derived workflow requests to both owners."""

import hashlib
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from diff_common import ROOT
from diff_integration_phase6_live import host


def encode(value):
    if value is None:
        return "n"
    if isinstance(value, str):
        return f"s{len(value.encode())}:{value}"
    if isinstance(value, list):
        return f"a{len(value)}[" + "".join(map(encode, value)) + "]"
    return f"o{len(value)}{{" + "".join(encode(k) + encode(value[k]) for k in sorted(value)) + "}"


def project(binary):
    catalog = json.loads(
        (ROOT / "protocol/remote/v3/fixtures/client-tool-presentation-catalog.json").read_text()
    )
    fields = {
        p["version"]: p["inputs"]
        for item in catalog["itemTypes"]
        for p in (item.get("presentation") or {}).values()
        if isinstance(p, dict) and p.get("inputs")
    }
    payload = {
        "name": "Workflow",
        "workflow": {
            "runId": "one",
            "transcriptDir": "/logs/subagents/workflows/one",
            "summary": "Check",
            "liveDescriptions": ["Review: audit"],
        },
        "args": {"script": "phases: [{title: dynamic, title:'Review', detail:'inspect'}]"},
        "result": '[{"title":"Tests","summary":"passed"}]',
        "status": "success",
    }
    replies = []
    with host(binary) as (c, project, root), closing(sqlite3.connect(root / "state.sqlite")) as db:
        db.execute(
            """INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                   presentation_mode, sort_order, created_at, updated_at) VALUES
                   ('t7', ?, 'Test', 'custom', '{}', 'idle', 'none', 'gui', 0,
                   '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')""",
            (project["id"],),
        )
        db.execute(
            """INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload)
                      VALUES ('t7','workflow',1,'tool_call','completed',?)""",
            (json.dumps(payload),),
        )
        db.commit()
        for version in (3, 4, 5):
            values = [f"runtime-item-header-v{version}", "tool_call", "completed"]
            for field in fields[version]:
                source = payload
                for key in field["path"]:
                    source = (source or {}).get(key)
                values.append([field["root"], field["path"], source])
            digest = hashlib.sha256(encode(values).encode()).hexdigest()
            response = c.call(
                "/api/threads/t7/item-presentations?notices=v1",
                {"version": version, "items": [{"itemId": "workflow", "inputDigest": digest}]},
            )
            row = response["items"][0]
            assert row["status"] == "ready" and row["inputDigest"] == digest, response
            replies.append(row)
    assert replies[0]["header"]["workflow"]["runId"] == "one"
    assert replies[1]["header"]["workflowView"]["liveAgents"][0]["label"] == "audit"
    assert replies[2]["body"]["blocks"][0]["rows"][0]["detail"] == "passed"
    return replies


if __name__ == "__main__":
    reference, candidate = [project(Path(arg)) for arg in sys.argv[1:]]
    assert reference == candidate, (reference, candidate)
    print("workflow registration, phases, observations and result rows match")
