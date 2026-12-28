"""Lock the complete kit matrix independently of the current progress."""
import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1] / "scripts"))
import kit_gate as kit


class KitGateTest(unittest.TestCase):
    def setUp(self):
        self.registry = {key: {"main":[] if key in {"kit-tokens","kit-surfaces"} else ["Action"]}
                         for key in kit.SCENES}
        self.registry["kit-overlays"]["confirm"] = ["Approve","Cancel"]
        self.snapshot = {"inputs":"inputs","version":1,"comparisons":[
            {"key":"/".join(key),"dpr":scale,"uidiff":"a"*64,"comparedControls":len(labels),
             "fgIoU":0.97,"maxSwatchDelta":1,"stateChecks":len(labels)*7,
             "pairedExit":0,"strictExit":0,"stateExit":0,"colorExit":0}
            for key,scale,labels in kit.expected_runs(self.registry)
        ]}

    def test_reference_roles_keep_independent_browser_and_native_pairs(self):
        kit.verify_receipt_data(self.snapshot,self.registry,"inputs")
        self.assertEqual(len(self.snapshot["comparisons"]),70)
        rows=self.snapshot["comparisons"]
        self.assertEqual(sum(row["dpr"]==3 for row in rows),28)
        self.assertEqual(sum(row["key"].endswith("/metal") for row in rows),14)
        self.assertTrue(all("/mobile-pwa/" in row["key"] for row in rows if row["dpr"]==3))

    def test_absence_or_duplicate_cannot_stand_in_for_another_platform(self):
        for duplicated in (True,False):
            doc=copy.deepcopy(self.snapshot)
            doc["comparisons"].pop()
            if duplicated:
                doc["comparisons"].append(doc["comparisons"][0])
            with self.assertRaises((ValueError, KeyError)):
                kit.verify_receipt_data(doc,self.registry,"inputs")

    def test_red_stale_mismatched_and_low_overlap_inputs_cannot_publish(self):
        with self.assertRaises(ValueError):
            kit.verify_receipt_data(self.snapshot,self.registry,"changed")
        for field,value in (("fgIoU",0.959),("pairedExit",2),("colorExit",2),("stateExit",2),
                            ("strictExit",2),("uidiff",""),("dpr",3),("maxSwatchDelta",2)):
            doc=copy.deepcopy(self.snapshot)
            doc["comparisons"][0][field]=value
            with self.subTest(field=field), self.assertRaises(ValueError):
                kit.verify_receipt_data(doc,self.registry,"inputs")

    def test_original_state_diagnostics_require_identical_pictures_and_do_not_apply_to_blood(self):
        import tempfile
        prefix=b"\x89PNG\r\n\x1a\n"+bytes(4)+b"IHDR"+bytes([0,0,0,1,0,0,0,1])
        failures={"PRESS_DISTINCT_FROM_HOVER"}
        with tempfile.TemporaryDirectory() as work:
            folder=Path(work)
            rest=folder/"rest.png"
            for name in ("rest","hover","pressed"):
                (folder/(name+".png")).write_bytes(prefix)
            record={"source":"ref","referenceIssue":"switch-identical-press"}
            verify=lambda:kit.verify_unchanged_response(folder,"kit-inputs","Enable alerts",failures,record,rest)
            verify()
            (folder/"pressed.png").write_bytes(prefix+b"changed")
            with self.assertRaises(ValueError):
                verify()
            (folder/"pressed.png").write_bytes(prefix)
            record["source"]="blood"
            with self.assertRaises(ValueError):
                verify()
            record["source"]="ref"
            failures.add("MOUSE_FOCUS_RING_LEAK")
            with self.assertRaises(ValueError):
                verify()
        with self.assertRaises(ValueError):
            kit.original_response("kit-inputs","Name",{"DISABLED_SILENCE"})

    def test_interactions_are_required_per_owner(self):
        for field in ("stateChecks","comparedControls"):
            doc=copy.deepcopy(self.snapshot)
            doc["comparisons"][-1][field]-=1
            with self.subTest(field=field), self.assertRaises(ValueError):
                kit.verify_receipt_data(doc,self.registry,"inputs")
        self.registry["kit-inputs"]["main"]=[]
        with self.assertRaisesRegex(ValueError,"interactive controls"):
            kit.verify_receipt_data(self.snapshot,self.registry,"inputs")


if __name__=="__main__":
    unittest.main()
