"""Remote-v3 history schema and owner contention checks with isolated profiles."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import argparse
import json
from pathlib import Path
import statistics
import tempfile
import subprocess
import time
import uuid

from diff_common import ROOT, http_req, start_hostd, stop_hostd
from diff_integration_phase6_live import Client, host


def imported(c, project, root, size):
    fixture = json.loads((Path(__file__).resolve().parents[1] / "http_v3/providers/session_fixture.json").read_text())
    path = root.parent / fixture["folder"] / "local" / "example.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(dict(type="user" if i % 2 == 0 else "assistant",
                                           message={"content": f"message {i} 🌍"})) + "\n" for i in range(size)))
    api = f"/api/threads/{uuid.uuid4()}"
    command = dict(kind="import-session", agentKind=fixture["import"], title="Saved", projectId=project["id"],
                   model="example", path=str(path), providerSessionId="example")
    return api, command


def perf(binary, *, assert_targets=False):
    with host(binary) as (c, project, root), closing(c.ws()) as ws:
        delays = []
        for i in range(21):
            start = time.perf_counter()
            c.call("/api/projects/command", dict(kind="update", projectId=project["id"], patch={"name": f"Demo {i}"}))
            while True:
                frame = json.loads(ws.recv_frame()[1])
                if frame.get("event", frame).get("type") == "remote-projects-changed":
                    break
            delays.append((time.perf_counter() - start) * 1000)
        print(binary.name, "project update to WS median ms", round(statistics.median(delays[1:]), 3), flush=True)
        api, body = imported(c, project, root, 2000)
        reads = []
        with ThreadPoolExecutor(1) as pool:
            start = time.perf_counter()
            result = pool.submit(c.call, api + "/command", body)
            while not result.done():
                before = time.perf_counter()
                c.call("/api/projects?reads=bounded-v1")
                reads.append((time.perf_counter() - before) * 1000)
                time.sleep(.002)
            result.result()
        print(binary.name, "import ms", round((time.perf_counter() - start) * 1000, 3),
              "reads", len(reads), "max ms", round(max(reads), 3), flush=True)
        if assert_targets:
            assert statistics.median(delays[1:]) < 5, delays
            assert len(reads) >= 5 and max(reads) < 10, reads
        page = c.call(api + "/history")
        assert len(page["runtimeItems"]) == 2000, len(page["runtimeItems"])


def history(binary, *, rust_reference=False):
    with host(binary) as (c, project, root):
        assert any(p["id"] == "__lightcode_home__" for p in c.call("/api/projects?reads=bounded-v1")["projects"])
        api, body = imported(c, project, root, 30)
        c.call(api + "/command", body)
        path = api + "/history?runtimePage=1&notices=v1"
        bounded = path + "&reads=bounded-v1&projection=details-v1&deferBodies=file_change&historyCache=v1&targetTimelineEntryCount=10"
        def conditional(route):
            status, headers, raw = http_req(c.host, c.port, "GET", route, headers=c.headers)
            assert status == 200 and headers.get("etag"), (route, status)
            time.sleep(.015)  # Ensure the second request cannot reuse the same clock tick.
            request = {**c.headers, "If-None-Match": headers["etag"]}
            status, again, data = http_req(c.host, c.port, "GET", route, headers=request)
            assert status == 304 and data == b"" and again.get("etag") == headers["etag"], (route, status)
            return json.loads(raw)

        plain, page = conditional(path), conditional(bounded)
        assert page["historyProjection"] == "details-v1" and page["reads"] == "bounded-v1"
        assert not page["historyCache"]["unchanged"]
        assert [i["id"] for i in plain["runtimeItems"][-len(page["runtimeItems"]):]] == [i["id"] for i in page["runtimeItems"]]
        for field in ("beforePosition", "beforeSeq"):
            error = c.call(api + "/history/items?reads=bounded-v1&limit=5&" + field + "=-5", expected=400)
            # Rust validates the legacy alias inside the writer. Blood rejects
            # both spellings at the public route with the more specific code.
            expected = "error" if rust_reference and field == "beforeSeq" else "invalid_request"
            assert error["error"]["code"] == expected, error
        assert plain["thread"]["id"] == page["thread"]["id"] == api.split("/")[-1]
        assert page["runtimeNextCursor"] is not None
        older = c.call(api + "/history/items?reads=bounded-v1&limit=5&beforePosition=" + str(page["runtimeNextCursor"]))
        assert len(older["items"]) == 5
        assert not {i["id"] for i in older["items"]}.intersection(i["id"] for i in page["runtimeItems"])
        assert c.call(api + "/turns?reads=bounded-v1&limit=2")["reads"] == "bounded-v1"
        c.call(api + "/turns?reads=bounded-v1&cursor=invalid", expected=400)
        assert page["runtimeItems"][-1]["id"] == plain["runtimeItems"][-1]["id"]
        assert not {"projectedDesc", "keptMeta", "turnsMeta", "latestGoal", "runtimePage"}.intersection(plain.keys() | page.keys())
        cached = conditional(bounded + "&historyRevision=" + page["historyCache"]["revision"])
        assert cached["historyCache"]["unchanged"] and cached["runtimeItems"] == []
        c.call(path + "&reads=invalid", expected=400)
        c.call(bounded + "&maxBytes=100", expected=(422, 503))
        subprocess.run(["bun", "-e", """
            import {remoteThreadSnapshotSchema} from './src/shared/remote/protocol';
            import {boundedThreadSnapshotSchema} from './src/shared/remote/historyReadSchemas';
            const [plain, bounded, cached] = JSON.parse(await Bun.stdin.text());
            import Ajv from 'ajv/dist/2020';
            const {routes} = await Bun.file('protocol/remote/v3/generated/ir.json').json();
            const schema = routes.find(route => route.id === 'thread-history').response.jsonSchema;
            const validate = new Ajv({strict:false,validateFormats:false}).compile(schema);
            for (const body of [plain, bounded, cached]) {
                if (!validate(body)) throw new Error(JSON.stringify(validate.errors));
            }
            remoteThreadSnapshotSchema.parse(plain);
            boundedThreadSnapshotSchema.parse(bounded);
            boundedThreadSnapshotSchema.parse(cached);
        """], cwd=ROOT, input=json.dumps([plain, page, cached]), text=True, check=True)
        print(binary.name, "history schemas and cache OK")


def upgrade(previous, binary):
    with tempfile.TemporaryDirectory(prefix="history-upgrade-") as home:
        root = Path(home) / "profile"
        root.mkdir()
        for exe in (previous, binary):
            proc, ready = start_hostd(exe.resolve(), root, env={"HOME": home, "PATH": "/usr/bin:/bin"})
            try:
                c = Client(ready)
                if exe == previous:
                    api, body = imported(c, {"id": "__lightcode_home__"}, root, 6)
                    c.call(api + "/command", body)
                    original = c.call(api + "/history")["runtimeItems"]
                else:
                    restored = c.call(api + "/history?reads=bounded-v1")
                    assert restored["thread"]["id"] == api.split("/")[-1]
                    assert [i["id"] for i in restored["runtimeItems"]] == [i["id"] for i in original]
            finally:
                stop_hostd(proc)
    print("pre-upgrade history retained")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binaries", type=Path, nargs="+")
    parser.add_argument("--perf", action="store_true")
    parser.add_argument("--assert-targets", action="store_true", help="Require median WS <5 ms and peak concurrent reads <10 ms")
    parser.add_argument("--previous", type=Path)
    parser.add_argument("--rust-reference", type=Path, help="Also test the Rust writer’s legacy cursor error code")
    args = parser.parse_args()
    if args.rust_reference:
        history(args.rust_reference, rust_reference=True)
    for binary in args.binaries:
        if args.perf or args.assert_targets:
            perf(binary, assert_targets=args.assert_targets)
        else:
            history(binary)
        if args.previous:
            upgrade(args.previous, binary)
