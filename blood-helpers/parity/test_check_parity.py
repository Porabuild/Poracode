"""Regression tests for the ledger gate, using actual source-bound evidence."""
from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from check_parity import HERE, LEDGER, TMP, check, read_json


def receipts(platform):
    local = TMP / "evidence" / platform
    return local if local.is_dir() else HERE / "evidence" / platform


class VerificationTests(unittest.TestCase):
    def setUp(self):
        TMP.mkdir(exist_ok=True)
        self.scratch = tempfile.TemporaryDirectory(dir=TMP)
        self.addCleanup(self.scratch.cleanup)
        self.directory = Path(self.scratch.name)
        (self.directory / "darwin").mkdir()
        self.filename = self.directory / "darwin/credstore.json"
        self.receipt = read_json(receipts("darwin") / "credstore.json")
        self.spec = read_json(LEDGER)["helpers"]["credstore"]

    def verify(self, expected, message=""):
        self.filename.write_text(json.dumps(self.receipt), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            ok = check("credstore", self.spec, ["darwin"], self.directory, live=False)
        self.assertEqual(expected, ok, out.getvalue())
        self.assertIn(message, out.getvalue())

    def test_recorded_run(self):
        self.verify(True)

    def test_explicit_empty_computer_use_evidence_cannot_use_archived_receipts(self):
        empty = self.directory / "empty"
        empty.mkdir()
        for args in ([], ["--platform", "linux"], ["--platform", "windows"]):
            with self.subTest(args=args):
                result = subprocess.run(
                    [sys.executable, "-B", HERE / "check_parity.py", "--recorded", "computer-use",
                     "--evidence", empty, *args], capture_output=True, text=True, timeout=30)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(empty.name, result.stderr)

    def test_cannot_use_the_same_binary(self):
        self.receipt["blood"] = self.receipt["rust"]
        self.verify(False, "invalid darwin evidence")

    def test_stale_reference_or_port(self):
        for field in ("reference", "source"):
            previous = self.receipt[field]
            self.receipt[field] = "0" * 64
            self.verify(False, "stale")
            self.receipt[field] = previous

    def test_no_dropped_rust_test(self):
        self.spec["rustTests"].popitem()
        self.verify(False, "stale Rust test list")

    def test_no_unknown_credential_capability(self):
        self.receipt["hello"]["capabilities"].append("different-grant")
        self.verify(False, "capabilities differ")

    def test_no_empty_mapping(self):
        self.spec["commands"]["seal"] = []
        self.verify(False, "seal is unwired")

    def test_no_summary_in_place_of_corpus(self):
        self.receipt["cases"]["corrupt"] = 1
        self.verify(False, "corrupt comparisons")

    def test_cannot_remove_a_cli_mode(self):
        del self.spec["modes"]["--op"]
        self.verify(False, "stale CLI inventory")

    def test_wrong_platform_evidence(self):
        self.receipt["cases"]["dpapi"] = 1
        self.verify(False, "excluded by the ledger")

    def executor_fixture(self, platform):
        folder = self.directory / platform
        folder.mkdir(exist_ok=True)
        for path in receipts(platform).glob("*.json"):
            (folder / path.name).write_bytes(path.read_bytes())
        spec = read_json(LEDGER)["helpers"]["execd"]
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertTrue(check("execd", spec, [platform], self.directory, live=False), out.getvalue())
        path = folder / "execd.json"
        return spec, path, read_json(path)

    def test_omitting_a_windows_contract_fails(self):
        spec, path, original = self.executor_fixture("windows")
        for case in ("pipe.wsl", "upstream.windows.wsl_pipe_forwards_stdin_and_retires_the_job",
                     "windows.job-proof", "windows.reused-pid"):
            with self.subTest(case=case):
                broken = json.loads(json.dumps(original))
                del broken["cases"][case]
                path.write_text(json.dumps(broken), encoding="utf-8")
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertFalse(check("execd", spec, ["windows"], self.directory, live=False))
                self.assertIn("windows/" + case, out.getvalue())

    def test_cannot_remove_a_wire_command_even_if_scenarios_are_shared(self):
        del self.spec["commands"]["unseal"]
        self.verify(False, "missing wire commands")

    def test_binary_contract_must_use_its_corresponding_case(self):
        self.spec["rustTests"]["tests/cli.rs::hello_and_status_report_the_vault_backed_helper"] = ["status"]
        self.verify(False, "must exercise its original executable contract")

    def test_v6_requires_orphan_reconciliation_and_its_negative_controls(self):
        spec, filename, original = self.executor_fixture("darwin")
        for change, expected in (("capability", "inventory identity"), ("cases", "reconcile-closed comparisons")):
            with self.subTest(change=change):
                receipt = json.loads(json.dumps(original))
                if change == "capability":
                    receipt["inventoryHello"]["capabilities"].remove("orphan-reconcile-v1")
                else:
                    receipt["cases"]["recovery.reconcile-closed"] = 3
                filename.write_text(json.dumps(receipt), encoding="utf-8")
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertFalse(check("execd", spec, ["darwin"], self.directory, live=False))
                self.assertIn(expected, out.getvalue())

    def test_stack_cannot_mix_images_from_another_run(self):
        spec, filename, receipt = self.executor_fixture("darwin")
        receipt["stack"]["blood"]["mcp-relay"] = "0" * 64
        filename.write_text(json.dumps(receipt), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertFalse(check("execd", spec, ["darwin"], self.directory, live=False))
        self.assertIn("complete stack image evidence", out.getvalue())

    def test_compiler_and_host_source_closure(self):
        from lab import NATIVE, ROOT, STACK, source_paths
        reference = source_paths("execd", rust=True)
        for path in ("hostdb-writer/Cargo.toml", "chrome-native-host/Cargo.toml", "mcp-relay/Cargo.toml",
                     "rust-toolchain.toml", ".cargo/config.toml", "../package.json"):
            self.assertIn((NATIVE / path).resolve(), reference)
        stack = source_paths("execd")
        for helper in STACK:
            self.assertIn(ROOT / helper / "main.blood", stack)
        mcp = source_paths("mcp-relay")
        self.assertIn(ROOT / "scripts/mcp_recovery.py", mcp)
        self.assertNotIn(ROOT / "scripts/verify_git_helper.py", mcp)
        self.assertNotIn(ROOT / "crypto/package.blood", mcp)

    def test_every_declared_dependency_is_part_of_the_evidence(self):
        from lab import HELPERS, ROOT, source_paths
        self.assertIn(ROOT / "process/input.c", source_paths("pty-job-owner"))
        for helper in HELPERS:
            paths = source_paths(helper)
            self.assertIn(ROOT / helper / "fuzz_tests.blood", paths)
            self.assertIn(ROOT / "common/wire.blood", paths)

    def test_linux_cannot_stage_a_dynamic_portable_image(self):
        receipt = read_json(receipts("linux") / "credstore.json")
        receipt["elf"]["static"] = False
        path = self.directory / "linux/credstore.json"
        path.parent.mkdir()
        path.write_text(json.dumps(receipt), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertFalse(check("credstore", self.spec, ["linux"], self.directory, live=False))
        self.assertIn("requires static linkage", out.getvalue())

    def test_a_helper_needs_a_run_on_exactly_its_own_systems(self):
        ledger = read_json(LEDGER)["helpers"]
        for helper, own in (("wslexec", "linux"), ("wslfs", "linux"),
                            ("service-launcher", "windows"), ("pty-job-owner", "windows")):
            with self.subTest(helper=helper), contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertFalse(check(helper, ledger[helper], ["darwin", "linux", "windows"],
                                       self.directory, live=False))
            missing = [line for line in out.getvalue().splitlines() if "lacks a differential run" in line]
            self.assertEqual(missing, [f"  {own} lacks a differential run"])

    def test_duplicate_fields_are_invalid(self):
        self.filename.write_text('{"cases":{"probe":10,"probe":1}}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate key"):
            read_json(self.filename)


if __name__ == "__main__":
    unittest.main()
