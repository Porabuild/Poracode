"""Negative controls for the archived Wave 2C parity gate."""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath, PureWindowsPath
from types import SimpleNamespace
from unittest.mock import Mock, patch

from parity import (
    PROOF,
    check_benchmarks,
    check_inventory,
    check_receipt,
    check_reference,
    read,
    source_order,
)
from replay import replay
from windows_session import controls


class WindowsRequests(unittest.TestCase):
    def test_control_sequence_preserves_nested_action_and_ids(self):
        # Exercise the Python driver without a desktop. The hosted check
        # independently verifies every effect against actual Win32 controls.
        commands = io.BytesIO()
        window = SimpleNamespace(stdin=commands, stdout=Mock())
        client = Mock()
        current = {"value": "Initial field value", "presses": 0}
        target = {"id": 17}
        chromium = {"id": 18}

        def result(method, data):
            delivery = {"delivered": "background", "route": "message"}
            if data["window"] == chromium:
                delivery["notes"] = ["chromium_synthetic_input_may_be_ignored"]
            elif method == "click" and not data.get("click_count"):
                current["presses"] += 1
                if b"O" not in commands.getvalue():
                    delivery.update(route="accessibility", target={"kind": "uia", "id": "s1:0"})
            elif method == "invoke_element":
                current["presses"] += 1
            elif method == "get_window_state":
                return {"accessibility": {"snapshotId": "s2", "tree": current["value"]}}
            elif method == "find_elements":
                self.assertEqual(data["snapshot_id"], "s2")
                if data["role"] == "edit":
                    return {"elements": [{"id": "s2:1", "value": current["value"]}]}
                return {"elements": [{"id": "s2:2"}]}
            elif method == "set_element_value":
                self.assertEqual(data["element_id"], "s2:1")
                current["value"] = data["value"]
            return {"ok": True, "delivery": delivery, "window": {"minimized": b"M" in commands.getvalue()}}

        window.stdout.readline.side_effect = lambda: f"1 1 {current['presses']} 0 1 220\n".encode()
        client.result.side_effect = result
        client.request.return_value = {
            "ok": False,
            "code": "permission_denied",
            "error": "SetValue failed: denied",
        }
        self.assertEqual(controls(window, client, target, chromium), "SetValue failed: denied")
        client.request.assert_called_once_with(
            "set_element_value", {"window": target, "element_id": "s2:1", "value": "blocked"}
        )
        invoked = [args[1] for args, _ in client.result.call_args_list if args[0] == "invoke_element"]
        self.assertEqual(
            invoked,
            [{"window": target, "element_id": element, "action": "invoke"} for element in ("s1:0", "s2:2")],
        )
        self.assertEqual(current, {"presses": 4, "value": "édité via UIA 語 🙂"})


class ProtocolReplay(unittest.TestCase):
    def run_fixture(self, output, error=b""):
        # A tiny pipe peer reads two requests. Exercise the exact reader
        # that compares the real programs, including all shutdown checks.
        start = subprocess.Popen
        source = (
            "import sys\n"
            "for _ in range(2): sys.stdin.buffer.readline()\n"
            f"sys.stdout.buffer.write({output!r})\n"
            f"sys.stderr.buffer.write({error!r})\n"
        )

        def fixture(_argv, **options):
            return start([sys.executable, "-I", "-S", "-u", "-c", source], **options)

        with tempfile.TemporaryDirectory(prefix="cu-peer-") as home, patch("replay.sp.Popen", fixture):
            env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR") if k in os.environ}
            env.update(HOME=home, USERPROFILE=home, PORACODE_BASE_DIR=home)
            return replay(Path(home) / "fixture", home, env, [], [b'{"id":1}', b'{"id":2}'])

    def test_orders_two_lanes(self):
        _, rows = self.run_fixture(b'{"id":2}\n{"id":1}\n')
        self.assertEqual([row["id"] for row in rows], [1, 2])

    def test_rejects_duplicate_ids(self):
        with self.assertRaisesRegex(AssertionError, "requests 1-2"):
            self.run_fixture(b'{"id":1}\n{"id":1}\n')

    def test_rejects_missing_line_terminator(self):
        with self.assertRaisesRegex(AssertionError, "incomplete response"):
            self.run_fixture(b'{"id":1}\n{"id":2}')

    def test_rejects_late_output(self):
        for extra, error in [(b"{}\n", b""), (b"", b"error")]:
            with self.assertRaisesRegex(AssertionError, "stderr bytes"):
                self.run_fixture(b'{"id":1}\n{"id":2}\n' + extra, error)


