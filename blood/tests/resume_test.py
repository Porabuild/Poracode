"""Regression checks for the read-only continuation report."""
from pathlib import Path
from unittest import TestCase, main, mock
import contextlib
import io
import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import resume


class HandoverTests(TestCase):
    def test_inventory_credits_cases_not_just_test_files(self):
        data, features, suites = resume.inventory()
        self.assertEqual(len(features), data["features"]["total"])
        self.assertEqual(len(suites), data["suites"]["total"])
        self.assertEqual(sum(row["total"] for row in data["domains"].values()), len(features))
        for table in (data["features"], data["suites"], *data["domains"].values()):
            self.assertEqual(sum(table[key] for key in resume.STATES), table["total"])
        self.assertEqual(sum(row["verifiedCases"] for row in suites), data["declarations"]["verified"])
        self.assertEqual(sum(len(row["cases"]) for row in suites), data["declarations"]["total"])
        with self.assertRaises(ValueError):
            resume.counts([{"status": "probably"}])

    def test_changes_keep_index_and_working_tree_status_and_untracked_paths(self):
        with mock.patch.object(resume, "git", return_value=" M blood/a b\0A  blood/x\0?? blood/new\0"):
            self.assertEqual(resume.changes(), [
                {"index": " ", "tree": "M", "path": "blood/a b"},
                {"index": "A", "tree": " ", "path": "blood/x"},
                {"index": "?", "tree": "?", "path": "blood/new"},
            ])

    def test_pending_filters_treat_partial_as_unfinished(self):
        rows = [{"id": f"view:{s}", "status": s} for s in resume.STATES]
        rows.append({"id": "shell:pending", "status": "planned"})
        with mock.patch.object(resume, "snapshot", return_value=({}, rows, [])), \
             mock.patch.object(sys, "argv", ["resume", "--json", "--pending", "feature", "--match", "view:"]), \
             contextlib.redirect_stdout(io.StringIO()) as output:
            resume.main()
        self.assertEqual(json.loads(output.getvalue())["pending"], rows[1:3])


if __name__ == "__main__":
    main()
