"""Live HTTP/SSE provider launch through hostd with two authenticated readers."""

import argparse
import sys
import uuid
from contextlib import closing
from pathlib import Path

from diff_integration_phase6_live import event_until, host


def observe(reader, tid, **expected):
    def matches(frame, _):
        for event in frame.get("events", [frame.get("event", frame)]):
            assert event.get("delta") != "wrong-thread"
            if expected.items() <= event.items():
                return True
        return False

    event_until(reader, tid, matches)


def run(binary, fixture):
    kind = fixture.stem.removesuffix("_stream_fixture")
    agent = kind, f"#!{sys.executable}\n" + fixture.read_text(encoding="utf-8")
    with host(binary, agent=agent) as (client, project, _), closing(client.ws()) as a, closing(client.ws()) as b:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        config = dict(model="default")
        start = dict(kind="start", worktreePath=project["location"]["path"], projectId=project["id"],
                     agentKind=kind, presentationMode="gui", config=config, title="Local stream", prompt="hello")
        client.call(path + "/command", start)
        for reader in (a, b):
            observe(reader, tid, type="content.delta", delta="initial")
        assert client.call("/api/threads")["threads"][0]["sessionRef"]["providerSessionId"] == "owned"
        assert client.call(path + "/steer/set", dict(config=config, prompt="redirect"))["ok"]
        for reader in (a, b):
            observe(reader, tid, type="content.delta", delta="steered")
        client.call(path + "/interrupt", {})
        for reader in (a, b):
            observe(reader, tid, type="turn.completed", state="interrupted")
        client.call(path + "/command", dict(kind="stop"))
        observe(a, tid, type="thread-exited")
        client.call(path + "/command", start)
        for reader in (a, b):
            observe(reader, tid, type="content.delta", delta="resumed")
            observe(reader, tid, type="turn.completed", state="completed")
        history = client.call(path + "/history?runtimePage=1&notices=v1")["runtimeItems"]
        assert any(row["type"] == "assistant_message" and row["state"] == "completed" for row in history)
        assert "wrong-thread" not in str(history)
        client.call(path + "/close", {})
        print(kind, "HTTP/SSE launch, steering, interruption, resume, readers and history passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    providers = Path(__file__).resolve().parents[1] / "supervisor_host" / "providers"
    fixtures = sorted(providers.glob("*_stream_fixture.py"))
    assert fixtures
    for fixture_path in fixtures:
        run(args.binary, fixture_path)