class Evidence(unittest.TestCase):
    def test_windows_and_posix_hash_the_same_source_sequence(self):
        names = ["native/desktop/Cargo.toml", "native/desktop/build.rs", "native/desktop/src/main.rs"]
        for kind in (PurePosixPath, PureWindowsPath):
            with self.subTest(kind=kind):
                inputs = [kind(name) for name in reversed(names)]
                self.assertEqual([p.as_posix() for p in source_order(inputs)], names)

    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="cu-proof-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        for name in ("mutations.json", "ledger.json"):
            shutil.copyfile(PROOF / name, self.root / name)

    def wrong_inventory(self, filename, edit, expected):
        path = self.root / filename
        value = read(path)
        edit(value)
        path.write_text(json.dumps(value), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, expected):
            check_inventory(self.root)

    def test_integration_build_cannot_replace_the_compared_release(self):
        sys.path.insert(0, str(PROOF.parents[1] / "scripts"))
        from rust_suite import freeze
        from verify_computer_use import Comparison, report

        executable = self.root / "poracode-computer-use"
        executable.write_bytes(b"release")
        candidate = self.root / "candidate"
        candidate.write_bytes(b"candidate")
        frozen = freeze(self.root, executable)
        pair = Comparison(frozen, candidate)
        executable.write_bytes(b"integration-test build")
        self.assertEqual(frozen.read_bytes(), b"release")
        self.assertEqual(report(pair, [])["rust"], pair.images[0])
        frozen.write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "binaries changed"):
            report(pair, [])

    def test_missing_rust_test(self):
        self.wrong_inventory("ledger.json", lambda d: d["rustTests"].popitem(), "stale rustTests")

    def test_swapping_verified_obligations_fails(self):
        def swap(ledger):
            entries = ledger["rustTests"]
            first = next(name for name in entries if name.endswith("::decodes_local_file_uris"))
            second = next(name for name in entries if name.endswith("::a_native_toggle_is_judged_by_its_value"))
            self.assertNotEqual(entries[first], entries[second])
            entries[first], entries[second] = entries[second], entries[first]

        self.wrong_inventory("ledger.json", swap, "stale mutation mapping")

    def test_reference_requires_the_exact_module(self):
        data = read(PROOF / "darwin.json")
        tests = data["referenceTests"]["library"]
        # A same-named test in another subsystem cannot satisfy this obligation.
        index = next(j for j, name in enumerate(tests) if name.endswith("::never_retries_a_truncated_walk"))
        tests[index] = next(
            name for name in tests if name != tests[index] and name.endswith("::never_retries_a_truncated_walk")
        )
        with self.assertRaisesRegex(ValueError, "incomplete platform library tests"):
            check_reference(data, "darwin")

    def test_missing_flag(self):
        self.wrong_inventory("ledger.json", lambda d: d["flags"].pop("--state-dir"), "stale flags")

    def test_unwired_action(self):
        def remove_cases(ledger):
            ledger["actions"]["locked_use_begin"] = []

        self.wrong_inventory("ledger.json", remove_cases, "require successful behavioral mutations")

    def test_missing_mutant(self):
        self.wrong_inventory("mutations.json", lambda d: d["killed"].popitem(), "stale mutation")

    def test_replaced_production_code(self):
        def stale(receipt):
            record = next(iter(receipt["killed"].values()))
            record["sourceSha256"] = record["mutantSha256"]

        self.wrong_inventory("mutations.json", stale, "stale mutation")

    def test_duplicate_keys(self):
        path = self.root / "ledger.json"
        path.write_text('{"flags": {}, "flags": {}}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate key"):
            read(path)

    def test_shared_implementation(self):
        data = read(PROOF / "darwin.json")
        data["blood"] = data["rust"]
        with self.assertRaisesRegex(ValueError, "independent reference"):
            check_receipt(data, "darwin")

    def test_duplicate_macho_slice(self):
        data = read(PROOF / "darwin.json")
        data["universal"]["x86_64"] = data["universal"]["arm64"]
        with self.assertRaisesRegex(ValueError, "independent binaries"):
            check_receipt(data, "darwin")

    def test_partial_burst(self):
        data = read(PROOF / "darwin.json")
        data["cases"]["stdio.burst"] -= 1
        data["total"] -= 1
        with self.assertRaisesRegex(ValueError, "admission"):
            check_receipt(data, "darwin")

    def test_incomplete_measurement(self):
        data = read(PROOF / "darwin.json")
        benchmark = read(PROOF / "benchmarks.json")
        benchmark["rows"]["tree"]["observations"][1].pop()
        with self.assertRaisesRegex(ValueError, "missing observations"):
            check_benchmarks(data, benchmark)

    def test_incorrect_median(self):
        data = read(PROOF / "darwin.json")
        benchmark = read(PROOF / "benchmarks.json")
        benchmark["rows"]["png-3840"]["medians"][0]["cpuMs"] += 0.1
        with self.assertRaisesRegex(ValueError, "incorrect cpuMs median"):
            check_benchmarks(data, benchmark)

    def test_unverified_fixture(self):
        data = read(PROOF / "darwin.json")
        benchmark = read(PROOF / "benchmarks.json")
        benchmark["binaries"][1]["fixtureSha256"] = data["drivers"]["mock"]
        with self.assertRaisesRegex(ValueError, "wrong release measured"):
            check_benchmarks(data, benchmark)


if __name__ == "__main__":
    unittest.main()
