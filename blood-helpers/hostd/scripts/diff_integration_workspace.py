"""Paired, disposable host owner scenarios for the v3 workspace procedures."""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import hashlib
import json
import os
import subprocess
import tempfile
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import unquote

from diff_common import http_req, pair
from diff_integration_phase6_live import host
from diff_phase2d2b import admin_err, admin_ok


def procedure(client, method, payload, expected=200):
    response = client.call("/api/git/call", {"procedure": method, "payload": payload}, expected)
    if expected != 200:
        return response["error"]["code"]
    return response.get("result")


def editor_case(binary):
    with host(binary, flags=("--host-control",)) as (c, project, root):
        location = {"projectLocation": project["location"]}
        repo = Path(project["location"]["path"])
        (repo / "src").mkdir()
        path = repo / "src" / "note.txt"
        path.write_bytes(b"\xef\xbb\xbfhello\r\n")
        file = dict(location, path="src/note.txt")
        tree = procedure(c, "listProjectTree", location)
        assert tree["entries"][0] == dict(name="src", type="directory", path="src", hasChildren=True), tree
        initial = procedure(c, "readProjectFile", file)
        assert initial["hasBom"] and initial["lineEnding"] == "crlf" and initial["content"] == "hello\r\n"
        assert initial["status"] == "ready" and initial["path"] == file["path"]
        revision = {"procedure": "readProjectFile", "payload": file,
                    "fileRevisions": {"version": 1, "paths": [file["path"], "missing.txt"]}}
        result = c.call("/api/git/call", revision)["result"]
        assert result["version"] == 1 and result["revisions"][1] is None
        assert result["revisions"][0]["sha256"] == hashlib.sha256(initial["content"].encode()).hexdigest()
        revision["fileRevisions"]["paths"] = ["../outside"]
        assert c.call("/api/git/call", revision, 400)["error"]["code"] == "invalid_request"
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            reads = list(pool.map(lambda _: procedure(c, "readProjectFile", file), range(4)))
        assert all(row == initial for row in reads)
        save = dict(file, content="updated\n", baseModifiedAtMs=initial["modifiedAtMs"])
        assert procedure(c, "writeProjectFile", save)["modifiedAtMs"] > 0
        assert path.read_bytes() == b"\xef\xbb\xbfupdated\r\n"
        assert procedure(c, "writeProjectFile", dict(save, content="lost", baseModifiedAtMs=0), 409) == "file_save_conflict"
        assert path.read_bytes() == b"\xef\xbb\xbfupdated\r\n"
        assert procedure(c, "readProjectFile", {}, 400) == "invalid_request"
        assert procedure(c, "readProjectFile", dict(file, path="../outside"), 502) == "supervisor_bridge_error"
        outside = repo.parent / "outside"
        outside.write_text("untouched")
        home = dict(projectLocation=dict(project["location"], path=str(repo.parent)), path="outside")
        assert procedure(c, "readProjectFile", home)["content"] == "untouched"
        assert procedure(c, "listProjectTree", {"projectLocation": home["projectLocation"]})["entries"]
        assert procedure(c, "gitListPrs", location, 403) == "git_procedure_not_allowed"
        if os.name == "posix":
            colon = repo / "part:one"
            colon.write_text("valid")
            req = dict(location, path=colon.name)
            before = procedure(c, "readProjectFile", req)
            procedure(c, "writeProjectFile", dict(req, baseModifiedAtMs=before["modifiedAtMs"], content="saved"))
            assert colon.read_text() == "saved"
            folder = repo / "colon:dir"
            folder.mkdir()
            (folder / "leaf").write_text("ok")
            listing = procedure(c, "listProjectTree", dict(location, directoryPath=folder.name))
            assert listing["entries"] == [dict(name="leaf", type="file", path="colon:dir/leaf")]
            (repo / "colon:escape").symlink_to(repo.parent)
            assert procedure(c, "listProjectTree", dict(location, directoryPath="colon:escape"), 502) == "supervisor_bridge_error"
        # The operator owns the home project. Use a distinct unregistered sibling.
        sibling = repo.parent / "other-project"
        sibling.mkdir()
        (sibling / "outside").write_text("private")
        unregistered = {**project["location"], "path": str(sibling)}
        assert procedure(c, "readProjectFile", dict(file, projectLocation=unregistered, path="outside"), 403) == "project_location_not_registered"
        if os.name != "nt":
            (repo / "escape").symlink_to(outside)
            for op, data in [("readProjectFile", file), ("writeProjectFile", save)]:
                assert procedure(c, op, dict(data, path="escape"), 502) == "supervisor_bridge_error"
            assert outside.read_text() == "untouched"
        path.write_bytes(b"bad\0")
        assert procedure(c, "readProjectFile", file)["status"] == "binary"
        path.write_bytes(b"x" * 1_000_001)
        assert procedure(c, "readProjectFile", file)["status"] == "too_large"
        grant = admin_ok(root, 2, {"action": "pairings-create", "preset": "viewer", "label": "reader"})
        token = unquote(grant["localPairingUrl"].split("#token=")[1].split("&")[0])
        _, headers = pair(c.host, c.port, token)
        c.headers.update(headers)
        assert procedure(c, "listProjectTree", {"projectLocation": home["projectLocation"]}, 403) == "project_location_not_registered"
        assert procedure(c, "readProjectFile", home, 403) == "project_location_not_registered"
        assert tree["entries"][0] in procedure(c, "listProjectTree", location)["entries"]
        procedure(c, "writeProjectFile", save, 403)
        procedure(c, "pluginCatalog", {"action": "list"}, 403)
        procedure(c, "ghSubmitPrReview", dict(location, prNumber=1, decision="approve"), 403)
        return tree


