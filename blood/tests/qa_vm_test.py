"""Verify SwiftVM cleanup and ownership without touching a real machine."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import qa_vm


class DisposableVmTest(unittest.TestCase):
    def setUp(self):
        self.items = {"base": {"name": "QA", "state": "stopped", "id": "base"}}
        self.calls = []
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, "home", return_value=self.home))
        self.failure = None
        self.enterContext(patch.object(qa_vm, "inventory", side_effect=lambda: dict(self.items)))
        self.enterContext(patch.object(qa_vm, "run", side_effect=self.invoke))
        self.enterContext(patch.object(qa_vm.subprocess, "run", side_effect=self.command))

    def command(self, args, **_):
        # discard() calls swiftvm directly to capture stderr. Keep it off real machines.
        self.assertEqual(args[:2], ["swiftvm", "delete"])
        self.invoke("delete", args[2])
        return subprocess.CompletedProcess(args, 0, "", "")

    def invoke(self, action, machine, *args):
        self.calls.append(action)
        if action == "clone":
            self.assertEqual(machine, "base")
            self.assertEqual(args[1], "--require-cow")
            self.items["copy"] = {"name": args[0], "state": "stopped", "id": "copy"}
        else:
            self.assertEqual(machine, "copy")
            if action == "delete":
                self.assertEqual(self.items.pop(machine)["state"], "stopped")
            else:
                self.items[machine]["state"] = {"start": "running", "stop": "stopped"}[action]
        if action == self.failure:
            raise RuntimeError(action)

    def test_trash_cleanup_requires_both_identifiers(self):
        name = "blood-qa-0123456789abcdef"
        trash = self.home / ".Trash"
        folder = trash / f"{name}.swiftvm"
        folder.mkdir(parents=True)
        other = trash / "keep.swiftvm"
        other.mkdir()
        (folder / "config.json").write_text(json.dumps({"id": "copy", "name": name}))
        with self.assertRaises(RuntimeError):
            qa_vm.remove_trashed_bundle("wrong", name, trash)
        self.assertTrue(folder.is_dir())
        qa_vm.remove_trashed_bundle("copy", name, trash)
        self.assertFalse(folder.exists())
        self.assertTrue(other.is_dir())

    def test_running_source_is_untouched(self):
        self.items["base"]["state"] = "running"
        with self.assertRaises(RuntimeError), qa_vm.isolated_vm("QA"):
            self.fail()
        self.assertEqual(self.calls, [])

    def test_removes_only_created_clone(self):
        with qa_vm.isolated_vm("QA") as target:
            self.assertEqual(target, "copy")
            self.assertEqual(self.items[target]["state"], "running")
            self.assertEqual(self.items["base"]["state"], "stopped")
        self.assertEqual(self.calls, ["clone", "start", "stop", "delete"])
        self.assertEqual(list(self.items), ["base"])

    def test_unwinds_guest_failure_and_interruption(self):
        for failure in ("clone", "start", None):
            with self.subTest(failure=failure):
                self.failure = failure
                with self.assertRaises(RuntimeError if failure else KeyboardInterrupt):
                    with qa_vm.isolated_vm("QA"):
                        raise KeyboardInterrupt
                self.assertEqual(list(self.items), ["base"])

    def test_does_not_remove_renamed_machine(self):
        with self.assertRaisesRegex(RuntimeError, "changed identity"):
            with qa_vm.isolated_vm("QA") as target:
                self.items[target]["name"] = "Renamed"
        self.assertEqual(self.calls, ["clone", "start"])


if __name__ == "__main__":
    unittest.main()
