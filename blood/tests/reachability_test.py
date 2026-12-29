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
        self.write("ui_app/view.blood", "namespace ui_app\nfn view(s: state.Model) { s.open_row() }\n")
        self.write("state/model.blood", "namespace state\npub struct Model {}\n")
        self.write("state/row.blood", "namespace state\npub fn Model.open_row(mut s: Model) { protocol.row_label() }\n")
        self.write("protocol/label.blood", "namespace protocol\npub fn row_label() {}\n")
        self.write("state/orphan.blood", "namespace state\npub fn orphan_step() { protocol.orphan_model() }\n")
        self.write("protocol/orphan_model.blood", "namespace protocol\npub fn orphan_model() {}\n")
        self.write("state/orphan_tests.blood", "namespace state\ntest \"orphan\" { orphan_step() }\n")

    def write(self, name, text):
        path = reachability.ROOT / "packages" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def test_follows_methods_and_functions_but_not_tests(self):
        dead, total = reachability.unreachable()
        self.assertEqual(dead, ["packages/protocol/orphan_model.blood", "packages/state/orphan.blood"])
        self.assertEqual(total, 6)

    def test_comments_and_strings_do_not_establish_reachability(self):
        self.write("state/commented.blood", "namespace state\npub fn ghost_line() {}\npub fn ghost_block() {}\npub fn ghost_str() {}\npub fn ghost_raw() {}\n")
        self.write(
            "ui_app/notes.blood",
            'namespace ui_app\n'
            '// state.ghost_line()\n'
            '/* outer /* inner */ state.ghost_block() */\n'
            'fn notes() {\n'
            '    let a = "state.ghost_str()"\n'
            '    let b = r#"state.ghost_raw()"#\n'
            '}\n',
        )
        dead, _ = reachability.unreachable()
        self.assertIn("packages/state/commented.blood", dead)

    def test_priv_declarations_do_not_establish_reachability(self):
        self.write("state/priv_helper.blood", "namespace state\npriv fn secret_helper() {}\n")
        self.write("ui_app/caller.blood", "namespace ui_app\nfn caller() { state.secret_helper() }\n")
        dead, _ = reachability.unreachable()
        self.assertIn("packages/state/priv_helper.blood", dead)
        # Blood 0.0.25 treats free `priv fn` as package-private (not file-local),
        # while `priv fn Type.method` is file-local.
        self.write("state/pkg_priv.blood", "namespace state\npriv fn pkg_helper() {}\n")
        self.write("state/pkg_user.blood", "namespace state\npub fn Model.use_pkg(mut s: Model) { pkg_helper() }\n")
        self.write("state/file_priv_method.blood", "namespace state\npriv fn Model.file_only(mut s: Model) {}\n")
        self.write("ui_app/pkg_caller.blood", "namespace ui_app\nfn call_pkg(s: state.Model) { s.use_pkg(); s.file_only() }\n")
        dead, _ = reachability.unreachable()
        self.assertNotIn("packages/state/pkg_priv.blood", dead)
        self.assertIn("packages/state/file_priv_method.blood", dead)

    def test_unqualified_cross_package_calls_do_not_establish_reachability(self):
        self.write("protocol/unqual.blood", "namespace protocol\npub fn unqual_target() {}\n")
        self.write("ui_app/unqual_caller.blood", "namespace ui_app\nfn call() { unqual_target() }\n")
        dead, _ = reachability.unreachable()
        self.assertIn("packages/protocol/unqual.blood", dead)

    def test_unreached_receiver_types_do_not_establish_method_reachability(self):
        self.write("state/dead_recv.blood", "namespace state\npub struct DeadRecv {}\npub fn DeadRecv.open_row(mut d: DeadRecv) {}\n")
        self.write("state/same_name_other_pkg.blood", "namespace state\npub struct LocalOnly {}\npub fn LocalOnly.ping(mut x: LocalOnly) {}\n")
        self.write("ui_app/local_only.blood", "namespace ui_app\npub struct LocalOnly {}\nfn use_local(x: LocalOnly) { x.ping() }\n")
        dead, _ = reachability.unreachable()
        self.assertIn("packages/state/dead_recv.blood", dead)
        self.assertIn("packages/state/same_name_other_pkg.blood", dead)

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