def checkpoint_case(binary):
    with host(binary) as (c, project, _):
        data = dict(projectLocation=project["location"], threadId="t")
        path = Path(project["location"]["path"]) / "untracked.txt"
        assert procedure(c, "listFileCheckpoints", data) == {"checkpoints": [], "turns": []}
        base = dict(data, checkpointItemId="base")
        item = procedure(c, "createFileCheckpoint", base)["checkpoint"]
        assert item["ref"] == "refs/poracode/checkpoints/dA/YmFzZQ" and item["commit"]
        path.write_text("modified")
        final = dict(data, checkpointItemId="end", baseCheckpointItemId="base")
        turn = procedure(c, "finalizeFileCheckpoint", final)["checkpoint"]
        assert turn["changedFiles"] == [{"path": "untracked.txt", "status": "M"}], turn
        records = procedure(c, "listFileCheckpoints", data)
        assert len(records["checkpoints"]) == 2 and records["turns"] == [turn]
        procedure(c, "restoreFileCheckpoint", base)
        assert path.read_text() == "new"
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            writes = [pool.submit(procedure, c, "createFileCheckpoint", dict(data, checkpointItemId=f"parallel-{i}")) for i in range(2)]
            listing = pool.submit(procedure, c, "listFileCheckpoints", data)
            assert len(listing.result()["checkpoints"]) >= 2
            assert all(job.result()["checkpoint"]["commit"] for job in writes)
        sub = path.parent / "empty"
        sub.mkdir()
        nested = c.call("/api/projects/command", dict(kind="add-existing", path=str(sub), name="Nested"))["project"]
        scoped = dict(base, projectLocation=nested["location"], checkpointItemId="empty")
        procedure(c, "createFileCheckpoint", scoped)
        (sub / "added.txt").write_text("new")
        subprocess.run(["git", "add", "empty/added.txt"], cwd=path.parent, check=True,
                       env={"PATH": "/usr/bin:/bin", "HOME": str(path.parent.parent), "GIT_CONFIG_NOSYSTEM": "1"})
        procedure(c, "restoreFileCheckpoint", scoped)
        assert not (sub / "added.txt").exists() and path.read_text() == "new"
        return turn["changedFiles"]


