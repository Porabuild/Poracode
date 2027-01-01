"""The chosen visual scenes must not change the Git state of one another."""
from pathlib import Path
import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parent))
from managed import TMP, isolated

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import visual_fixture


class FixtureTest(unittest.TestCase):
    def test_failed_group_cannot_replay_an_earlier_capture_log(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        import visual_parity
        TMP.mkdir(parents=True, exist_ok=True)
        args = SimpleNamespace(theme=["dark"], size=["1280x800"], update_budget=False)
        with tempfile.TemporaryDirectory(dir=TMP) as temp:
            path = Path(temp) / "visual-capture.log"
            path.write_text("stale diagnostic")
            def launch(cmd, cwd):
                self.assertFalse(path.exists())
                if "editor" in cmd:
                    path.write_text("first group")
                    return SimpleNamespace(returncode=2)
                return SimpleNamespace(returncode=1)
            with patch.object(visual_parity, "TMP", Path(temp)), \
                    patch.object(visual_parity, "full_app_groups", return_value=[("editor",), ("thread",)]), \
                    patch.object(visual_parity.subprocess, "run", side_effect=launch) as run, \
                    patch("builtins.print") as output:
                self.assertEqual(visual_parity.full_app(args), 1)
                self.assertEqual(run.call_count, 2)
                self.assertNotIn("first group", str(output.call_args_list))

    def test_capture_entry_preserves_desktop_launch_and_update_teardown(self):
        import kit_build
        TMP.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=TMP) as temp:
            root = Path(temp)
            kit_build.fixture(root)
            kit_build.stage_deep(root)
            entry = (root / "packages/shell_desktop/main.blood").read_text()
            self.assertEqual(entry.count("return kit_main()"), 1)
            self.assertLess(entry.index("return kit_main()"), entry.index("let status=launch()"))
            self.assertLess(entry.index("let status=launch()"), entry.index("UpdateFiles.finish("))

    def test_deep_build_uses_independent_binary_and_reuses_the_matching_stamp(self):
        from unittest.mock import patch
        import kit_build
        TMP.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=TMP) as temp, patch.object(kit_build,"DEST",Path(temp)), \
                patch.object(kit_build,"fingerprint",side_effect=lambda deep:"deep" if deep else "native"), \
                patch.object(kit_build,"fixture"), patch.object(kit_build,"stage_deep") as stage, \
                patch.object(kit_build.build,"file_marks"), patch.object(kit_build.build,"artwork"), \
                patch.object(kit_build.desktop_fonts,"stage"), patch.object(kit_build.subprocess,"run") as run:
            kit_build.ensure("native",deep=True)
            self.assertEqual([call.args[0][-1] for call in run.call_args_list if call.args[0][1]=="build"],
                             [str(Path(temp)/"deep")])
            stage.assert_called_once()
            (Path(temp)/"deep").touch()
            run.reset_mock()
            kit_build.ensure("native",deep=True)
            run.assert_not_called()
            kit_build.ensure("native")
            self.assertEqual(run.call_args.args[0][-1],str(Path(temp)/"native"))
            stage.assert_called_once()

    def test_discovery_ignores_ambient_paths_and_writes_only_the_disposable_home(self):
        names = set(re.findall(r'"([A-Z0-9_]+_(?:HOME|CONFIG_DIR))"', visual_fixture.discovery_source()))
        self.assertGreaterEqual(len(names), 4)
        ambient = {name: "/sensitive" for name in names}
        ambient["DO_NOT_TRACK"] = "1"
        self.assertEqual(visual_fixture.discovery_environment(ambient), {"DO_NOT_TRACK": "1"})
        TMP.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=TMP, prefix="discovery-") as temp:
            home = Path(temp)
            visual_fixture.seed_discovery(home)
            source, = list(home.iterdir())
            servers = json.loads(source.read_text())["mcpServers"]
            self.assertEqual(set(servers), {"Workspace", "Reports"})
            self.assertTrue(all(entry["disabled"] for entry in servers.values()))
            with self.assertRaises(FileExistsError):
                visual_fixture.seed_discovery(home)

    def test_completed_workflow_does_not_add_changes_to_clean_thread(self):
        TMP.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=TMP, prefix="workflow-tree-") as temp:
            home = Path(temp)
            env = isolated(home, home / "base")
            root = home / "fixture"
            visual_fixture.seed(root, env, rich=True, workflow=True, servers=True)
            project = root / "project"

            def git(*args):
                return subprocess.check_output(["git", *args], env=env, cwd=project, text=True)

            self.assertEqual(git("status", "--porcelain"), "")
            self.assertEqual(len(git("ls-files", ".test-runtime").splitlines()), 3)
            connection = sqlite3.connect(root / "data/state.sqlite")
            try:
                payload, = connection.execute(
                    "SELECT payload FROM thread_runtime_items WHERE item_id='workflow-call'"
                ).fetchone()
            finally:
                connection.close()
            folder = Path(json.loads(payload)["workflow"]["transcriptDir"])
            self.assertTrue(folder.is_relative_to(project))
            self.assertEqual(len(list(folder.glob("agent-*.jsonl"))), 2)
            with (project / "hello.txt").open("a") as source:
                source.write("\nUse the worktree selected in the draft.\n")
            self.assertEqual(git("diff", "--numstat"), "2\t0\thello.txt\n")
            self.assertEqual(git("status", "--porcelain"), " M hello.txt\n")


if __name__ == "__main__":
    unittest.main()
