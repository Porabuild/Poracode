"""Regression tests for portable, extractable Blood libraries."""
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import libraries


class LibraryBoundaryTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.folder = self.root / "libs" / "poradiff"
        self.workspace = self.root / "workspace.blood"
        self.workspace.write_text('Workspace { members: ["libs/*/*", "libs/poradiff/*"] }\n')
        for layer in ("core", "ui"):
            directory = self.folder / layer
            directory.mkdir(parents=True)
            package = "poradiff" if layer == "core" else "poradiff.ui"
            deps = ["diff"] if layer == "core" else ["poradiff", "ui", "poraui"]
            imports = ", ".join('Dep { name: "' + dep + '" }' for dep in deps)
            (directory / "package.blood").write_text(
                f'Package {{\n name: "{package}"\n caps: []\n deps: [{imports}]\n}}\n'
            )
            (directory / "answer.blood").write_text(
                f'namespace {package}\n/// A public result.\n@budget(max_heap_allocs:0)\n'
                'pub fn answer() -> u64 {42}\n'
            )
            (directory / "answer_tests.blood").write_text(
                f'namespace {package}\ntest "result" {{ assert answer() == 42 }}\n'
            )
        (self.folder / "README.md").write_text("# Library\n")
        self.assertEqual(libraries.audit(self.root), [])

    def mutate(self, name, old, new, expected):
        path = self.folder / name
        before = path.read_text()
        self.assertIn(old, before)
        path.write_text(before.replace(old, new))
        try:
            self.assertTrue(any(expected in s for s in libraries.audit(self.root)), (name, expected))
        finally:
            path.write_text(before)

    def test_workspace_discovers_nested_packages_and_ignores_comments(self):
        self.workspace.write_text('Workspace { members: ["libs/*/*"] }\n// "libs/poradiff/*"\n')
        self.assertEqual(libraries.audit(self.root), ["undiscovered library poradiff in workspace.blood"])

    def test_core_cannot_import_app_ui_or_native_code(self):
        for name in ("state", "protocol", "ui_app", "shell_desktop", "app_web", "transport_native"):
            for layer in ("core", "ui"):
                self.mutate(f"{layer}/package.blood", "deps: [", f'deps: [Dep {{name:"{name}"}},',
                            "application dependency")
        for dep in ("ui", "ui.kit", "poraui", "poraui.theme", "hero", "hero.theme", "poraedit.ui"):
            self.mutate("core/package.blood", '"diff"', f'"{dep}"', "presentation dependency")
        self.mutate("core/package.blood", "caps: []", "caps: [.Fs]", "capability-free")
        self.mutate("core/package.blood", "caps: []", 'caps: []\n c_sources: ["impl.c"]', "foreign import")
        self.mutate("core/answer.blood", "42", "ui.Id.root().bits", "non-portable reference")
        self.mutate("core/answer_tests.blood", "42", 'std.sys.Fs.size("sample")', "OS or foreign service")

    def test_widget_requires_its_own_core_and_ui_packages(self):
        for dep in ("poradiff", "ui"):
            self.mutate("ui/package.blood", f'"{dep}"', '"other"', "missing core or UI")
        # PoraUI is optional for pure Blood ui widget packages.
        path = self.folder / "ui/package.blood"
        before = path.read_text()
        path.write_text(before.replace(', Dep { name: "poraui" }', ""))
        try:
            self.assertEqual(libraries.audit(self.root), [])
        finally:
            path.write_text(before)

    def test_public_docs_identity_and_real_assertions_are_required(self):
        self.mutate("README.md", "# Library", " ", "missing standalone documentation")
        self.mutate("core/answer_tests.blood", "assert ", "", "missing implementation or guarded tests")
        self.mutate("ui/answer.blood", "/// A public result.", "// A public result.", "undocumented")
        self.mutate("ui/answer.blood", "namespace poradiff.ui", "namespace other", "namespace")
        self.mutate("core/package.blood", 'name: "poradiff"', 'name: "other"', "identity")
        self.mutate("ui/answer.blood", "A public result", "Poracode internal", "product-specific")

    def test_only_the_approved_generic_names_are_accepted(self):
        self.assertEqual(len(libraries.NAMES), 14)
        self.folder.rename(self.folder.with_name("unapproved"))
        self.assertIn("unknown standalone library unapproved", libraries.audit(self.root))

    def test_real_packages_are_extraction_ready(self):
        self.assertEqual(libraries.audit(ROOT), [])


if __name__ == "__main__":
    unittest.main()
