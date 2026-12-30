"""Integrity checks for the inventory and proof registry, independent of progress."""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import check_parity as parity


class InventoryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.features, cls.tests, cls.findings = parity.build()
        cls.suites = {row["source"]:row for row in cls.tests["suites"]}
        cls.inventory = {row["id"]:row for row in cls.features["features"]}

    def test_css_token_boundary(self):
        for literal in ["poraui.core.rgba32(0x121217FF)", "0xFFFFFF00u32", '"#abcdef"',
                        "poraui.core.oklch(0.6,0.2,45.0)", "ui.Color.srgb(42,43,44,1.0)"]:
            for name in ["controls.blood", "view.blood"]:
                self.assertEqual(len(list(parity.audit_ui_tokens(name, literal, name))), 1)
        self.assertEqual(list(parity.audit_ui_tokens("controls.blood", "poraui.core.rgba32(p.surface)", "controls")), [])
        self.assertEqual(len(list(parity.audit_ui_tokens("view.blood", "poraui.button(mut v,", "view"))), 1)
        self.assertEqual(list(parity.audit_ui_tokens("view.blood", "app_button(s,mut v,", "view")), [])
        self.assertEqual(list(parity.audit_ui_tokens("button_controls.blood", "poraui.pressable(mut v,", "buttons")), [])
        # An adapter module may only wrap the primitives it owns.
        self.assertEqual(len(list(parity.audit_ui_tokens("controls.blood", "poraui.pressable(mut v,", "controls"))), 1)
        self.assertEqual(len(list(parity.audit_ui_tokens("icon_controls.blood", "poraui.switch(mut v,", "icons"))), 1)
        for control in ("input", "search_field", "checkbox", "switch", "select",
                        "pora_icon", "pora_icon_rotated", "paint_icon", "paint_icon_rotated"):
            source = f"poraui.{control}(mut v,"
            self.assertEqual(len(list(parity.audit_ui_tokens("view.blood", source, "view"))), 1)
            owner = "icon_controls.blood" if "icon" in control else "field_controls.blood"
            self.assertEqual(list(parity.audit_ui_tokens(owner, source, owner)), [])
        for kind in ("popover","hover_card","modal","alert_dialog","drawer"):
            call=f"poraui.{kind}(mut v,"
            self.assertEqual(len(list(parity.audit_ui_tokens("view.blood",call,"view"))),1)
            for owner in ("panels.blood","modals.blood"):
                self.assertEqual(list(parity.audit_ui_tokens(owner,call,owner)),[])
        marked = "// UPSTREAM" + "(bloodheroui/panel-geometry): keep it shared"
        self.assertEqual(list(parity.audit_ui_tokens("panels.blood", marked, "panels")), [])
        self.assertEqual(len(list(parity.audit_ui_tokens("page.blood", marked, "page"))), 1)

    def test_unaudited_crypto_boundary(self):
        for bad in ["std.crypto.sha256(x)", "std.crypto.SipKey.from_bytes(b)",
                    'Dep { name: "pkg/tls" }', "pkg/jwt", "pkg/secp256k1"]:
            self.assertEqual(len(list(parity.audit_unaudited_crypto(bad, "bad.blood"))), 1)
        self.assertEqual(list(parity.audit_unaudited_crypto("// std.crypto comment only\nprotocol.sha256_hex(x)", "ok.blood")), [])

    def test_inventory(self):
        self.assertEqual(self.findings, [])
        self.assertEqual(parity.read(parity.FEATURES), self.features)
        self.assertEqual(parity.read(parity.TESTS), self.tests)
        self.assertEqual(self.features["inventory"]["view"], 17)
        self.assertEqual(self.features["inventory"]["component"], 27)
        self.assertEqual(self.features["inventory"]["fixture"], 77)
        self.assertEqual(self.features["inventory"]["certificate"], 2)
        self.assertEqual(self.tests["inventory"]["renderer"], 1362)
        self.assertEqual(self.tests["inventory"]["main"], 131)
        self.assertEqual(self.tests["inventory"]["protocol"], 17)
        self.assertTrue(all(row["cases"] for row in self.suites.values()))

    def test_declarations_exclude_fixture_events_without_dropping_real_tests(self):
        for source in ("src/renderer/state/remoteServers/lifecycle.test.ts",
                       "src/main/usageLogin/UsageLoginCookieMirror.test.ts"):
            titles=self.suites[source]["cases"]
            self.assertEqual(len(titles),6)
            self.assertTrue(all(name and name not in ("online","visibilitychange","pageshow")
                                and not name.startswith("cookie(") for name in titles))

    def test_a_single_control_cannot_certify_uncovered_views_or_component_trees(self):
        components = [
            {"id":"component:thread", "status":"verified", "source":"src/renderer/components/thread"},
            {"id":"view:Home", "status":"verified", "source":"src/renderer/views/Home.tsx"},
            {"id":"view:Settings", "status":"partial", "source":"src/renderer/views/Settings"},
        ]
        rows = [
            {"source":"src/renderer/components/thread/A.test.ts", "status":"verified"},
            {"source":"src/renderer/components/thread/parts/B.test.tsx", "status":"partial"},
            {"source":"src/renderer/components/threadList/C.test.ts", "status":"planned"},
            {"source":"src/renderer/views/Home.test.tsx", "status":"planned"},
            {"source":"src/renderer/views/HomeFoo.test.tsx", "status":"planned"},
            {"source":"src/renderer/views/Settings/parts/Y.test.tsx", "status":"planned"},
        ]
        issues = list(parity.audit_ui_coverage(components,rows))
        self.assertEqual(len(issues),2)
        self.assertIn("parts/B.test.tsx",issues[0])
        self.assertIn("Home.test.tsx",issues[1])
        rows[1]["status"]=rows[3]["status"]="verified"
        self.assertEqual(list(parity.audit_ui_coverage(components,rows)),[])

    def test_project_fixture_pack_is_available_to_both_native_clients(self):
        names = ["browse-host-directory", "command-requests", "command-responses",
                 "detect-setup-script", "notes", "procedure-envelopes", "route-projections",
                 "settings", "update-semantics", "workspace"]
        files = sorted((parity.V3 / "fixtures").glob("project-*.json"))
        self.assertEqual([path.stem for path in files], ["project-" + name for name in names])
        for path in files:
            text = path.read_text(encoding="utf-8")
            self.assertFalse(text.startswith("\ufeff"))
            self.assertEqual(json.loads(json.dumps(json.loads(text), allow_nan=False)), json.loads(text))
        android = parity.REPO / "android/app/build.gradle.kts"
        ios = parity.REPO / "ios/App/AppTests/ProtocolDecodingTests.swift"
        self.assertIn('rootProject.projectDir.resolve("../protocol/remote/v3")', android.read_text())
        self.assertIn(r'.appendingPathComponent("protocol/remote/v3/fixtures/\(name)")', ios.read_text())

    def test_stale_reference_or_missing_check_is_rejected(self):
        proof = parity.read(parity.EVIDENCE)["unicode"]
        proof["suites"]["protocol/remote/v3/unicode-string-length.test.ts"]["digest"] = "stale"
        with self.assertRaisesRegex(ValueError, "changed reference"):
            parity.proof_index({"stale": proof}, self.inventory, self.suites)
        proof["checks"] = ["packages/protocol/lengths_tests.blood#does not exist"]
        with self.assertRaisesRegex(ValueError, "test anchor missing"):
            parity.proof_index({"missing": proof}, self.inventory, self.suites)

    def test_parameterized_proofs_require_assertions_inside_the_named_test(self):
        proof = {"implementation": ["packages/protocol/workflow.blood"],
                 "checks": ["packages/protocol/workflow_tests.blood#opaque workflow ids"]}
        parity.proof_index({"property": proof}, self.inventory, self.suites)
        body = 'test "opaque workflow ids" (seed: u64) {\n    let _ = seed\n}\n'
        with patch.object(parity,"proof_file",return_value=body+'test "another" {\n    assert true\n}\n'):
            with self.assertRaisesRegex(ValueError, "no guarded assertions"):
                parity.proof_index({"empty": proof}, self.inventory, self.suites)

    def test_registration_is_not_feature_coverage(self):
        features, tests = parity.proof_index({}, self.inventory, self.suites)
        self.assertEqual(features, {})
        self.assertEqual(tests, {})
        for row in self.features["features"]:
            if row["status"] == "verified":
                self.assertTrue(row["proofs"])
        for suite in self.suites.values():
            if suite["status"] == "verified":
                self.assertEqual(suite["verifiedCases"], len(suite["cases"]))


if __name__ == "__main__":
    unittest.main()
