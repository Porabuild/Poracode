"""Wave 5F. Exercise the same disposable projects and real executors on both hosts."""
import argparse
import json
import time
from pathlib import Path

from diff_bridge_fixtures import agent_bridges, desktop_browser, oauth, restart_case, reviewed_forge
from diff_common import http_req
from diff_integration_phase6_live import host
from diff_phase_v3_routes import TASK, SCOPE


def task():
    return dict(TASK, agentKind="shell", config={"model": "shell"},
                automation=dict(version=1, action="shell", mode={"kind": "new-thread"},
                                maxRuntimeSeconds=60, maxIterations=None, stopOnError=False,
                                misfirePolicy="coalesce", retryPolicy={"kind": "none"},
                                completionPolicy={"kind": "none"}))


def schedule(c, project, cancel):
    definition = dict(task(), prompt="sleep 30" if cancel else "printf finished", projectId=project["id"])
    path = "/api/schedules/command"
    sid = c.call(path, dict(kind="create", task=definition))["schedule"]["id"]
    c.call(path, dict(kind="run", id=sid))
    runs = "/api/schedules/runs"
    deadline = time.monotonic() + 8
    while True:
        row, = c.call(runs + "?id=" + sid)["runs"]
        if row["status"] != "running" or cancel:
            break
        assert time.monotonic() < deadline, row
        time.sleep(.05)
    if cancel:
        assert row["status"] == "running", row
        cmd = dict(kind="cancel", id=row["id"])
        assert c.call(runs + "/command", cmd)["cancelled"]
        assert not c.call(runs + "/command", cmd)["cancelled"]
        row, = c.call(runs + "?id=" + sid)["runs"]
    assert row["status"] == ("cancelled" if cancel else "succeeded"), row
    return {k: row[k] for k in ("status", "trigger", "attempt", "iteration", "summary", "error")}, {k: v for k, v in row["result"].items() if k != "archivedAt"}



def experiment(c, pid, *, uncertain=False, keep=False):
    path = "/api/experiments/example/command"
    candidates, threads = [], []
    for i in range(2):
        fields = dict(threadId=f"candidate-{i}", agentKind="generic", worktreeBranch=f"fix-{i}")
        candidates.append(dict(**fields, worktreeOwnerToken=f"owner-{i}", worktreeState="pending"))
        threads.append(dict(**fields, projectId=pid, title=f"Test {i}", config={"model": "m"}))
    stamp = "2026-03-01T10:00:00.000Z"
    record = dict(id="example", projectId=pid, title="Example", prompt="private", baseBranch="main",
                  baseCommit="a" * 40, candidates=candidates, status="running", createdAt=stamp, updatedAt=stamp)
    created = c.call(path, dict(kind="create", record=record, threads=threads))
    if keep:
        return True
    delete = dict(kind="remove", revision=created["revision"], candidateDisposition="delete")
    if uncertain:
        assert c.call(path, delete, 409)["error"]["code"] == "candidate_retirement_unconfirmed"
        return False
    removed = c.call(path, delete)
    assert removed["ok"] and not c.call("/api/experiments")["experiments"]
    return removed["ok"]


def mcp(c, pid, root):
    import sys
    server = root.parent / "probe.py"
    server.write_text("""import json,sys
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg: continue
    result={'protocolVersion':msg.get('params',{}).get('protocolVersion','2025-06-18'),
            'capabilities':{'tools':{}},'serverInfo':{'name':'fixture','version':'1'}}
    if msg['method']=='tools/list': result={'tools':[{'name':'echo','inputSchema':{'type':'object'}}]}
    print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':result}),flush=True)
""")
    scope = dict(kind="project", projectId=pid)
    op = "/api/settings/mcp-servers/operation"
    server = dict(id="mcp1", name="fixture", enabled=True,
                  transport=dict(type="stdio", command=sys.executable, args=[str(server)]))
    c.call("/api/projects/command", dict(kind="update", projectId=pid, patch={"mcpServers": [server]}))
    rows = {}
    for kind in ("oauth-status", "oauth-begin", "probe"):
        body = dict(scope=scope, kind=kind)
        if kind != "oauth-status":
            body["serverId"] = server["id"]
        result = c.call(op, body)
        if kind == "probe":
            probe = result["result"]
            assert probe.get("serverInfo", {}).get("name") == "fixture", result
            probe.pop("latencyMs", None)
            probe.pop("durationMs", None)
        rows[kind] = result
    rows["missing"] = c.call(op, dict(kind="probe", serverId="absent", scope=scope), 404)
    rows["wait"] = c.call(op, dict(kind="oauth-wait", scope=scope, flowId="absent"), 502)
    return rows


def exercise(binary, *, strict=False):
    relay = binary.resolve().with_name("poracode-mcp-relay")
    env = {"PORACODE_MCP_RELAY_BIN": str(relay)}
    with host(binary, extra_env=env) as (c, project, root):
        out = {}
        for cancel in [False, True]:
            out["cancel" if cancel else "run"] = schedule(c, project, cancel)
        pid = project["id"]
        from bridge_regressions import manual_retry
        out["manual-rerun"] = manual_retry(c, project, task())
        out["retirement"] = experiment(c, pid)
        out.update(mcp(c, pid, root))
        out["oauth"] = oauth(c, pid, root)
        out["check"] = c.call("/api/pr-watches/check", dict(projectId=pid, prNumber=7))
        source = dict(projectId=pid, prNumber=7, headBranch="main", watchEnabled=False,
                      autoMerge=False, reviewScope=SCOPE)
        out["source"] = c.call("/api/pr-watches/scoped", source, 400)
        for path, body in [("/api/browser/command", dict(kind="create-tab")), ("/api/host-update", None)]:
            status, _, data = http_req(c.host, c.port, "GET" if body is None else "POST", path,
                                       headers=c.headers, body=None if body is None else json.dumps(body).encode())
            assert status == 503, (path, status, data)
            out[path] = status, data
        out["usage"] = c.call("/api/provider-usage?refresh=true")
        plan = c.call("/api/thread-transfers/command", dict(kind="plan", projectId=pid, repoIdentities=[]))
        assert plan["selectedProjectId"] == pid and plan["projects"][0]["git"] and plan["haves"], plan
        out["plan"] = plan["kind"], len(plan["haves"])
    out.update(restart_case(binary, task(), strict=strict))
    out["git-transfer"] = restart_case(binary, task(), git=True, strict=strict)["transfer"]
    out["attached-browser"] = desktop_browser(binary, strict=strict)
    out["reviewed-source"] = reviewed_forge(binary, strict=strict)
    out.update(agent_bridges(binary, strict=strict))
    if strict:
        from bridge_regressions import additional_checks
        additional_checks(binary, task())
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ["rust", "blood"]:
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    reference = exercise(args.rust)
    actual = exercise(args.blood, strict=True)
    assert actual.keys() == reference.keys()
    for name in actual:
        assert actual[name] == reference[name], (name, actual[name], reference[name])
    print(f"OK: {len(actual)} live bridge comparisons")