def plugins_case(binary):
    with host(binary, flags=("--host-control",)) as (c, project, root):
        assert procedure(c, "refreshPlugins", {})["plugins"] == []
        assert procedure(c, "listPlugins", {})["plugins"] == []
        assert admin_ok(root, 4, {"action": "plugins-refresh"})["plugins"] == []
        assert admin_ok(root, 4, {"action": "plugins-list"})["scope"] == "global"
        catalogs = procedure(c, "pluginCatalog", {"action": "list"})["catalogs"]
        assert len(catalogs) == 4 and all(not row["entries"] for row in catalogs)
        assert procedure(c, "pluginCatalog", {"action": "artwork", "target": {}}, 400) == "invalid_request"
        market = root.parent / "local"
        pkg = market / "sample"
        pkg.mkdir(parents=True)
        (pkg / "plugin.json").write_text(json.dumps(dict(name="sample", version="1.0.0", icon="icon.png")))
        (pkg / "icon.png").write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="))
        (pkg / "mcp.json").write_text(json.dumps({"mcpServers": {"tool": {"command": "fixture", "env": {"TOKEN": "never-print-me"}}}}))
        (market / "marketplace.json").write_text(json.dumps(dict(name="Demo", plugins=[dict(name="sample", source="./sample")])))
        source = {"type": "local", "path": str(market)}
        result = admin_ok(root, 12, dict(action="catalogs-add", source=source))
        row, = [r for r in result["catalogs"] if r["name"] == "Demo"]
        assert row["entryCount"] == 1
        cat = dict(catalogId=row["id"])
        assert "not found" in admin_err(root, 12, dict(action="catalogs-inspect", catalogId=str(uuid.uuid4())))
        detail = admin_ok(root, 12, dict(action="catalogs-inspect", **cat))
        assert any(r.get("entries", [{}])[0].get("name") == "sample" for r in detail["catalogs"])
        admin_ok(root, 12, dict(action="catalogs-refresh", **cat))
        spec = dict(**cat, entryName="sample")
        inspection = admin_ok(root, 12, dict(action="package-inspect", **spec))["inspection"]
        assert "never-print-me" not in str(inspection) and len(inspection["digest"]) == 64
        install = dict(**spec, reviewDigest=inspection["digest"])
        (pkg / "notes").write_text("changed")
        admin_err(root, 12, dict(action="package-install", **install))
        (pkg / "notes").unlink()
        admin_ok(root, 12, dict(action="package-install", **install))
        assert procedure(c, "refreshPlugins", {})["plugins"][0]["name"] == "sample"
        assert [p["name"] for p in procedure(c, "listPlugins", {})["plugins"]] == ["sample"]
        target = dict(type="plugin", pluginName="sample")
        artwork = procedure(c, "pluginCatalog", dict(action="artwork", version=1, target=target))["artwork"]
        assert artwork["version"] == 1 and artwork["dataUrl"].startswith("data:image/png;base64,")
        admin_ok(root, 12, dict(action="package-update", **install))
        enabled = admin_ok(root, 12, dict(action="plugin-enabled", pluginName="sample", enabled=True))
        assert enabled["pluginState"] == {"pluginName": "sample", "enabled": True}
        assert admin_ok(root, 4, {"action": "plugins-list"})["plugins"][0]["enabled"]
        admin_ok(root, 12, dict(action="package-remove", pluginName="sample"))
        admin_ok(root, 12, dict(action="catalogs-remove", **cat))
        assert procedure(c, "listPlugins", {})["plugins"] == []
        assert (pkg / "plugin.json").exists()
        # Removed recommended catalogs must stay gone after the next store read.
        removed = catalogs[0]["id"]
        admin_ok(root, 12, dict(action="catalogs-remove", catalogId=removed))
        assert removed not in [r["id"] for r in procedure(c, "pluginCatalog", {"action": "list"})["catalogs"]]
        return catalogs, inspection["digest"]


