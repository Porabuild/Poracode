"""Loopback-only host-control and HTTP contract for plugin service accounts."""
import argparse
import base64
import json
import sys
from contextlib import closing
import secrets
import tempfile
import threading
import uuid
from http.server import HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

def fixture_agent():
    """A local ACP process for both the calling session and its auth operation."""
    import http.client

    def send(**fields):
        print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)

    def invoke(endpoint, operation, **args):
        url = urlsplit(endpoint["url"])
        assert url.scheme == "http" and url.hostname == "127.0.0.1"
        headers = {h["name"]: h["value"] for h in endpoint["headers"]}
        payload = dict(jsonrpc="2.0", method="tools/call", id=1, params=dict(
            name="poracode_run", arguments=dict(operation=operation, params=args)))
        with closing(http.client.HTTPConnection(url.hostname, url.port, timeout=5)) as conn:
            conn.request("POST", url.path, json.dumps(payload), {**headers, "Content-Type": "application/json"})
            result = json.loads(conn.getresponse().read())["result"]
            assert not result.get("isError"), result
            return json.loads(result["content"][0]["text"])

    verified = False
    for line in sys.stdin:
        item = json.loads(line)
        method = item.get("method")
        if method == "initialize":
            result = dict(protocolVersion=1, agentCapabilities={"mcpCapabilities": {"http": True}},
                          authMethods=[dict(id="web", name="Web")])
        elif method == "authenticate":
            assert item["params"]["methodId"] == "web"
            verified = True
            result = {}
        elif method == "session/new":
            if not verified:
                endpoint = next(s for s in item["params"]["mcpServers"] if s["name"] == "poracode")
                listed = invoke(endpoint, "manage_plugin_accounts", action="list", pluginName="demo")
                assert listed["accounts"][0]["status"] == "connected"
                logged = invoke(endpoint, "manage_provider_auth", action="sign_in", agentKind="acp-generic:fixture", methodId="web")
                assert logged == {"authenticated": True}
            result = dict(sessionId="demo")
        elif method == "session/prompt":
            send(method="session/update", params={"sessionId": "demo", "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "confirmed"},
            }})
            result = dict(stopReason="end_turn")
        else:
            continue
        send(id=item["id"], result=result)


def exercise(binary, home, issuer):
    from diff_common import http_req, start_hostd, stop_hostd
    from diff_integration_phase6_live import Client, expect_turn
    from diff_integration_workspace import procedure
    from diff_phase2d2b import admin_err, admin_ok

    root = home / "profile"
    folder = root / "plugins" / "demo" / ".agent-plugin"
    folder.mkdir(parents=True)
    (folder / "plugin.json").write_text(json.dumps({
        "name": "demo", "hooks": "unsupported",
        "mcpServers": {"docs": {"type": "http", "url": issuer.base + "/mcp"}},
    }), encoding="utf-8")
    env = {name: str(home) for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA")}
    env["PORACODE_SECRET_STORAGE_KEY"] = base64.b64encode(secrets.token_bytes(32)).decode()
    env["PATH"] = str(home)
    args = ["-I", "-B", str(Path(__file__).resolve()), "--fixture"]
    settings = root / "settings.json"
    settings.write_text(json.dumps({"$poracodeSettingsVersion": 5, "agentInstances": {
        "fixture": {"driver": "acp-generic", "enabled": True,
                    "config": {"binary": str(Path(sys.executable).absolute()), "args": args}},
    }}), encoding="utf-8")
    proc, ready = start_hostd(binary, root, ["--host-control"], env=env)
    try:
        client = Client(ready)
        plugins = procedure(client, "listPlugins", {})["plugins"]
        plugin = next(item for item in plugins if item["name"] == "demo")
        assert [d["target"] for d in plugin["diagnostics"]] == ["hooks"]
        assert plugin["mcpServers"][0]["entry"]["type"] == "streamable-http"
        target = dict(pluginName="demo", serverName="docs")
        listing = dict(action="plugin-accounts-list", pluginName="demo")
        assert admin_ok(root, 10, listing)["accounts"] == []
        operation = str(uuid.uuid4())
        start = admin_ok(root, 11, dict(action="plugin-account-start", operationId=operation,
                                        label="First", **target))
        assert start["authorization"]["status"] == "redirect"
        account = dict(target, accountId=start["target"]["accountId"])
        query = parse_qs(urlsplit(start["authorization"]["authorizationUrl"]).query)
        callback = urlsplit(query["redirect_uri"][0])
        assert callback.hostname == "127.0.0.1" and callback.path == "/callback"
        params = dict(code="example", state=query["state"][0], iss=issuer.base + "/")
        status, _, _ = http_req("127.0.0.1", callback.port, "GET", "/callback?" + urlencode(params))
        assert status == 200
        wait = dict(action="plugin-account-wait", operationId=operation, **account)
        assert admin_ok(root, 11, wait)["authorization"]["status"] == "authorized"
        selected = admin_ok(root, 10, dict(action="plugin-account-select", **account))
        assert selected["accounts"][0]["status"] == "connected"
        assert selected["accounts"][0]["selected"]
        assert "url" not in selected["accounts"][0]
        assert "only-in-fixture" not in (root / "mcp-oauth.json").read_text()
        assert "only-in-fixture" not in json.dumps(selected)
        repo = home / "repo"
        repo.mkdir()
        project = client.call("/api/projects/command", dict(kind="add-existing", path=str(repo), name="Demo"))["project"]
        tid = str(uuid.uuid4())
        with closing(client.ws()) as ws:
            client.call(f"/api/threads/{tid}/command", dict(
                kind="start", agentKind="acp-generic:fixture", presentationMode="gui", projectId=project["id"],
                worktreePath=str(repo), config={"model": "default"}, prompt="check", title="Account fixture"))
            expect_turn(ws, tid, "confirmed")
            client.call(f"/api/threads/{tid}/close", {})
        assert json.loads(settings.read_text())["agentInstances"]["fixture"]["authAcknowledged"]["native"]
        assert admin_ok(root, 10, dict(action="plugin-account-logout", **account))["accounts"][0]["status"] == "disconnected"
        operation = str(uuid.uuid4())
        cancel = dict(action="integration-auth-cancel", operationId=operation)
        assert admin_ok(root, 11, cancel)["cancelled"]
        admin_err(root, 11, dict(action="plugin-account-start", operationId=operation, label="Retry", **account))
        metadata = root / "plugin-accounts.json"
        previous = json.loads(metadata.read_text())
        previous["version"] = 2
        encoded = json.dumps(previous)
        metadata.write_text(encoded)
        admin_err(root, 10, listing)
        assert metadata.read_text() == encoded
    finally:
        stop_hostd(proc)


if __name__ == "__main__":
    if sys.argv[1:] == ["--fixture"]:
        fixture_agent()
        raise SystemExit(0)

    from diff_bridge_fixtures import Issuer

    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="poracode-plugin-owner-") as tmp, HTTPServer(("127.0.0.1", 0), Issuer) as server:
        server.base = f"http://127.0.0.1:{server.server_port}"
        serving = threading.Thread(target=server.serve_forever)
        serving.start()
        try:
            exercise(args.binary.resolve(), Path(tmp), server)
        finally:
            server.shutdown()
            serving.join()
    print("Plugin owner integration passed")
