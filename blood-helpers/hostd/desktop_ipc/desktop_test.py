"""Desktop v19 regression with isolated storage, a disposable TLS pin and no real providers."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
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
            if attempt:
                # The first owner is stopped. Seed an isolated writer failure
                # after SKILL.md creation, then reopen with the second owner.
                with closing(sqlite3.connect(root / "state.sqlite")) as db:
                    db.executescript("""
                        INSERT INTO memory_skill_suggestions
                            (id, name, description, body, scope, availability, why, status, created_at, updated_at)
                        VALUES ('rollback', 'rollback', 'description', 'body', 'global', 'poracode', 'why',
                                'suggested', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
                        CREATE TRIGGER reject_decision BEFORE UPDATE ON memory_skill_suggestions
                        BEGIN SELECT RAISE(FAIL, 'test refusal'); END;
                    """)
            process, ready = start_hostd(binary, root, ["--desktop-ipc", "--tls-cert", str(cert), "--tls-key", str(key)])
            try:
                ipc = ready["desktopIpc"]
                with socket.create_connection(("127.0.0.1", ipc["port"]), timeout=8) as control:
                    assert ipc_recv(control)["role"] == "supervisor"
                    ipc_send(control, dict(kind="hello", protocolVersion=1, role="main", token=ipc["token"]))

                    def invoke(command, payload, *, refused=False):
                        ipc_send(control, dict(id="case", version=19, operation=command, payload=payload))
                        while True:
                            result = ipc_recv(control)
                            if result["kind"] == "reply":
                                if refused:
                                    assert not result["ok"], result
                                    return result["error"]
                                assert result["ok"], result.get("error")
                                return result["data"]

                    def service(procedure, **body):
                        return invoke("call-service", dict(name=procedure, payload=body))

                    def memory(action, **body):
                        return invoke("call-database", dict(name="memoryCommand", payload=dict(action=action, **body)))

                    invoke("initialize", dict(baseDir=str(root), dbPath=str(root / "state.sqlite"), desktop=dict(channel="nightly", devServerUrl="   ")))
                    def request(method, path, headers=None, body=None):
                        peer = http.client.HTTPSConnection("127.0.0.1", ready["port"], timeout=8, context=ssl.create_default_context(cafile=str(cert)))
                        try:
                            peer.request(method, path, body=body, headers=headers or {})
                            response = peer.getresponse()
                            return response.status, json.loads(response.read())
                        finally:
                            peer.close()

                    if attempt == 0:
                        # No snapshot or versioned transaction has observed this owner yet.
                        service("settingsTransactionMutate", patch={"confirmThreadDelete": True})
                        subject = '["field","confirmThreadDelete"]'
                        first = service("settingsTransactionSnapshot")
                        assert first["counters"][subject] == 1, first["counters"][subject]
                        # Capture an intervening ordinary write even when a legacy
                        # patch restores the last observed value.
                        service("setSharedSettings", settings=dict(first["settings"], confirmThreadDelete=False))
                        service("settingsTransactionMutate", patch={"confirmThreadDelete": True})
                        assert service("settingsTransactionSnapshot")["counters"][subject] == 3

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
                        consent = dict(productAnalytics=True, crashReports=False, nativeCrashDumps=True)
                        expected = dict(consent, nativeCrashDumps=False, consentDecided=False)
                        privacy = dict(subject=dict(kind="field", field="privacy"), operation="set",
                                       value=consent, expectedRevision="missing")
                        changed = service("settingsTransactionMutate", authorityId=before["authorityId"], version=1, edits=[privacy])
                        assert changed["changes"][0]["value"] == expected
                        for bad in (None, False, {"unknown": True}, {"productAnalytics": "yes"}):
                            invoke("call-service", dict(name="settingsTransactionMutate", payload={"patch": {"privacy": bad}}), refused=True)
                        legacy = service("settingsTransactionMutate", patch={"privacy": consent})
                        assert legacy["settings"]["privacy"] == expected
                        config = dict(subject=dict(kind="entry", field="providerConfigs", key="example"),
                                      value=dict(theme="dark", password="forbidden"), operation="set", expectedRevision="missing")
                        saved = service("settingsTransactionMutate", authorityId=before["authorityId"], version=1, edits=[config])
                        assert saved["changes"][0]["value"] == {"theme": "dark"}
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
                    pairing = service("refreshRemoteAccessPairing")
                    assert isinstance(pairing["sessions"], list)
                    link = pairing["pairingUrl"]
                    assert link.startswith("https://app-nightly.poracode.com/") and link.endswith("fp=sha256:" + fingerprint)
                    assert service("getRemoteAccessPairing")["status"] == "ready"
                    if attempt:
                        disabled = service("setRemoteAccessEnabled", enabled=False)
                        assert disabled["status"] == "disabled" and not disabled.get("pairingUrl")
                        refresh = service("refreshRemoteAccessPairing")
                        assert refresh["pairingUrl"] is None and refresh["pairingExpiresAt"] is None
                        invoke("call-database", dict(name="memoryCommand", payload=dict(action="suggestion", id="rollback",
                                                                                     decision="approve")), refused=True)
                        assert (root / "skills" / "rollback").is_dir()
                        assert not (root / "skills" / "rollback" / "SKILL.md").exists()
                        assert memory("suggestions")[0]["status"] == "suggested"
                    invoke("dispose", {})
            finally:
                stop_hostd(process)


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
