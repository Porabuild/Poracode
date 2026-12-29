import sys
from pathlib import Path
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import reachability


class ReachabilityTest(unittest.TestCase):
    def setUp(self):
        self.original = reachability.ROOT
        self.temporary = tempfile.TemporaryDirectory()
        reachability.ROOT = Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)
        self.addCleanup(setattr, reachability, "ROOT", self.original)
        self.write("ui_app/view.blood", "fn view(s:Model) { s.open_row() }\n")
        self.write("state/row.blood", "pub fn Model.open_row(mut s:Model) { row_label() }\n")
        self.write("protocol/label.blood", "pub fn row_label() {}\n")
        self.write("state/orphan.blood", "pub fn orphan_step() { orphan_model() }\n")
        self.write("protocol/orphan_model.blood", "pub fn orphan_model() {}\n")
        self.write("state/orphan_tests.blood", "test \"orphan\" { orphan_step() }\n")

    def write(self, name, text):
        path = reachability.ROOT / "packages" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def test_follows_methods_and_functions_but_not_tests(self):
        dead, total = reachability.unreachable()
        self.assertEqual(dead, ["packages/protocol/orphan_model.blood", "packages/state/orphan.blood"])
        self.assertEqual(total, 5)

    def test_complete_proofs_report_partly_and_wholly_unreachable_modules(self):
        orphan, row = "packages/state/orphan.blood", "packages/state/row.blood"
        found = list(reachability.coverage({
            "hollow": {"complete": True, "implementation": [orphan]},
            "mixed": {"complete": True, "implementation": [orphan, row]},
            "wired": {"complete": True, "implementation": [row]},
            "pending": {"complete": False, "implementation": [orphan]},
        }))
        self.assertEqual(found, [("hollow", [orphan], True), ("mixed", [orphan], False)])


if __name__ == "__main__":
    unittest.main()