def review_case(binary):
    with host(binary) as (c, project, _):
        loc = dict(projectLocation=project["location"])
        for method in ["ghListPrs", "forgeListPrs"]:
            assert procedure(c, method, loc) == {"prs": {}}
        for method in ["ghListPullRequests", "forgeListPullRequests"]:
            assert procedure(c, method, loc) == {"pullRequests": []}
        assert procedure(c, "forgeListPullRequestsInState", dict(loc, state="closed")) == {"pullRequests": []}
        assert procedure(c, "ghGetPrDetails", loc, 400) == "invalid_request"
        assert procedure(c, "forgeSubmitPrReviewDraft", loc, 400) == "invalid_request"
        assert procedure(c, "getThreadFollowUpQueue", {"threadId": "missing"}) is None
        assert procedure(c, "queueThreadFollowUp", {"threadId": "missing"}, 400) == "invalid_request"


def pull_case(binary):
    # No external host, no credentials. Exercise real request construction and
    # stdin delivery against a fixture on the isolated owner's PATH.
    import sys
    gh = ("gh", f"#!{sys.executable}\n" + r"""
import json, sys
from pathlib import Path
args = sys.argv[1:]
home = Path(__file__).parent
repo = "example/project"
item = dict(number=7, state="OPEN", headRefOid="a"*40, headRefName="feature", title="Example",
            baseRefName="main", url="https://github.com/example/project/pull/7", isCrossRepository=False,
            body="text", isDraft=False, author={"login":"reviewer"}, comments=[], commits=[], reviews=[],
            reviewRequests=[], labels=[], statusCheckRollup=[], additions=1, deletions=0, changedFiles=1)
author = dict(login="reviewer", avatarUrl=None)
when = "2026-01-01T00:00:00Z"
item.update(author=author, updatedAt=when, createdAt=when,
    commits=[dict(oid="b"*40, messageHeadline="commit", messageBody=None, authoredDate=when, authors=[author])],
    comments=[dict(id="note", author=author, body="question", createdAt=when, url=None)],
    reviews=[dict(id="review", state="APPROVED", author=author, body="", submittedAt=when, url=None)],
    labels=[dict(name="fix", color="#AABBCC", description=None)],
    reviewRequests=[dict(login="Reviewer", avatarUrl=None, name=None)],
    statusCheckRollup=[dict(name="build", status="IN_PROGRESS", conclusion=None, detailsUrl="https://example.invalid/job")])
with (home/"calls").open("a") as out:
    print(json.dumps(args), file=out)
if args[:2] == ["auth", "status"]:
    print(json.dumps({"hosts":{"github.com":[dict(login="reviewer",active=True,state="success")]}}))
elif args[:2] == ["auth","token"]:
    print("fixture")
elif args[:2] == ["repo","view"]:
    print(json.dumps(dict(nameWithOwner=repo,url="https://github.com/"+repo,viewerPermission="WRITE")))
elif "user" in args:
    print("reviewer")
elif args[:2] == ["pr", "list"]:
    if "closed" in args:
        assert args[args.index("--search")+1] == "is:unmerged"
        item["state"]="CLOSED"
    print(json.dumps([item]))
elif args[:2] == ["pr", "view"]:
    print(item["headRefOid"] if "--jq" in args else json.dumps(item))
elif "graphql" in args:
    thread = dict(id="thread",isResolved=True,isOutdated=False,line=2,diffSide="RIGHT",path="file.txt",
                  comments=dict(nodes=[dict(id="note",body="question",author=author,createdAt=when,url=None)]))
    if "--slurp" in args:
        print(json.dumps([dict(data=dict(repository=dict(pullRequest=dict(reviewThreads=dict(nodes=[thread])))))]))
    elif "--jq" in args and "reviewThreads" in str(args):
        print(json.dumps(thread))
    else:
        print("{}")
elif args[:2] == ["pr", "review"] or "POST" in args:
    body = sys.stdin.read()
    with (home/"writes").open("a") as out:
        print(json.dumps([args,body]),file=out)
    print(json.dumps(dict(node_id="comment",user={"login":"reviewer"},body="message",created_at="2026-01-01")))
else:
    print("{}")
""")
    with tempfile.TemporaryDirectory() as tmp:
        shell = Path(tmp) / "sh"
        shell.write_text('#!/bin/sh\nexec /bin/sh -c "$4"\n')
        shell.chmod(0o700)
        return exercise_pull(binary, gh, shell)


