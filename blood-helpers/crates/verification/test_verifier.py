"""Fast checks on the checker. Run directly with python3 -B."""

import json
import runpy
import subprocess as sp
import tomllib
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import Mock, patch

from campaign import check_campaign, guards, minimum_pairs, reference_count, tape_names
from eligibility import applicable, selected_plan, selection
from evidence import (
    check_native,
    check_resources,
    check_result,
    coverage,
    unique_fields,
)
from inventory import all_groups, resolve, rust_tests
from measurements import check_benchmarks, check_sample
from reference import CRATES, NATIVE, staged_manifest
from workspace import build_environment


class Contracts(TestCase):
    def test_windows_preserves_the_modern_msvc_and_sdk_layout(self):
        # Windows Python uppercases os.environ keys. A lone VCINSTALLDIR
        # tells Clang to look in the legacy VC/bin directory.
        tools = {
            "VCINSTALLDIR": r"C:\Program Files\VS\VC",
            "VCToolsInstallDir": r"C:\Program Files\VS\VC\Tools\MSVC\14.52.37025",
            "WindowsSdkDir": r"C:\Program Files (x86)\Windows Kits\10",
            "WindowsSDKVersion": "10.0.26100.0",
            "SystemRoot": r"C:\Windows",
            "PATH": r"C:\Program Files\VS\VC\Tools\MSVC\14.52.37025\bin\Hostx64\x64",
        }
        source = {**tools, "GITHUB_TOKEN": "fixture", "HOME": "private", "PORACODE_BASE_DIR": "private"}
        uppercase = {k.upper(): v for k, v in source.items()}
        self.assertEqual(build_environment(uppercase, windows=True), tools)
        self.assertEqual(build_environment(source, windows=True), tools)
        self.assertNotIn("PATH", build_environment({"Path": "/fixture"}, windows=False))

    def test_isolated_hello_manifest_keeps_the_rust_profile_and_lints(self):
        project = tomllib.loads((NATIVE / "Cargo.toml").read_text(encoding="utf-8"))
        slot = "crates/poracode-hello"
        fixture = tomllib.loads(staged_manifest(slot))
        workspace = fixture["workspace"]
        self.assertEqual(workspace["members"], [slot])
        self.assertEqual(workspace["lints"], project["workspace"]["lints"])
        self.assertEqual(workspace["package"], project["workspace"]["package"])
        for key, value in project["profile"]["release"].items():
            if key != "package":
                self.assertEqual(fixture["profile"]["release"][key], value)
        self.assertNotIn("package", fixture["profile"]["release"])
        self.assertEqual(workspace["dependencies"], {"sha2": project["workspace"]["dependencies"]["sha2"]})

    def test_receipt_rejects_repeated_nested_fields(self):
        with self.assertRaises(ValueError):
            json.loads('{"pairs":{"base":0,"base":1757}}', object_pairs_hook=unique_fields)

    def test_consumed_frames_keep_exact_types(self):
        helpers = runpy.run_path(str(CRATES / "contracts/transport/channel.py"))
        client = helpers["Channel"]
        peer = Mock(mode="one-shot", root=Path("tmp"))
        peer.recv.side_effect = [{**helpers["GREETING"], "protocolVersion": True}, {"kind": "ready", "pid": 2}]
        with self.assertRaises(AssertionError):
            client.start(peer, "echo")
        peer.recv.side_effect = [{"kind": "written", "writeId": True}]
        with self.assertRaises(AssertionError):
            client.written(peer, 1, {})

    def test_boolean_is_not_a_number_inside_a_reply(self):
        check = runpy.run_path(str(CRATES / "contracts/base/cases.py"))["check"]
        for left, right in ((True, 1), (False, 0), (0, 0.0), (-0.0, 0.0)):

            def reply(value):
                return sp.CompletedProcess(
                    [], 0, stdout=json.dumps({"value": [value]}).encode() + b"\n", stderr=b""
                )

            with (
                self.subTest(left=left),
                patch.dict(check.__globals__, fixtures=lambda: [{"op": "fields"}]),
                patch("subprocess.run", side_effect=[reply(left), reply(right)]),
                self.assertRaises(AssertionError),
            ):
                check(Path("rust"), Path("blood"))

    def test_native_eligibility_matches_rust_cfg(self):
        runtime = {k for k, v in rust_tests().items() if v[0] != "winres"}
        selected = {
            os: {k for k in runtime if applicable(k, os, staged=True)} for os in ("linux", "darwin", "win32")
        }
        self.assertEqual(len(runtime), 496)
        self.assertEqual(len(selected["darwin"]), 472)
        self.assertEqual(len(selected["linux"]), 482)
        self.assertEqual(len(selected["win32"]), 457)
        self.assertEqual(selected["linux"] | selected["win32"], runtime)
        self.assertTrue(selected["darwin"] < selected["linux"])
        self.assertNotIn(
            "poracode-paths/tests/containment.rs::case_and_separator_aliases_stay_contained", selected["darwin"]
        )
        self.assertNotIn(
            "poracode-paths/tests/linux_mutations.rs::create_file_new_creates_and_writes", selected["win32"]
        )
        self.assertFalse(
            applicable(
                "poracode-hello/src/backend/tests.rs::staged_bundle_matches_host_contract",
                "darwin",
                staged=False,
            )
        )

    def test_discovery_has_exactly_one_named_guard_per_runtime_declaration(self):
        links, plan = resolve(all_groups(), CRATES)
        self.assertEqual(set(links), {key for key, entry in rust_tests().items() if entry[0] != "winres"})
        self.assertEqual(len({entry["test"] for entry in links.values()}), len(links))
        self.assertTrue(all(entry["mutations"] for entry in links.values()))
        self.assertEqual(len({label for label, _, _ in plan}), len(plan))

    def test_native_assignments_exclude_unreachable_windows_mutants(self):
        links, plan = resolve(all_groups(), CRATES)
        target = selection(links, "win32", True)
        windows = selected_plan(links, plan, "win32", True)
        names = {name for _, _, tests in windows for name in tests}
        self.assertIn("paths.rename_race_never_escapes_the_root", names)
        self.assertIn("hello.windows_probe_is_hidden_and_bounds_output_and_exit", names)
        self.assertNotIn("paths.create_file_new_creates_and_writes", names)
        self.assertTrue(set(target["verified"].values()).issubset(names))
        mac = selection(links, "darwin", True)
        self.assertEqual(len(mac["portable"]), 23)
        self.assertEqual(list(mac["excluded"].values()), ["target OS"])
        self.assertTrue(
            set(mac["portable"]).issubset(
                set(target["verified"]) | set(selection(links, "linux", True)["verified"])
            )
        )

    def test_no_mapping_before_a_named_assertion_failure(self):
        source = "poracode-custody/src/lib.rs::test"
        links = {source: {"test": "custody.test", "mutations": ["base/1", "base/2"]}}
        baseline = {"choices": [{"name": "custody.test"}]}
        with self.assertRaises(ValueError):
            coverage(links, {"base/1": ["custody.test"], "base/2": ["other"]}, baseline, staged=True)
        verified = coverage(
            links, {"base/1": ["custody.test"], "base/2": ["custody.test"]}, baseline, staged=True
        )
        self.assertEqual(verified["verified"], {source: "custody.test"})

    def test_partial_runs_cannot_be_certified(self):
        groups = all_groups()
        tests, properties = guards("darwin", True)
        campaign = {
            "platform": "darwin",
            "staged": True,
            "seeds": 150,
            "casesPerTape": 250,
            "rustTests": reference_count("darwin", True),
            "guarded": len(tests),
            "properties": len(properties),
            "tapes": len(tape_names(groups)),
            "pairs": {g: minimum_pairs(g, "darwin", True) for g in groups},
        }
        check_campaign(campaign, groups)
        for field in ("rustTests", "guarded", "properties", "tapes", "seeds", "casesPerTape"):
            with self.subTest(field), self.assertRaises(ValueError):
                check_campaign({**campaign, field: 1}, groups)
        with self.assertRaises(ValueError):
            check_campaign({**campaign, "pairs": {**campaign["pairs"], "base": 1}}, groups)
        with self.assertRaises(ValueError):
            check_result(campaign, archive=True)
        with self.assertRaises(ValueError):
            check_native({})
        with self.assertRaises(ValueError):
            check_native({"fake": {"objects": 1}})

    def test_resource_checks_require_the_built_images(self):
        names = {v[2] for v in rust_tests().values() if v[0] == "winres"}
        cases = sorted(names - {"windows_loads_the_icon", "windows_reads_the_version_strings"})
        with self.assertRaises(ValueError):
            check_resources(
                {"passed": cases, "excluded": sorted(names - set(cases)), "mutated": cases, "images": []},
                "darwin",
            )

    def test_rates_must_agree_with_raw_elapsed_time_and_item_count(self):
        sample = {
            "items": 100,
            "bytes": 42,
            "checksum": 123,
            "work_ms": 1,
            "wall_ms": 2,
            "user_ms": 0.8,
            "system_ms": 0.2,
            "cpu_ms": 1.0,
            "peak_bytes": 1048576,
            "ns_per_item": 10000,
            "rate": 100000,
        }
        check_sample(sample, 100, 42, 100, 123)
        for field in ("rate", "items", "bytes", "checksum", "work_ms", "cpu_ms", "ns_per_item"):
            with self.subTest(field), self.assertRaises(ValueError):
                check_sample({**sample, field: sample[field] * 2}, 100, 42, 100, 123)
        with self.assertRaises(ValueError):
            check_benchmarks({"runs": 1, "workloads": {}})


if __name__ == "__main__":
    main()
