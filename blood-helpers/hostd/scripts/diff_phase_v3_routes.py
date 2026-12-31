#!/usr/bin/env python3
"""Compare the domain endpoints on two disposable, independently paired hosts."""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import subprocess
import tempfile
from contextlib import contextmanager, closing
from datetime import datetime
from pathlib import Path
from uuid import UUID

from diff_common import http_req, pair, start_hostd, stop_hostd
from diff_phase2a import open_ws, recv_event_type

ROOT = Path(__file__).resolve().parents[3]
IR = json.loads((ROOT / "protocol/remote/v3/generated/ir.json").read_text())
NIL = "00000000-0000-0000-0000-000000000000"
ROUTES = {r["id"]: r for r in IR["routes"] if re.match(
    r"^/api/(?:provider-usage$|automations$|schedules/|pr-watches/|profile/|memory/|experiments|host-update|browser/)", r["path"]
)}
VERSION = {"x-poracode-protocol-version": str(IR["protocolVersion"])}
COMMAND = {"x-poracode-command-id": "route-check-1"}
TASK = dict(name="Fixture", prompt="Check", agentKind="generic", config={"model": "m"},
            recurrence={"kind": "interval", "every": 30, "unit": "minutes"}, enabled=False)
SCOPE = dict(version=1, forge="gitlab", host="https://forge.invalid", repository="org/repo",
             account=dict(forge="gitlab", host="https://forge.invalid", login="tester"))
STATS = {"utcOffsetMinutes": 60, "window": "7d"}
BASE = {
    "provider-usage": None, "automations-snapshot": None, "schedule-run-inbox": None,
    "schedule-runs-read": None, "schedules-command": dict(kind="delete", id=NIL),
    "schedule-run-command": dict(kind="cancel", id=NIL),
    "pr-watch-check": dict(projectId="absent", prNumber=1),
    "pr-watch-agent-sync": dict(projectId="absent", agentKind="generic", config={"model": "m"}),
    "pr-watch-scoped-upsert": dict(projectId="absent", prNumber=1, headBranch="test",
                                   watchEnabled=False, autoMerge=False, reviewScope=SCOPE),
    "memory-catalog": dict(action="status"), "memory-sync": dict(entries=[], tombstones=[]),
    "profile-devices": None, "profile-identity": dict(name=" Test User ", handle="A-b", avatarColor="blue"),
    "profile-core-stats": STATS, "profile-token-stats": STATS,
    "host-update": None, "host-update-check": {}, "host-update-install": {},
    "browser-state": None, "browser-command": dict(kind="create-tab"),
    "experiment-state": None, "experiment-command": dict(kind="remove", revision="unknown", candidateDisposition="release"),
}
QUERIES = {"automations-snapshot": "?filter=unread&limit=3&search=hello", "schedule-run-inbox": "?filter=all",
           "schedule-runs-read": "?id=absent", "provider-usage": "?refresh=true&providerIds=ignored"}


@contextmanager
def host(binary, root, viewer=False, mode="cli"):
    env = {"HOME": str(root.parent), "USERPROFILE": str(root.parent), "USER": "Route Tester",
           "HOSTNAME": "fixture", "COMPUTERNAME": "fixture", "PORACODE_MOCK_AGENTS": "1"}
    proc, ready = start_hostd(binary, root, ["--host-mode", mode], env=env)
    try:
        addr = (ready["host"], ready["port"])
        if viewer:
            body = json.dumps(dict(grantType="pairing-token", credential=ready["pairingToken"],
                                   scopes=["session:read"])).encode()
            status, _, data = http_req(*addr, "POST", "/oauth/token", headers={"content-type": "application/json"}, body=body)
            assert status == 200, status
            auth = {"authorization": "Bearer " + json.loads(data)["accessToken"]}
        else:
            _, auth = pair(*addr, ready["pairingToken"])
        yield addr, auth
    finally:
        stop_hostd(proc)


def request(client, rid, body=None, *, auth=True, headers=VERSION, query=""):
    route = ROUTES[rid]
    addr, token = client
    path = route["path"].replace("{experimentId}", "example") + query
    hdr = {"content-type": "application/json", **(token if auth else {}), **headers}
    data = body if isinstance(body, bytes) else None if body is None else json.dumps(body).encode()
    status, _, raw = http_req(*addr, route["method"], path, headers=hdr, body=data)
    answer = json.loads(raw)
    if status >= 400:
        assert isinstance(answer["error"]["code"], str) and isinstance(answer["error"]["message"], str)
        assert answer["error"]["code"] != "not_found", (rid, status, answer)
    return status, answer


def normalize(value, ids, key=""):
    if isinstance(value, dict):
        return {k: normalize(v, ids, k) for k, v in value.items()}
    if isinstance(value, list):
        return [normalize(v, ids) for v in value]
    if key in ("generatedAt", "lastActiveAt", "createdAt", "updatedAt", "deletedAt", "firstSeenAt") and value is not None:
        if isinstance(value, str):
            assert datetime.fromisoformat(value).tzinfo is not None
        else:
            assert type(value) is int and value > 0
        return type(value).__name__
    if key in ("id", "currentDeviceId", "scheduleId") and isinstance(value, str):
        try:
            UUID(value)
            return ids.setdefault(value, f"uuid-{len(ids)}")
        except ValueError:
            pass
    return value