def validate_pr_responses(samples):
    js = """
const fs = require("node:fs");
const Ajv = require("ajv/dist/2020");
const ir = JSON.parse(fs.readFileSync("protocol/remote/v3/generated/ir.json"));
for (const [name, result] of Object.entries(JSON.parse(fs.readFileSync(0)))) {
    const schema = ir.procedures.find(p => p.name === name).result.schema;
    const validate = new Ajv({strict:false,validateFormats:false}).compile(schema);
    if (!validate(result)) throw new Error(name + JSON.stringify(validate.errors.slice(-3)));
}
"""
    subprocess.run(["node", "-e", js], input=json.dumps(samples), text=True, check=True,
                   cwd=Path(__file__).resolve().parents[3])


def exercise_pull(binary, gh, shell):
    with host(binary, agent=gh, extra_env={"SHELL": str(shell), "GH_CONFIG_DIR": str(shell.parent)}) as (c, project, root):
        repo = Path(project["location"]["path"])
        subprocess.run(["git", "remote", "add", "origin", "https://github.com/example/project.git"],
                       cwd=repo, check=True, env={"PATH": "/usr/bin:/bin", "HOME": str(root.parent), "GIT_CONFIG_NOSYSTEM": "1"})
        loc = dict(projectLocation=project["location"])
        spec = dict(loc, prNumber=7)
        samples = {}
        for op in ["ghListPrs", "forgeListPrs"]:
            samples[op] = listing = procedure(c, op, loc)
            assert listing["prs"]["feature"]["number"] == 7, listing
        for op in ["ghListPullRequests", "forgeListPullRequests", "forgeListPullRequestsInState"]:
            args = dict(loc, state="closed") if op.endswith("InState") else loc
            samples[op] = listing = procedure(c, op, args)
            summary, = listing["pullRequests"]
            assert summary["headBranch"] == "feature" and summary["reviewRequested"]
            assert summary["labels"] == [dict(name="fix", color="aabbcc")]
            assert summary["pr"]["checksStatus"] == "PENDING"
        result = procedure(c, "forgeGetPrDetails", spec)
        assert result["details"]["headBranch"] == "feature" and result["pr"]["title"] == "Example", result
        threads = procedure(c, "forgeGetPrReviewComments", spec)
        assert threads["threads"][0]["isResolved"] and threads["comments"][0]["body"] == "question", threads
        samples.update(forgeGetPrDetails=result, forgeGetPrReviewComments=threads)
        details = result["details"]
        assert details["commits"][0]["abbreviatedOid"] == "bbbbbbb"
        assert details["requestedReviewers"][0]["id"] == "Reviewer"
        assert details["checks"][0]["conclusion"] == "" and details["checks"][0]["state"] == "IN_PROGRESS"
        assert details["comments"][0]["author"] == {"login": "reviewer"}
        validate_pr_responses(samples)
        comment = procedure(c, "forgePostPrComment", dict(spec, body="message"))
        assert comment["id"] == "comment" and comment["body"] == "message"
        procedure(c, "ghSubmitPrReview", dict(spec, decision="comment", body="review text"))
        writes = [json.loads(row) for row in (root.parent / "writes").read_text().splitlines()]
        assert len(writes) == 2 and json.loads(writes[0][1]) == {"body": "message"}
        assert "--comment" in writes[1][0] and writes[1][1] == "review text"
        account = dict(forge="github", host="https://github.com", login="reviewer")
        draft = dict(spec, forgeAccount=account, forgeRepository="example/project", decision="comment",
                     body="review", expectedHeadSha="a" * 40,
                     comments=[dict(path="file.txt", side="RIGHT", startLine=1, line=2, body="inline")])
        procedure(c, "forgeSubmitPrReviewDraft", draft)
        submissions = (root.parent / "writes").read_text().splitlines()
        assert len(submissions) == 3
        posted = json.loads(json.loads(submissions[-1])[1])
        assert posted["commit_id"] == draft["expectedHeadSha"] and posted["event"] == "COMMENT"
        assert posted["comments"] == [dict(path="file.txt", side="RIGHT", start_side="RIGHT",
                                           start_line=1, line=2, body="inline")]
        procedure(c, "forgeSubmitPrReviewDraft", dict(draft, expectedHeadSha="b" * 40), 502)
        assert submissions == (root.parent / "writes").read_text().splitlines()
        assert procedure(c, "ghGetPrDetails", spec)["details"]["number"] == 7
        assert procedure(c, "ghGetPrReviewComments", spec)["threads"] == threads["threads"]
        assert procedure(c, "ghPostPrComment", dict(spec, body="message"))["body"] == "message"
        procedure(c, "forgeSubmitPrReview", dict(spec, decision="approve"))
        last = json.loads((root.parent / "writes").read_text().splitlines()[-1])
        assert "--approve" in last[0]
        return details["commits"], details["checks"], threads["threads"], summary["labels"]


