"""Owner regressions that need independent profiles or controlled provider timing."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import uuid
from contextlib import closing
from pathlib import Path

from diff_integration_phase6_live import event_until, host
from diff_integration_workspace import procedure
from diff_phase2d2b import admin_err, admin_ok


def legacy_catalogs(binary):
    for version, count in [(1, 4), (2, 0), (3, 0)]:
        with host(binary) as (c, _, root):
            store = root / "plugin-catalogs.json"
            original = json.dumps(dict(version=version, catalogs=[]))
            store.write_text(original)
            assert len(procedure(c, "pluginCatalog", {"action": "list"})["catalogs"]) == count
            assert store.read_text() == original


def catalog_guards(binary):
    with tempfile.TemporaryDirectory() as tmp:
        bundled = Path(tmp) / "bundled" / "renamed"
        bundled.mkdir(parents=True)
        (bundled / "plugin.json").write_text(json.dumps(dict(name="shadow")))
        with host(binary, flags=("--host-control",),
                  extra_env={"PORACODE_BUNDLED_PLUGINS_DIR": str(bundled.parent)}) as (c, _, root):
            market = root.parent / "market"
            entries = []
            for name in ("shadow", "other-os", "private"):
                folder = market / name
                folder.mkdir(parents=True)
                manifest = dict(name=name, version="1.0.0")
                if name == "other-os":
                    manifest["extensions"] = {"com.poracode.client": {"platforms": ["unsupported"]}}
                (folder / "plugin.json").write_text(json.dumps(manifest))
                (folder / "mcp.json").write_text('{"mcpServers":{"tool":{"command":"fixture"}}}')
                entries.append(dict(name=name, source="./"+name))
            tool = market / "private" / "tool"
            tool.write_bytes(b"fixture" * 30000)
            tool.chmod(0o755)
            (market / "marketplace.json").write_text(json.dumps(dict(name="Local", plugins=entries)))
            response = admin_ok(root, 12, dict(action="catalogs-add", source=dict(type="local", path=str(market))))
            cat = next(r["id"] for r in response["catalogs"] if r["name"] == "Local")
            for name in ("shadow", "other-os", "private"):
                spec = dict(catalogId=cat, entryName=name)
                digest = admin_ok(root, 12, dict(action="package-inspect", **spec))["inspection"]["digest"]
                install = dict(action="package-install", reviewDigest=digest, **spec)
                if name != "private":
                    admin_err(root, 12, install)
                    assert not (root / "plugins" / name).exists()
                    continue
                if os.name == "posix":
                    moved = root.parent / "outside"
                    tool.rename(moved)
                    tool.symlink_to(moved)
                    admin_err(root, 12, install)
                    assert not (root / "plugins" / name).exists()
                    tool.unlink()
                    moved.rename(tool)
                admin_ok(root, 12, install)
                installed = root / "plugins" / name / "tool"
                assert installed.read_bytes() == tool.read_bytes()
                if os.name == "posix":
                    assert installed.stat().st_mode & 0o777 == 0o700
                admin_ok(root, 12, dict(action="package-remove", pluginName=name))
            checkout = root / "plugin-catalogs" / cat
            checkout.mkdir(parents=True, exist_ok=True)
            admin_ok(root, 12, dict(action="catalogs-remove", catalogId=cat))
            assert not checkout.exists() and tool.exists()


def no_repository(binary):
    with host(binary) as (c, _, root):
        plain = root.parent / "plain"
        plain.mkdir()
        proj = c.call("/api/projects/command", dict(kind="add-existing", path=str(plain), name="Plain"))["project"]
        loc = dict(projectLocation=proj["location"])
        assert procedure(c, "forgeListPrs", loc) == {"prs": {}}
        assert procedure(c, "ghListPullRequests", loc) == {"pullRequests": []}


def unavailable_cli(binary):
    gh = ("gh", "#!/bin/sh\necho 'not logged in, run gh auth login' >&2\nexit 1\n")
    with host(binary, agent=gh) as (c, proj, root):
        subprocess.run(["git", "remote", "add", "origin", "https://github.com/example/project.git"],
                       cwd=proj["location"]["path"], check=True,
                       env={"PATH": "/usr/bin:/bin", "HOME": str(root.parent), "GIT_CONFIG_NOSYSTEM": "1"})
        loc = dict(projectLocation=proj["location"])
        assert procedure(c, "ghListPrs", loc) == {"prs": {}}
        assert procedure(c, "ghGetPrDetails", dict(loc, prNumber=1), 502) == "github_request_failed"


def kimi_prompt_required(binary):
    # A steer can miss the original turn even before its completion reaches
    # the host. Acknowledge it first, then deliver that delayed completion.
    script = f"#!{sys.executable}\n" + r"""
import json,sys
if "--version" in sys.argv:
    print("1.2.3")
    sys.exit()

def send(**msg):
    print(json.dumps(dict(jsonrpc="2.0", **msg)), flush=True)