def validate_responses(samples):
    # Use the repository's Ajv against the generated remote contract, without
    # logging payloads or installing a Python schema validation dependency.
    js = """
const fs = require('node:fs')
const Ajv = require('ajv/dist/2020')
const routes = JSON.parse(fs.readFileSync('protocol/remote/v3/generated/ir.json')).routes
for (const [id, samples] of Object.entries(JSON.parse(fs.readFileSync(0)))) {
    const schema = routes.find(r => r.id === id).response.jsonSchema
    const validate = new Ajv({strict: false, validateFormats: false}).compile(schema)
    for (const sample of samples) if (!validate(sample)) {
        throw new Error(id + ' ' + JSON.stringify(validate.errors.slice(-3)))
    }
}
"""
    subprocess.run(["node", "-e", js], input=json.dumps(samples), text=True, cwd=ROOT, check=True)


def seed_existing_profile(root):
    # Stop the host before seeding. These are legacy rows, not parallel writes
    # to the live owner's database.
    stamp = "2026-01-02T03:04:05.000Z"
    with closing(sqlite3.connect(root / "state.sqlite")) as db, db:
        db.execute("INSERT OR REPLACE INTO app_state(key,value) VALUES ('shared-settings',?)",
                   (json.dumps({"memory": {"enabled": True, "syncEnabled": True}}),))
        db.execute("INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES (?,?,?,?,?)",
                   ("fixture", "Fixture", "posix", str(root / "project"), stamp))
        db.execute("""INSERT INTO pr_watches(project_id,pr_number,head_branch,watch_enabled,agent_kind,config,last_error)
                      VALUES ('fixture',7,'branch',0,'generic',?,'old')""",
                   (json.dumps({"model": "old", "runtimeVariant": "stable"}),))
        db.execute("""INSERT INTO scheduled_tasks(id,name,prompt,agent_kind,config,recurrence,enabled,created_at,updated_at)
                      VALUES (?,?,?,?,?,?,0,?,?)""",
                   (NIL, "Fixture", "private", "generic", '{"model":"m"}', json.dumps(TASK["recurrence"]), stamp, stamp))
        db.execute("""INSERT INTO scheduled_task_runs(id,schedule_id,thread_id,started_at,completed_at,status,unread)
                      VALUES (?,?,?,?,?,'succeeded',1)""", (NIL, NIL, NIL, stamp, stamp))
    cache = root / "cache"
    cache.mkdir(exist_ok=True)
    fixture = Path(__file__).resolve().parents[1] / "http_v3/providers/usage_cache_fixture.json"
    (cache / "usage-cache.json").write_bytes(fixture.read_bytes())