def queue_case(binary):
    run_queue(binary, queued=False)


def queued_steer_case(binary):
    run_queue(binary, queued=True)


def run_queue(binary, *, queued):
    import sys
    from diff_integration_phase6_live import event_until

    agent = ("qwen", f"#!{sys.executable}\n" + r"""
import json,sys
if "--version" in sys.argv:
    print("1.2.3")
    sys.exit()

def send(**msg):
    print(json.dumps(dict(jsonrpc="2.0", **msg)), flush=True)

for line in sys.stdin:
    msg = json.loads(line)
    op = msg["method"]
    if op == "initialize":
        result = {"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}
    elif op == "session/new":
        result = {"sessionId":"fixture"}
    elif op == "session/prompt":
        text = msg["params"]["prompt"][0]["text"]
        send(method="session/update", params={"sessionId":"fixture", "update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"received-"+text}}})
        if text == "hold":
            held = msg["id"]
            continue
        result = {"stopReason":"end_turn"}
    elif op == "session/cancel":
        from pathlib import Path
        import time
        deadline = time.monotonic() + 6
        while not Path(__file__).with_name("release").exists():
            assert time.monotonic() < deadline
            time.sleep(.01)
        send(id=held, result={"stopReason":"cancelled"})
        continue
    else:
        continue
    send(id=msg["id"], result=result)
""")
    with host(binary, agent=agent, flags=("--host-control",)) as (c, project, root), closing(c.ws()) as ws:
        tid = str(uuid.uuid4())
        path = f"/api/threads/{tid}"
        config = {"model": "default"}
        base = dict(projectId=project["id"], agentKind=agent[0], config=config, presentationMode="gui", title="Queue")
        c.call(path + "/command", dict(base, kind="create"))
        c.call("/api/threads/start", dict(base, threadId=tid, prompt="hold", projectLocation=project["location"],
                                          initialSize=dict(cols=90, rows=24)))
        event_until(ws, tid, lambda e, _: "received-hold" in json.dumps(e))

        def command(op, **kwargs):
            return procedure(c, op, dict(threadId=tid, **kwargs))

        command("queueThreadFollowUp", prompt="one", config=config)
        command("queueThreadFollowUp", prompt="two", config=config)
        items = command("getThreadFollowUpQueue")["items"]
        assert [item["prompt"] for item in items] == ["one", "two"]
        first, second = items
        command("pauseThreadFollowUps", id=first["id"])
        command("editQueuedThreadFollowUp", id=first["id"], expectedStagedAt=first["stagedAt"], prompt="edited")
        command("reorderQueuedThreadFollowUp", id=second["id"], beforeId=first["id"])
        queue = command("getThreadFollowUpQueue")
        assert queue["paused"] and [it["prompt"] for it in queue["items"]] == ["two", "edited"]
        command("removeQueuedThreadFollowUp", id=second["id"])
        command("resumeThreadFollowUps")
        assert command("getThreadFollowUpQueue")["paused"] is False
        if not queued:
            c.call(path + "/steer/set", dict(config=config, prompt="discard"))
            event_until(ws, tid, lambda e, _: e.get("type") == "thread-pending-steer" and
                        (e.get("pending") or {}).get("prompt") == "discard")
            c.call(path + "/steer/clear", {})
            event_until(ws, tid, lambda e, _: e.get("type") == "thread-pending-steer" and
                        e.get("pending") is None)
        if queued:
            command("queueThreadFollowUp", prompt="redirect", config=config)
            pending = command("getThreadFollowUpQueue")["items"][-1]
            command("steerQueuedThreadFollowUp", id=pending["id"])
        else:
            c.call(path + "/steer/set", dict(config=config, prompt="redirect"))
        (root.parent / "release").touch()
        event_until(ws, tid, lambda e, _: "received-redirect" in json.dumps(e))
        event_until(ws, tid, lambda e, _: "received-edited" in json.dumps(e))
        assert command("getThreadFollowUpQueue") is None
        assert admin_ok(root, 8, dict(action="sessions-stop", threadId=tid))["retired"]


