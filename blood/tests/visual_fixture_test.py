"""The chosen visual scenes must not change the Git state of one another."""
from pathlib import Path
import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from managed import TMP, isolated

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import visual_fixture


class FixtureTest(unittest.TestCase):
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