def exercise_routes(binary, base):
    assert set(BASE) == set(ROUTES) and len(ROUTES) == 22
    root = base / "profile.host-v1"
    base.mkdir()
    results, samples, ids = {}, {}, {NIL: NIL}
    with host(binary, root) as client:
        def check(name, rid, body=None, expected=None, **options):
            status, response = request(client, rid, body, **options)
            if expected is not None:
                assert status == expected, (name, status, response)
            if status < 300:
                samples.setdefault(rid, []).append(response)
            results[name] = (status, normalize(response, ids))
            return response

        for rid, body in BASE.items():
            query = QUERIES.get(rid, "")
            check(rid + "/anonymous", rid, body, 401, auth=False, query=query)
            check(rid + "/old", rid, body, headers={"x-poracode-protocol-version": "1"}, query=query)
            check(rid, rid, body, query=query)
            if ROUTES[rid]["request"].get("jsonSchema"):
                check(rid + "/bad", rid, {"invalid": True}, 400)
                check(rid + "/malformed", rid, b"{", 400)
        check("invalid UUID", "schedule-run-command", dict(kind="cancel", id="FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"), 400)
        check("no schedule", "schedule-runs-read", expected=400)
        check("missing run", "schedule-run-command", dict(kind="update-state", payload=dict(id=NIL, unread=False)))
        check("unknown experiment", "experiment-command", BASE["experiment-command"], headers={**VERSION, **COMMAND})
        identity = check("identity read", "profile-identity", expected=200)
        devices = check("devices persisted", "profile-devices", expected=200)
        assert identity["device"]["id"] == devices["currentDeviceId"] == devices["devices"][0]["id"]
        assert identity["identity"] == dict(name="Test User", handle="ab", avatarColor="blue", plan="Local")
        for rid in ("profile-core-stats", "profile-token-stats"):
            check(rid + "/other", rid, {**STATS, "deviceId": "other"}, 200)
        check("missing project", "memory-catalog", dict(action="list", projectId="unknown"), 404)
        entry = dict(scope="global", category="user", summary="Route test", body="Fixture", polarity="fact", pinned=True)
        check("save", "memory-catalog", dict(action="save", entry=entry), 200)
        listing = check("list", "memory-catalog", dict(action="list"), 200)["result"]
        entries = listing if isinstance(listing, list) else listing["entries"]
        assert len(entries) == 1
        check("delete", "memory-catalog", dict(action="delete", id=entries[0]["id"]), 200)
        check("deleted", "memory-catalog", dict(action="list"), 200)
        addr, auth = client
        with closing(open_ws(*addr, auth)[0]) as ws:
            for kind, task in (("create", TASK), ("update", {**TASK, "name": "Edited"}), ("delete", None)):
                payload = {"kind": kind}
                if kind != "create":
                    payload["id"] = schedule_id
                if task:
                    payload["task"] = task
                out = check(kind, "schedules-command", payload, 200)
                if kind == "create":
                    schedule_id = out["schedule"]["id"]
                    created = out["schedule"]["createdAt"]
                if task:
                    assert out["schedule"] == out["schedules"][0]
                    assert out["schedule"]["id"] == schedule_id
                    assert out["schedule"]["createdAt"] == created <= out["schedule"]["updatedAt"]
                    assert out["schedule"]["name"] == task["name"]
                else:
                    assert not out["schedules"]
                event = recv_event_type(ws, "schedule-upserted" if task else "schedule-deleted")["event"]
                assert event == {"type": "schedule-upserted" if task else "schedule-deleted", "scheduleId": schedule_id}, event
                results[kind + " event"] = normalize(event, ids)
        check("run missing", "schedules-command", dict(kind="run", id=NIL), 404)
    with host(binary, root, viewer=True) as viewer:
        for rid, body in BASE.items():
            if ROUTES[rid]["scopes"] != ["session:read"]:
                results[rid + "/viewer"] = request(viewer, rid, body)
                assert results[rid + "/viewer"][0] == 403, rid
        status, stats = request(viewer, "profile-core-stats", STATS)
        assert status == 200 and stats["identity"]["handle"] == "ab"
    seed_existing_profile(root)
    with host(binary, root) as client:
        cached = check("cache", "provider-usage", expected=200)
        assert len(cached["snapshots"]) == 1
        check("populated runs", "schedule-runs-read", expected=200, query="?id=" + NIL)
        check("inbox before", "schedule-run-inbox", expected=200, query="?filter=unread")
        change = dict(kind="update-state", payload=dict(id=NIL, unread=False))
        updated = check("mark read", "schedule-run-command", change, 200)
        assert updated["run"]["result"]["unread"] is False
        inbox = check("after read", "automations-snapshot", expected=200, query="?filter=unread")
        assert inbox["unreadCount"] == 0
        check("change watch agent", "pr-watch-agent-sync",
              {**BASE["pr-watch-agent-sync"], "projectId": "fixture"}, 200)
        check("check one", "pr-watch-check", dict(projectId="fixture", prNumber=7), 200)
        state = dict(entries=[], tombstones=[dict(id="gone", scope="global", projectId=None,
                                                 deletedAt="2026-06-01T12:00:00.000Z")])
        minimal = check("minimal", "memory-sync", state, 200, headers={**VERSION, "prefer": "return=minimal"})
        assert minimal["synced"] is True
        synced = check("synced", "memory-sync", BASE["memory-sync"], 200)
        assert any(t["id"] == "gone" for t in synced["state"]["tombstones"])
    with closing(sqlite3.connect(root / "state.sqlite")) as db:
        cfg, err = db.execute("SELECT config,last_error FROM pr_watches WHERE project_id='fixture' AND pr_number=7").fetchone()
        assert json.loads(cfg) == {"model": "m", "runtimeVariant": "stable"} and err is None
        assert db.execute("SELECT unread FROM scheduled_task_runs WHERE id=?", (NIL,)).fetchone() == (0,)
    with host(binary, base / "desktop.host-v1", mode="desktop") as client:
        for rid in ("host-update", "host-update-check", "host-update-install", "browser-state", "browser-command"):
            check("desktop/" + rid, rid, BASE[rid])
    validate_responses(samples)
    print(binary.name, "response schemas sampled", len(samples), "error-only routes", sorted(set(ROUTES) - set(samples)))
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, required=True)
    parser.add_argument("--blood", type=Path, required=True)
    args = parser.parse_args()
    scratch = ROOT / "tmp"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="v3-routes-", dir=scratch) as work:
        ref = exercise_routes(args.rust.resolve(), Path(work) / "rust")
        candidate = exercise_routes(args.blood.resolve(), Path(work) / "blood")
        differences = [k for k in ref if candidate.get(k) != ref[k]]
        for k in differences:
            print(k, str(ref[k])[:350], str(candidate.get(k))[:350])
        assert not differences, differences
        print(f"OK: {len(ROUTES)} routes, {len(ref)} comparisons, live Rust vs Blood")


if __name__ == "__main__":
    main()
