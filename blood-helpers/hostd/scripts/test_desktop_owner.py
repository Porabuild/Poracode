"""Run against the actual hostd executable, with a disposable profile only."""
import base64
import contextlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import unittest

from diff_common import ipc_recv, ipc_send, read_line_with_timeout


class DesktopOwner(unittest.TestCase):
    def start(self, *args, stack=None):
        process = subprocess.Popen([self.binary, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   env=self.env)
        if stack is not None:
            stack.callback(self.kill_quiet, process)
        else:
            self.addCleanup(self.stop, process)
        return process

    def kill_quiet(self, process):
        if process.stdout.closed:
            return
        try:
            process.stdin.close()
        except OSError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        finally:
            process.stdout.close()

    def stop(self, process):
        if process.stdout.closed:
            return
        process.stdin.close()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            self.fail("host did not exit on EOF")
        finally:
            process.stdout.close()

    def read(self, process):
        line = read_line_with_timeout(process.stdout, 10)
        self.assertTrue(line, "host exited before handshake")
        return json.loads(line)

    def recv_reply(self, channel, request_id, events):
        for _ in range(32):
            try:
                frame = ipc_recv(channel)
            except (EOFError, socket.timeout) as error:
                self.fail(f"waiting for reply to {request_id!r}: {error}")
            if frame.get("kind") == "native-event":
                events.append(frame["event"])
                continue
            self.assertEqual((frame.get("kind"), frame.get("replyTo")), ("reply", request_id))
            return frame
        self.fail(f"no reply to {request_id!r} within 32 frames")

    def registry_info(self):
        registry = (Path(__file__).resolve().parents[3] / "blood/packages/shell_desktop/registry.blood").read_text()
        schema = re.search(r"SCHEMA: u64 = (\d+)", registry)[1]
        digest = re.search(r'REGISTRY_DIGEST: str = "([0-9a-f]+)"', registry)[1]
        return schema, digest

    def bootstrap_owner(self, base, extra_env=None, stack=None):
        self.binary = os.environ["PORACODE_HOSTD_BIN"]
        self.base = base
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("PORACODE_")}
        self.env.update(PORACODE_BASE_DIR=base, PORACODE_TELEMETRY_ENABLED="0")
        if extra_env:
            self.env.update(extra_env)
        root = Path(base + ".host-v1")
        schema, digest = self.registry_info()
        owner_args = ["--own-desktop-v2", root, schema, digest]
        owner = self.start(*owner_args, stack=stack)
        generation = self.read(owner)["generation"]
        return root, schema, owner_args, owner, generation

    def prepare_delegated_root(self, base, root, generation):
        root.mkdir()
        (root / "host-root.json").write_text(json.dumps(dict(
            layoutVersion=1, profileNamespace=base, dataRoot=str(root),
            createdAt="2026-01-01T00:00:00.000Z", source=dict(kind="empty", activation="ready"))))
        record = Path(base + ".host-owner.json")
        record.write_text(json.dumps(dict(
            formatVersion=1, profileNamespace=base, dataRoot=str(root), generation=generation,
            kind="desktop", phase="preparing", pid=os.getpid())))
        self.env["PORACODE_SECRET_STORAGE_KEY"] = base64.b64encode(os.urandom(32)).decode()
        command = [
            "--desktop-ipc", "--delegated-owner", "--root", root,
            "--profile-namespace", base, "--owner-generation", generation,
            "--data-fence", base + ".host-data.sqlite", "--exit-on-stdin-eof",
        ]
        return record, command

    def make_init_payload(self, base, root, generation):
        grant = dict(version=1, profileNamespace=base, ownerGeneration=generation)
        desktop = dict(localControl=grant, dataFencePath=base + ".host-data.sqlite",
                       environmentAssets=dict(agentPluginsDir=str(root / "plugins")))
        supervisor = dict(
            supervisorPath=str(root / "libexec/supervisor.cjs"),
            wslHelpersDir=str(root / "wsl"),
            secretStorageKey=base64.b64encode(os.urandom(32)).decode(),
        )
        return dict(baseDir=str(root), dbPath=str(root / "state.sqlite"), desktop=desktop, supervisor=supervisor)

    def test_delegation(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = str(Path(temp.name).resolve() / "desktop")
        root, schema, args, owner, generation = self.bootstrap_owner(base)
        self.assertFalse(root.exists())
        self.assertEqual(self.read(self.start(*args))["code"], "owner-busy")
        record, command = self.prepare_delegated_root(base, root, generation)
        host = self.start(*command)
        ready = self.read(host)
        self.assertEqual(ready["ownerGeneration"], generation)
        self.assertEqual(ready["schemaVersion"], int(schema))
        self.assertEqual(ready["desktopIpc"]["transport"], "tcp")
        competing = self.start(*command)
        self.assertNotEqual(competing.wait(timeout=5), 0)
        self.assertIsNone(host.poll())
        ipc = ready["desktopIpc"]
        with socket.create_connection(("127.0.0.1", ipc["port"]), timeout=5) as channel:
            ipc_send(channel, dict(kind="hello", role="host", protocolVersion=1, token=ipc["token"]))
            self.assertEqual(ipc_recv(channel)["role"], "supervisor")
            init = self.make_init_payload(base, root, generation)
            invalid = dict(init, supervisor=dict(init["supervisor"], secretStorageKey="invalid"))
            events = []
            ipc_send(channel, dict(version=19, operation="initialize", id="bad", payload=invalid))
            self.assertFalse(self.recv_reply(channel, "bad", events)["ok"])
            ipc_send(channel, dict(version=19, operation="initialize", id="1", payload=init))
            reply = self.recv_reply(channel, "1", events)
            self.assertTrue(reply["ok"], reply.get("error"))
            self.assertEqual(reply["data"]["localControl"]["ownerGeneration"], generation)
            for name in ("getManagedLoopbackBootstrap", "settingsTransactionSnapshot"):
                ipc_send(channel, dict(version=19, operation="call-service", id=name, payload=dict(name=name, payload={})))
                response = self.recv_reply(channel, name, events)
                self.assertTrue(response["ok"], response.get("error"))
                self.assertIn("settings" if name == "settingsTransactionSnapshot" else "pairingUrl", response["data"])
            secret = dict(agentKind="custom-agent", key="sdkApiKey", value="disposable-value")
            ipc_send(channel, dict(version=19, operation="call-service", id="secret",
                                   payload=dict(name="setAgentSecretSetting", payload=secret)))
            reply = self.recv_reply(channel, "secret", events)
            self.assertTrue(reply["ok"], reply.get("error"))
            self.assertTrue(reply["data"]["storedValue"])
            self.assertNotIn(secret["value"], reply["data"]["storedValue"])
            sealed = reply["data"]["storedValue"]
            for request_id, settings in (("save-light", dict(themeMode="light")),
                                         ("save-dark", dict(settings=dict(themeMode="dark")))):
                ipc_send(channel, dict(version=19, operation="call-service", id=request_id,
                                       payload=dict(name="setSharedSettings", payload=settings)))
                reply = self.recv_reply(channel, request_id, events)
                self.assertTrue(reply["ok"], reply.get("error"))
                self.assertEqual(reply["data"]["themeMode"], settings.get("settings", settings)["themeMode"])
                self.assertTrue(reply["data"]["agentSettings"]["custom-agent"]["sdkApiKey"] == sealed)
            ipc_send(channel, dict(version=19, operation="dispose", id="4", payload={}))
            self.assertTrue(self.recv_reply(channel, "4", events)["ok"])
            # v19 maps settings-changed and settings-updated to shared-settings-changed.
            updates = [event for event in events if event["type"] == "shared-settings-changed"]
            self.assertEqual(len(updates), 3)  # Secret write and both theme saves.
        self.stop(host)
        self.assertEqual(host.returncode, 0)
        self.assertEqual(json.loads(record.read_text())["generation"], generation)
        self.assertEqual(self.read(self.start(*args))["code"], "owner-busy")
        restarted = self.start(*command)
        self.assertGreater(self.read(restarted)["custody"]["fencingEpoch"], ready["custody"]["fencingEpoch"])
        self.stop(owner)
        self.assertEqual(self.read(self.start(*args))["code"], "data-busy")
        self.stop(restarted)
        self.assertNotEqual(self.read(self.start(*args))["generation"], generation)
        self.assertNotEqual(self.start(*command).wait(timeout=5), 0)
        self.assertFalse((root / "secret-key.headless").exists())

    def test_constrained_thread_pool_no_starvation(self):
        # Regression test: hostd forks 7+ background loops before action_worker.
        # Under constrained PoolTasks width (BLOOD_THREADS=1/2), idle daemons
        # must lend their carrier slots so handshake, worker-dispatched RPCs
        # (getManagedLoopbackBootstrap), and stdin-EOF shutdown never starve.
        for width in ("1", "2"):
            with self.subTest(blood_threads=width), contextlib.ExitStack() as stack:
                tmp = stack.enter_context(tempfile.TemporaryDirectory())
                base = str(Path(tmp).resolve() / "desktop")
                root, _, _, owner, generation = self.bootstrap_owner(base, {"BLOOD_THREADS": width}, stack=stack)
                _, command = self.prepare_delegated_root(base, root, generation)
                host = self.start(*command, stack=stack)
                ready = self.read(host)
                ipc = ready["desktopIpc"]
                with socket.create_connection(("127.0.0.1", ipc["port"]), timeout=5) as channel:
                    ipc_send(channel, dict(kind="hello", role="host", protocolVersion=1, token=ipc["token"]))
                    self.assertEqual(ipc_recv(channel)["role"], "supervisor")
                    init = self.make_init_payload(base, root, generation)
                    events = []
                    ipc_send(channel, dict(version=19, operation="initialize", id="init", payload=init))
                    self.assertTrue(self.recv_reply(channel, "init", events)["ok"])
                    for name in ("getManagedLoopbackBootstrap", "settingsTransactionSnapshot"):
                        ipc_send(channel, dict(version=19, operation="call-service", id=name,
                                               payload=dict(name=name, payload={})))
                        response = self.recv_reply(channel, name, events)
                        self.assertTrue(response["ok"], response.get("error"))
                        self.assertIn("settings" if name == "settingsTransactionSnapshot" else "pairingUrl",
                                      response["data"])
                # Verify graceful shutdown via stdin EOF alone (without dispose) also never starves.
                self.stop(host)
                self.assertEqual(host.returncode, 0)
                self.stop(owner)


if __name__ == "__main__":
    unittest.main()
