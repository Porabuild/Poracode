"""Desktop v19 regression with isolated storage, a disposable TLS pin and no real providers."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import ssl
import socket
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from diff_common import ipc_recv, ipc_send, make_self_signed_cert, start_hostd, stop_hostd


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix="poracode-desktop-") as directory:
        base = Path(directory)
        root = base / "state"
        cert, key, fingerprint = make_self_signed_cert(base)
        for attempt in range(2):
            process, ready = start_hostd(binary, root, ["--desktop-ipc", "--tls-cert", str(cert), "--tls-key", str(key)])
            try:
                ipc = ready["desktopIpc"]
                with socket.create_connection(("127.0.0.1", ipc["port"]), timeout=8) as control:
                    assert ipc_recv(control)["role"] == "supervisor"
                    ipc_send(control, dict(kind="hello", protocolVersion=1, role="main", token=ipc["token"]))

                    def invoke(command, payload):
                        ipc_send(control, dict(id="case", version=19, operation=command, payload=payload))
                        while True:
                            result = ipc_recv(control)
                            if result["kind"] == "reply":
                                assert result["ok"], result.get("error")
                                return result["data"]

                    def service(procedure, **body):
                        return invoke("call-service", dict(name=procedure, payload=body))

                    def memory(action, **body):
                        return invoke("call-database", dict(name="memoryCommand", payload=dict(action=action, **body)))

                    invoke("initialize", dict(baseDir=str(root), dbPath=str(root / "state.sqlite"), desktop=dict(channel="nightly")))
                    def request(method, path, headers=None, body=None):
                        peer = http.client.HTTPSConnection("127.0.0.1", ready["port"], timeout=8, context=ssl.create_default_context(cafile=str(cert)))
                        try:
                            peer.request(method, path, body=body, headers=headers or {})
                            response = peer.getresponse()
                            return response.status, json.loads(response.read())
                        finally:
                            peer.close()

                    if attempt == 0:
                        status, metrics = request("GET", "/metrics")
                        assert status == 200 and metrics["process"]["rssBytes"] > 0
                        protocol = str(metrics["helpers"]["hostd"]["remoteProtocolVersion"])
                        status, auth = request("POST", "/oauth/token", {"content-type": "application/json"},
                                               json.dumps({"grantType": "pairing-token", "credential": ready["pairingToken"]}))
                        assert status == 200, status
                        headers = {"authorization": "Bearer " + auth["accessToken"], "x-poracode-protocol-version": protocol}
                        assert request("POST", "/api/host-update/install", headers)[0] == 409
                        with ThreadPoolExecutor(max_workers=1) as pool:
                            for action, operation in [("check", "check-for-update"), ("install", "install-update")]:
                                if action == "install":
                                    service("updateStatusChanged", status={"type": "downloaded"})
                                future = pool.submit(request, "POST", "/api/host-update/" + action, headers)
                                while True:
                                    message = ipc_recv(control)
                                    if message["kind"] == "native-request":
                                        break
                                assert message["request"]["operation"] == operation
                                invoke("resolve-native-request", dict(requestId=message["id"], ok=True, data={"type": "checking"}))
                                status, data = future.result()
                                if action == "check":
                                    assert status == 200 and data["status"]["type"] == "checking"
                                else:
                                    assert status == 202

                        before = service("settingsTransactionSnapshot")
                        edit = dict(subject=dict(kind="field", field="codeWordWrap"), operation="set", value=True, expectedRevision="missing")
                        mutation = dict(authorityId=before["authorityId"], version=1, edits=[edit])
                        assert service("settingsTransactionMutate", **mutation)["status"] == "committed"
                        assert service("settingsTransactionMutate", **mutation)["status"] == "conflict"
                        assert service("settingsTransactionSnapshot")["counters"]['["field","codeWordWrap"]'] == 1
                        task = dict(name="Scheduled", prompt="Test", agentKind="generic", enabled=False,
                                    config={"model": "m"}, recurrence=dict(kind="interval", every=30, unit="minutes"))
                        created = service("createSchedule", **task)
                        task["name"] = "Updated"
                        assert service("updateSchedule", id=created["id"], task=task)["name"] == "Updated"
                        assert service("deleteSchedule", id=created["id"]) is None
                        entry = memory("save", entry=dict(scope="global", category="preference", summary="Use short names",
                                                          body="Use short names", polarity="fact", pinned=False))
                        assert memory("list")[0]["id"] == entry["id"]
                        assert memory("delete", id=entry["id"])["ok"]
                        assert memory("suggestion", id="absent", decision="dismiss") == {"ok": False}
                        assert memory("dream") is not None
                        service("setRemoteAccessLanEnabled", enabled=False)
                        service("setRemoteAccessEnabled", enabled=True)
                    snapshot = service("settingsTransactionSnapshot")
                    assert snapshot["settings"]["remoteAccessEnabled"] and not snapshot["settings"]["remoteAccessLanAllowed"]
                    assert snapshot["settings"]["codeWordWrap"]
                    link = service("refreshRemoteAccessPairing")["pairingUrl"]
                    assert link.startswith("https://app-nightly.poracode.com/") and link.endswith("fp=sha256:" + fingerprint)
                    assert service("getRemoteAccessPairing")["status"] == "ready"
                    if attempt:
                        disabled = service("setRemoteAccessEnabled", enabled=False)
                        assert disabled["status"] == "disabled" and not disabled.get("pairingUrl")
                    invoke("dispose", {})
            finally:
                stop_hostd(process)


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