for line in sys.stdin:
    msg=json.loads(line)
    op=msg["method"]
    if op=="initialize":
        result={"protocolVersion":1,"agentCapabilities":{},"authMethods":[],
                "_meta":{"steering":{"supported":True}}}
    elif op=="session/new":
        result={"sessionId":"fixture"}
    elif op=="session/prompt":
        text=msg["params"]["prompt"][0]["text"]
        send(method="session/update", params={"sessionId":"fixture","update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"received-"+text}}})
        if text == "hold":
            held=msg["id"]
            continue
        result={"stopReason":"end_turn"}
    elif op=="_session/steering":
        text=msg["params"]["prompt"][0]["text"]
        if text=="reject":
            result={"outcome":"unknown"}
        elif text=="accept":
            result={"outcome":"injected"}
        else:
            assert text=="next"
            send(id=msg["id"],result={"outcome":"promptRequired","reason":"noRunningTurn"})
            send(id=held,result={"stopReason":"end_turn"})
            continue
    else:
        continue
    send(id=msg["id"],result=result)
"""
    with host(binary, agent=("kimi", script)) as (c, project, _), closing(c.ws()) as ws:
        tid = str(uuid.uuid4())
        path = "/api/threads/" + tid
        config = dict(model="default")
        base = dict(projectId=project["id"], agentKind="kimi", config=config, presentationMode="gui", title="Steer")
        c.call(path + "/command", dict(base, kind="create"))
        c.call("/api/threads/start", dict(base, threadId=tid, prompt="hold", projectLocation=project["location"],
                                          initialSize=dict(cols=90, rows=24)))
        event_until(ws, tid, lambda e, _: "received-hold" in json.dumps(e))
        assert c.call(path + "/steer/set", dict(config=config, prompt="reject"), 409)["error"]["code"] == "steer_rejected"
        assert c.call(path + "/steer/set", dict(config=config, prompt="accept"))["ok"]
        procedure(c, "queueThreadFollowUp", dict(threadId=tid, prompt="next", config=config))
        item, = procedure(c, "getThreadFollowUpQueue", dict(threadId=tid))["items"]
        procedure(c, "steerQueuedThreadFollowUp", dict(threadId=tid, id=item["id"]))
        event_until(ws, tid, lambda e, _: "received-next" in json.dumps(e))
        assert procedure(c, "getThreadFollowUpQueue", dict(threadId=tid)) is None
        c.call(path + "/close", {})


def stop_queue(binary):
    agent = ("qwen", f"#!{sys.executable}\n" + r"""
import json,sys
if "--version" in sys.argv:
    print("1.2.3")
    sys.exit()

def send(**msg):
    print(json.dumps(dict(jsonrpc="2.0", **msg)), flush=True)

for line in sys.stdin:
    msg=json.loads(line)
    op=msg["method"]
    if op=="initialize":
        result={"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}
    elif op=="session/new":
        result={"sessionId":"fixture"}
    elif op=="session/prompt":
        held=msg["id"]
        text=msg["params"]["prompt"][0]["text"]
        send(method="session/update", params={"sessionId":"fixture","update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"received-"+text}}})
        continue
    elif op=="session/cancel":
        send(id=held,result={"stopReason":"cancelled"})
        continue
    else:
        continue
    send(id=msg["id"],result=result)
""")
    with host(binary, agent=agent, flags=("--host-control",)) as (c, project, root), closing(c.ws()) as ws:
        tid = str(uuid.uuid4())
        path = "/api/threads/" + tid
        config = dict(model="default")
        base = dict(projectId=project["id"], agentKind=agent[0], config=config, presentationMode="gui", title="Stop")
        c.call(path + "/command", dict(base, kind="create"))
        c.call("/api/threads/start", dict(base, threadId=tid, prompt="first", projectLocation=project["location"],
                                          initialSize=dict(cols=90, rows=24)))
        event_until(ws, tid, lambda e, _: "received-first" in json.dumps(e))
        c.call(path + "/send", dict(prompt="overlap", config=config), 400)
        request = dict(threadId=tid)
        procedure(c, "queueThreadFollowUp", dict(request, prompt="second", config=config))
        item, = procedure(c, "getThreadFollowUpQueue", request)["items"]
        procedure(c, "reorderQueuedThreadFollowUp", dict(request, id=item["id"], beforeId="missing"), 400)
        c.call(path + "/interrupt", {})
        event_until(ws, tid, lambda e, _: "turn.completed" in json.dumps(e))
        assert procedure(c, "getThreadFollowUpQueue", request) == dict(items=[item], paused=True)
        c.call(path + "/send", dict(prompt="fresh", config=config))
        event_until(ws, tid, lambda e, _: e.get("type") == "thread-state" and e.get("status") == "working")
        assert admin_ok(root, 8, dict(action="sessions-stop", threadId=" "+tid+" "))["threadId"] == tid
        event_until(ws, tid, lambda e, _: e.get("type") == "thread-follow-up-queue" and e["queue"] is None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()
    for binary in (args.rust, args.blood):
        legacy_catalogs(binary)
        no_repository(binary)
    for case in (catalog_guards, unavailable_cli, stop_queue, kimi_prompt_required):
        case(args.blood)
        print("OK", case.__name__)