def standalone_case(binary):
    with tempfile.TemporaryDirectory() as tmp:
        web = Path(tmp)
        (web / "assets").mkdir()
        (web / "index.html").write_text('<html><head></head><body><script src="/assets/app.js"></script></body></html>')
        (web / "assets/app.js").write_text("window.ready=true")
        with host(binary, flags=("--web-root", tmp, "--host-control")) as (c, project, root), closing(c.ws()) as ws:
            assert http_req(c.host, c.port, "GET", "/")[0] == 200
            assert http_req(c.host, c.port, "GET", "/assets/app.js")[2] == b"window.ready=true"
            assert http_req(c.host, c.port, "POST", "/api/git/call", body=b"{}")[0] == 401
            ws.send_text({"type": "ping", "id": "test"})
            while json.loads(ws.recv_frame()[1])["type"] != "pong":
                pass
            assert admin_ok(root, 1, {"action": "providers-list"})["providers"]
            server = {"id": "test-auth", "name": "test-auth",
                      "transport": {"type": "http", "url": "https://example.invalid/mcp"}}
            admin_ok(root, 7, {"action": "mcp-add", "server": server})
            status = admin_ok(root, 10, {"action": "mcp-auth-status", "serverId": server["id"]})
            assert not status["usableCredentials"] and status["sharedServerIds"] == [server["id"]]
            logout = {"action": "mcp-auth-logout", "serverId": server["id"]}
            admin_err(root, 10, dict(logout, expectedServerRevision="0" * 64))
            assert admin_ok(root, 10, dict(logout, expectedServerRevision=status["serverRevision"]))["loggedOut"]
            assert admin_ok(root, 17, {"action": "providers-inventory", "refresh": True})["observation"] == {"source": "refresh"}
            assert "expired" in admin_err(root, 1, {"action": "auth-read", "sessionId": str(uuid.uuid4()), "cursor": 0})
            with closing(c.ws()) as again:
                again.send_text({"type": "ping", "id": "reconnected"})
                while json.loads(again.recv_frame()[1])["type"] != "pong":
                    pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()
    for case in (editor_case, checkpoint_case, plugins_case, review_case, pull_case, queue_case, queued_steer_case, standalone_case):
        expected = case(args.rust)
        actual = case(args.blood)
        assert expected == actual, (case.__name__, expected, actual)
        print("OK", case.__name__)
