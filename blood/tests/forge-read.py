#!/usr/bin/env python3
"""Offline, read-only forge CLI for an isolated review fixture."""
import json
from pathlib import Path
import sys

args = sys.argv[1:]
repo = "example/garden"
stamp = "2026-10-20T10:02:00Z"
url = f"https://github.com/{repo}"
file = {"path": "hello.txt", "additions": 2, "deletions": 1}
author = {"id": "person-1", "login": "alex", "name": "Alex"}
head = "0123456789abcdef0123456789abcdef01234567"
item = {
    "id": "Review1", "number": 7, "state": "OPEN", "headRefName": "garden-notes",
    "baseRefName": "master", "headRefOid": head,
    "isDraft": False, "isCrossRepository": False, "mergeStateStatus": "CLEAN",
    "mergeable": "MERGEABLE", "reviewDecision": "REVIEW_REQUIRED", "title": "Keep garden notes with the project",
    "updatedAt": stamp, "createdAt": stamp, "url": url + "/pull/7",
    "author": author, "additions": 2, "deletions": 1,
    "labels": [{"id": "L1", "name": "documentation", "color": "1785CB", "description": "Notes and docs"}],
    "statusCheckRollup": [{"__typename": "CheckRun", "name": "Preview", "status": "COMPLETED", "conclusion": "SUCCESS", "workflowName":"Check", "startedAt": stamp,"completedAt": stamp}],
    "reviewRequests": [{"__typename":"User","login":"alex","name":"Alex"}],
}
notes = [{"id":"Comment1","author":{"login":"viewer"},"body":"Please keep the current wording.","createdAt":stamp,"url":url+"/pull/7#issuecomment-1"}]
detail = {**item,"body":"Keep the **notes** next to the file when switching worktrees.","changedFiles":1,
          "files":[file],"reviews":[],"comments":notes,"commits":[],"assignees":[]}
diff = """diff --git a/hello.txt b/hello.txt
index 264abc1..efc6882 100644
--- a/hello.txt
+++ b/hello.txt
@@ -1 +1,2 @@
-fixture data
+Project notes
+Use the worktree selected in the draft.
"""
def reply(data):
    print(data if isinstance(data,str) else json.dumps(data))
    raise SystemExit(0)

def record(label):
    # No raw arguments, paths or environment values in logs.
    with (Path(__file__).parent / "calls").open("a") as out:
        print(label,file=out)
if args[:1]==["--version"]:
    reply("gh version 2.80.0")
if args[:2]==["api","graphql"] and any("mutation " in x for x in args):
    record("mutation-blocked")
    raise SystemExit(1)
if args[:2]==["auth","status"]:
    record("auth status")
    reply("github.com\n  ✓ Logged in to github.com account viewer (token)\n  - Active account: true\n")
if args[:2]==["auth","token"] and "--user" in args and args[args.index("--user")+1]=="viewer":
    record("test account")
    reply("offline-fixture-only")
if args[:2]==["api","user"]:
    record("account")
    reply("viewer" if "--jq" in args else {"login":"viewer"})
if args[:2]==["repo","view"]:
    record("repository")
    reply({"nameWithOwner":repo,"url":url,"viewerPermission":"READ","defaultBranchRef":{"name":"master"}})
if args[:2]==["pr","list"]:
    record("list")
    state=args[args.index("--state")+1] if "--state" in args else "open"
    reply([item] if state in ("open","all") else [])
if args[:2]==["pr","view"]:
    record("details")
    reply(detail)
if args[:2]==["pr","diff"]:
    record("patch")
    reply(diff)
if args[:2]==["api","graphql"]:
    if "--jq" in args:
        filter_arg=args[args.index("--jq")+1]
        if any("viewerViewedState" in value for value in args):
            record("viewed")
            reply({"id":item["id"], "files":[{"path":file["path"], "viewerViewedState":"UNVIEWED"}]})
        if ".files." in filter_arg:
            record("files")
            reply([file])
        record("threads")
        reply([])
    record("metadata")
    empty={"nodes":[],"pageInfo":{"hasNextPage":False}}
    reply({"data":{"repository":{"pullRequest":{"id":"Review1","timelineItems":empty,"reviews":empty,"reviewThreads":empty,
            "comments":empty,"reactionGroups":[],"files":{"nodes":[file],"pageInfo":{"hasNextPage":False}}},
            "pullRequests":{"nodes":[]},"labels":empty}}})
record("unsupported")
raise SystemExit(1)
