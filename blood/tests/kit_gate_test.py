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
        self.registry["kit-overlays"].update(menu=["Alpha","Beta","Gamma"],hover=[])
        self.registry["kit-chrome"]["icons"] = []
        sample = {"center":[85]*3,"arms":[[85]*3 for _ in range(4)],"widths":[1.5,1.75,2,2.5,3,4]}
        ink = {"equalInk":True,"distinct":True,"colorDelta":1,"maxWidthError":0.2,"reference":sample,"blood":copy.deepcopy(sample)}
        self.snapshot = {"inputs":"inputs","version":2,"comparisons":[
            {"key":"/".join(key),"dpr":scale,"uidiff":"1.1.0/r2","comparedControls":len(labels),
             "fgIoU":0.97,"maxSwatchDelta":1,"pairedStateChecks":len(kit.paired_keys(key[0],labels)), "stateChecks":len(labels)*7,"referenceFindings":[],
             "pairedExit":0,"strictExit":0,"iconInk":ink,"stateExit":0,"colorExit":0}
            for key,scale,labels in kit.expected_runs(self.registry)
        ]}

    def test_pre_upgrade_receipt_cannot_certify_cross_client_states(self):
        self.snapshot["version"] = 1
        with self.assertRaises(ValueError):
            kit.verify_receipt_data(self.snapshot,self.registry,"inputs")

    def test_paired_states_require_every_target_and_strict_fill(self):
        targets = ["Collapsed"]
        rows = [dict(name="Collapsed", state=state, status=0, fill={"oklab_de": 2.49})
                for state in ("hover", "selected", "focus", "pressed")]
        gate = {"scene": "kit-inputs", "pairedStates": rows}
        kit.verify_paired_states(gate, targets)
        for i in range(4):
            for change in ({"status":2}, {"state":"unknown"}):
                bad = copy.deepcopy(gate)
                bad["pairedStates"][i].update(change)
                with self.assertRaises(ValueError):
                    kit.verify_paired_states(bad, targets)
        rows[1]["fill"]["oklab_de"] = 2.5
        with self.assertRaises(ValueError):
            kit.verify_paired_states(gate, targets)

    def test_reference_noop_is_bound_to_the_verified_frame_and_blood_liveness(self):
        import json
        import tempfile
        prefix=b"\x89PNG\r\n\x1a\n"+bytes(4)+b"IHDR"+bytes([0,0,0,1,0,0,0,1])
        issue = "compact-button-identical-hover-and-focus"
        with tempfile.TemporaryDirectory() as work:
            folder=Path(work)/"main/mobile-pwa/dark/390x844/canvas/states/ref/search"
            folder.mkdir(parents=True)
            for name in ("rest","hover","focus","click-after"):
                (folder/(name+".png")).write_bytes(prefix)
            (folder/"focus-owner.json").write_text(json.dumps({"active":{"name":"Search"}}))
            def verify():
                return kit.verify_unchanged_response(folder,"kit-chrome","Search",
                    {"HOVER_LIVENESS","KEYBOARD_FOCUS_VISIBLE"},
                    {"source":"ref","referenceIssue":issue},folder/"rest.png","main","mobile-pwa")
            verified=verify()
            self.assertEqual(verified,{("Search","hover"):issue,("Search","focus"):issue})
            rows=[dict(name="Search",state="hover",status=2,fill={"oklab_de":5},referenceNoop=issue),
                  dict(name="Search",state="focus",status=2,referenceNoop=issue),
                  dict(name="Search",state="pressed",status=0)]
            blood=dict(label="Search",source="blood",status=0,passed=7,failed=[])
            gate={"scene":"kit-chrome","states":[blood],"pairedStates":rows}
            kit.verify_paired_states(gate,["Search"],verified=verified)
            with self.assertRaises(ValueError):
                kit.verify_paired_states(gate,["Search"])
            for index,change in [(2,dict(status=2)),(2,dict(referenceNoop=issue)),(1,dict(referenceNoop="fake")),
                                 (0,dict(fill={"status":2,"reason":"Empty visible fill"}))]:
                bad=copy.deepcopy(gate)
                bad["pairedStates"][index].update(change)
                with self.assertRaises(ValueError):
                    kit.verify_paired_states(bad,["Search"],verified=verified)
            blood.update(status=2,passed=6,failed=["KEYBOARD_FOCUS_VISIBLE"])
            with self.assertRaises(ValueError):
                kit.verify_paired_states(gate,["Search"],verified=verified)
            (folder/"focus.png").write_bytes(prefix+b"changed")
            with self.assertRaises(ValueError):
                verify()

    def test_reference_roles_keep_independent_browser_and_native_pairs(self):
        kit.verify_receipt_data(self.snapshot,self.registry,"inputs")
        self.assertEqual(len(self.snapshot["comparisons"]),100)
        rows=self.snapshot["comparisons"]
        self.assertEqual(sum(row["dpr"]==3 for row in rows),40)
        self.assertEqual(sum(row["key"].endswith("/metal") for row in rows),20)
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

    def test_crossing_overdraw_and_collapsed_widths_cannot_hide_behind_frame_iou(self):
        for key in ("arms","widths"):
            doc=copy.deepcopy(self.snapshot)
            row=next(x for x in doc["comparisons"] if x["key"].startswith("kit-chrome/icons/"))
            row["iconInk"]["blood"][key][0]=[120]*3 if key=="arms" else 1.75
            with self.subTest(key=key),self.assertRaises(ValueError):
                kit.verify_receipt_data(doc,self.registry,"inputs")
        self.registry["kit-chrome"].pop("icons")
        with self.assertRaisesRegex(ValueError,"icon coverage"):
            kit.verify_receipt_data(self.snapshot,self.registry,"inputs")

    def test_tolerant_edge_cannot_authorize_changed_images_controls_or_other_profiles(self):
        item=kit.read(kit.ROOT/"tests/kit/reviewed-edge.json")
        key=item["key"]
        kit.verified_edge(item,key,0.99658)
        with self.assertRaises(ValueError):
            kit.verified_edge(item,key.replace("webgpu","canvas"),0.99658)
        with self.assertRaises(ValueError):
            kit.verified_edge(item,key,0.995)
        for k,v in (("candidate","bad"),("reference","bad"),("profile","strict-ui"),
                    ("box",{**item["box"],"w":2}),("box",{**item["box"],"kind":"MISSING"})):
            with self.subTest(field=k),self.assertRaises(ValueError):
                kit.verified_edge({**item,k:v},key,0.998)

    def test_compact_sheet_source_diagnostics_preserve_disabled_and_mouse_guards(self):
        import json
        import tempfile
        prefix=b"\x89PNG\r\n\x1a\n"+bytes(4)+b"IHDR"+bytes([0,0,0,1,0,0,0,1])
        failures={"PRESS_DISTINCT_FROM_HOVER","DISABLED_SILENCE"}
        with tempfile.TemporaryDirectory() as work:
            folder=Path(work)/"menu/mobile-pwa"
            folder.mkdir(parents=True)
            record={"source":"ref","referenceIssue":"compact-disabled-sheet-hover"}
            verify=lambda:kit.verify_unchanged_response(folder,"kit-overlays","Beta",failures,record,folder/"rest.png")
            for name in ("rest","hover","pressed","disabled-hover","disabled-click"):
                (folder/(name+".png")).write_bytes(prefix)
            proof={"label":"Beta","opacity":0.45,"disabled":True,"hover":True,"isSheet":True,"focusable":False}
            (folder/"sheet-hover.json").write_text(json.dumps(proof))
            (folder/"states-summary.json").write_text(json.dumps({"checks":[
                {"check":"DISABLED_SILENCE","inside_px":100,"outside_px":0,"ring_px":0}]}))
            verify()
            (folder/"disabled-click.png").write_bytes(prefix+b"changed")
            with self.assertRaises(ValueError):
                verify()
            (folder/"disabled-click.png").write_bytes(prefix)
            (folder/"sheet-hover.json").write_text(json.dumps({**proof,"disabled":False}))
            with self.assertRaises(ValueError):
                verify()
            (folder/"sheet-hover.json").write_text(json.dumps(proof))
            for failure in ("MOUSE_FOCUS_RING_LEAK","KEYBOARD_FOCUS_VISIBLE"):
                with self.assertRaises(ValueError):
                    kit.original_response("kit-overlays","Beta",failures|{failure})
            record["source"]="blood"
            with self.assertRaises(ValueError):
                verify()

    def test_noop_attachment_hover_requires_the_same_reachable_mobile_reference(self):
        import json
        import tempfile
        prefix=b"\x89PNG\r\n\x1a\n"+bytes(4)+b"IHDR"+bytes([0,0,0,1,0,0,0,1])
        with tempfile.TemporaryDirectory() as work:
            root=Path(work)/"composer/mobile-pwa/dark/390x844/canvas"
            folder=root/"states/ref/add-attachment-or-capability"
            folder.mkdir(parents=True)
            label="Add attachment or capability"
            record={"source":"ref","referenceIssue":"compact-add-identical-hover"}
            def check(source=record):
                kit.verify_unchanged_response(folder,"kit-buttons",label,{"HOVER_LIVENESS"},source,
                    folder/"rest.png","composer","mobile-pwa")
            node={"x":30,"y":50,"w":32,"h":32,"label":label}
            (root/"reference.json").write_text(json.dumps([node]))
            hit={"x":46,"y":66,"trusted":True,"enabled":True,"hover":True,"role":"button"}
            for file in ("hover","rest"):
                (folder/(file+".png")).write_bytes(prefix)
            proof=folder/"pointer-owner.json"
            proof.write_text(json.dumps(hit))
            check()
            with self.assertRaises(ValueError):
                check({**record,"source":"blood"})
            for field,value in (("x",14),("trusted",False),("hover",False),("enabled",False),("role","link")):
                proof.write_text(json.dumps({**hit,field:value}))
                with self.subTest(field=field),self.assertRaises(ValueError):
                    check()
            proof.write_text(json.dumps(hit))
            (folder/"hover.png").write_bytes(prefix+b"changed")
            with self.assertRaises(ValueError):
                check()
            with self.assertRaises(ValueError):
                kit.original_response("kit-buttons",label,{"HOVER_LIVENESS"},"composer","desktop-pwa")

    def test_tool_identity_requires_native_analysis_fingerprint(self):
        valid = {
            "analysis": {
                "uidiff_version": "1.1.0",
                "algo_rev": 2,
                "config_hash": "a" * 64,
                "fingerprint_sha256": "b" * 64,
            }
        }
        self.assertEqual(kit.tool_identity(valid), "1.1.0/r2")
        for patch in (
            {"uidiff_version": ""},
            {"algo_rev": 1},
            {"algo_rev": True},
            {"config_hash": "short"},
            {"fingerprint_sha256": "short"},
        ):
            bad = {"analysis": {**valid["analysis"], **patch}}
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                kit.tool_identity(bad)

    def test_reviewed_metal_frost_tint_is_bound_to_exact_electron_light_hints(self):
        manifest=kit.read(kit.ROOT/"tests/kit/reviewed-hint-tint.json")
        self.assertEqual(set(manifest["samples"]), {
            "kit-chrome/main/electron/light/1280x800/metal/hints/new-thread",
            "kit-chrome/main/electron/light/1280x800/metal/hints/rail-settings",
            "kit-chrome/main/electron/light/1280x800/metal/hints/show-sidebar",
        })
        for key,item in manifest["samples"].items():
            context,slot=key.split("/hints/")
            kit.verified_hint_tint(item,context,slot,2,manifest["uidiff"],item["tints"],0.996)
            for override in ({"reference":"bad"},{"candidate":"bad"},{"maxChannelDelta":3},{"tints":[[250,250,253],[251,253,253]]}):
                with self.assertRaises(ValueError):
                    kit.verified_hint_tint({**item,**override},context,slot,2,manifest["uidiff"],item["tints"],0.996)
            for args in [
                (context.replace("light","dark"),slot,2,manifest["uidiff"],item["tints"],0.996),
                (context,"rail-home",2,manifest["uidiff"],item["tints"],0.996),
                (context,slot,3,manifest["uidiff"],item["tints"],0.996),
                (context,slot,2,"unknown",item["tints"],0.996),
                (context,slot,2,manifest["uidiff"],[[250,250,253],[251,253,253]],0.996),
                (context,slot,2,manifest["uidiff"],item["tints"],0.994),
            ]:
                with self.assertRaises(ValueError):
                    kit.verified_hint_tint(item,*args)

    def test_only_two_webgpu_frosted_frames_can_repeat_with_quantization_noise(self):
        item=kit.read(kit.ROOT/"tests/kit/reviewed-hint-column.json")
        replay={"candidate":"1"*64,"pixels":80}
        self.assertEqual(kit.reviewed_material({**item,"replay":replay}),item)
        for key in ["unrelated",item["key"].replace("webgpu","canvas")]:
            with self.assertRaises(ValueError):
                kit.reviewed_material({**item,"key":key,"replay":replay})
        for pixels in (-1,4097):
            with self.assertRaises(ValueError):
                kit.reviewed_material({**item,"replay":{**replay,"pixels":pixels}})
        with self.assertRaises(ValueError):
            kit.reviewed_material({**item,"candidate":"a"*64,"replay":replay})

    def test_supplemental_single_column_is_bound_to_the_actual_tool_and_edge(self):
        item=kit.read(kit.ROOT/"tests/kit/reviewed-hint-column.json")
        key,slot=item["key"].split("/hints/")
        args=(key,slot,2,item["uidiff"],0.999)
        kit.verified_hint_column(item,*args)
        for override in ({"w":2},{"diff_px":12},{"max_delta":10},{"x":181}):
            with self.assertRaises(ValueError):
                kit.verified_hint_column({**item,"box":{**item["box"],**override}},*args)
        for field,value in enumerate(("other","other",3,"unknown",0.995)):
            copy=list(args)
            copy[field]=value
            with self.assertRaises(ValueError):
                kit.verified_hint_column(item,*copy)

    def test_delayed_hints_require_separate_ink_on_every_real_rail_slot(self):
        names=["rail-home","rail-search","Search","Show sidebar","Collapse footer"]
        hints=[{"label":name,"passed":True,"material":True,"ink":[120,97],"tints":[[251,251,253],[250,251,252]],"iou":0.997,"colorExit":0,"strictExit":0}
               for name in names if name!="Search"]
        kit.verify_hints(hints,names,2)
        with self.assertRaisesRegex(ValueError,"tooltip tint changed"):
            kit.verify_hints([{**hints[0],"tints":[[250,251,252],[255]*3]},*hints[1:]],names,2)
        for incomplete in [hints[1:],hints[::-1],[*hints, hints[0]]]:
            with self.assertRaisesRegex(ValueError,"incomplete rail hints"):
                kit.verify_hints(incomplete,names,2)
        for invalid in [{"material":False},{"ink":[0,100]},{"ink":[120,0]},{"iou":0.9599},{"passed":False}]:
            with self.assertRaisesRegex(ValueError,"missing delayed tooltip"):
                kit.verify_hints([{**hints[0],**invalid},*hints[1:]],names,2)

    def test_reference_chrome_requires_a_named_original_and_all_observed_states(self):
        fail={"HOVER_LIVENESS","KEYBOARD_FOCUS_VISIBLE"}
        diag,states=kit.original_response("kit-chrome","Filter threads",fail,"main","mobile-pwa")
        self.assertEqual(diag,"compact-button-identical-hover-and-focus")
        self.assertEqual(set(states),{"rest","hover","focus","click-after"})
        for name,codes,variant,surface in (
            ("Filter threads",fail,"main","desktop-pwa"),("Filter threads",fail,"indicators","mobile-pwa"),
            ("Search",fail|{"MOUSE_FOCUS_RING_LEAK"},"main","mobile-pwa"),
            ("Search",fail|{"DISABLED_SILENCE"},"main","mobile-pwa"),
            ("refine",fail,"main","mobile-pwa"),("Search",{"HOVER_LIVENESS"},"main","mobile-pwa")):
            with self.subTest(name=name,codes=codes),self.assertRaises(ValueError):
                kit.original_response("kit-chrome",name,codes,variant,surface)
        row=next(r for r in self.snapshot["comparisons"] if r["key"].startswith("kit-chrome/main/mobile-pwa/"))
        row["referenceFindings"]=[{"source":"blood","status":2,"failed":list(fail),"label":"Action",
                                   "passed":5,"referenceIssue":diag}]
        with self.assertRaises(ValueError):
            kit.verify_receipt_data(self.snapshot,self.registry,"inputs")
        row["referenceFindings"][0]["source"]="ref"
        with self.assertRaises(ValueError):
            kit.verify_receipt_data(self.snapshot,self.registry,"inputs")

    def test_toolbar_and_sidebar_prove_real_pointer_and_tab_landing_on_the_same_instance(self):
        import json
        import tempfile
        names=[("rail","Search"),("header","Search")]
        tree=[{"label":"Search","x":x,"y":0,"w":24,"h":24} for x in (4,28)]
        point={"x":40,"y":12,"role":"button","name":"Search","wrapper":False}
        with tempfile.TemporaryDirectory() as work:
            folder=Path(work)
            def check(hit,focus):
                (folder/"focus-owner.json").write_text(json.dumps({"first":point,"active":{**point,**focus}}))
                proof={**point,"trusted":True,"hover":True,"enabled":True,**hit}
                (folder/"pointer-owner.json").write_text(json.dumps(proof))
                kit.chrome_owner(folder,names,"header",tree)
            check({},{})
            for k,v in (("x",16),("trusted",False),("role","link"),("enabled",False),("hover",False)):
                with self.subTest(k=k),self.assertRaises(ValueError):
                    check({k:v},{})
            for k,v in (("x",16),("wrapper",True),("role","textbox")):
                with self.subTest(k=k),self.assertRaises(ValueError):
                    check({},{k:v})

    def test_variant_owners_are_distinct_and_breakpoint_specific(self):
        spec={"desktop":[{"name":"rail","label":"Search"},{"name":"nav","label":"Search"}],"compact":["Search"]}
        self.assertEqual(kit.layout_owners(spec,"mobile-pwa"),[("Search","Search")])
        self.assertEqual(kit.layout_owners(spec,"electron"),[("rail","Search"),("nav","Search")])
        self.assertEqual(kit.layout_owners(spec,"desktop-pwa"),kit.layout_owners(spec,"electron"))
        with self.assertRaises(ValueError):
            kit.layout_owners(["Duplicate key","duplicate-key"],"electron")
        with self.assertRaises(ValueError):
            kit.layout_owners(["../escape"],"mobile-pwa")

    def test_interactions_are_required_per_owner(self):
        for field in ("stateChecks","comparedControls"):
            doc=copy.deepcopy(self.snapshot)
            doc["comparisons"][-1][field]-=1
            with self.subTest(field=field), self.assertRaises(ValueError):
                kit.verify_receipt_data(doc,self.registry,"inputs")
        self.registry["kit-inputs"]["main"]=[]
        with self.assertRaisesRegex(ValueError,"interactive controls"):
            kit.verify_receipt_data(self.snapshot,self.registry,"inputs")

    def test_every_parity_gate_module_invalidates_cached_receipts(self):
        inputs=set(kit.receipt_inputs())
        for name in ("control-typography","contact-sheet","control-geometry","scene-report",
                     "ui-diff","visual-controls","state-fill"):
            self.assertIn(kit.ROOT/"tests"/(name+".mjs"),inputs)


if __name__=="__main__":
    unittest.main()
