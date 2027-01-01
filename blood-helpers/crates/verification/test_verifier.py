"""Fast checks on the checker. Run directly with python3 -B."""

import json
import os
import runpy
import subprocess as sp
import tempfile
import tomllib
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import Mock, patch

from campaign import (
    check_campaign,
    guards,
    minimum_pairs,
    reference_count,
    selected_plan,
    tape_names,
)
from differential import distro_cli
from eligibility import applicable, selection
from evidence import (
    check_native,
    check_resources,
    check_result,
    coverage,
    unique_fields,
)
from guarded import mutations
from inventory import all_groups, resolve, rust_tests
from live_evidence import PHASES, check_live
from measurements import check_benchmarks, check_delivery, check_sample
from reference import CRATES, EXE, NATIVE, RUSTC, staged_manifest
from workspace import VERSION, build_environment


class Contracts(TestCase):
    def test_previous_receipts_cannot_certify_the_new_delivery_workloads(self):
        data = json.loads((CRATES / "evidence/darwin-arm64.json").read_text(encoding="utf-8"))
        data["format"] = 2
        data["benchmarks"].pop("delivery", None)
        data["benchmarks"].pop("live", None)
        with self.assertRaisesRegex(ValueError, "obsolete receipt format"):
            check_result(data, archive=True)
        with self.assertRaisesRegex(ValueError, "incomplete delivery benchmark"):
            check_delivery({"runs": 1})
        with self.assertRaisesRegex(ValueError, "incomplete transport timings"):
            check_live(data)

    def test_delivery_benchmarks_select_both_apis_and_verify_alternate_content(self):
        suite = runpy.run_path(str(CRATES / "bench/delivery.py"))
        variants = suite["MODES"]
        warmups = list(suite["fixtures"]("w"))
        alternate = list(suite["fixtures"]("z"))
        self.assertEqual(len(warmups), 6)
        self.assertEqual({case.name for case in warmups}, set(variants))
        for case, other in zip(warmups, alternate, strict=True):
            with self.subTest(case.name):
                self.assertEqual(len(set(variants[case.name])), 2)
                self.assertEqual(case.size, other.size)
                self.assertNotEqual(case.payload, other.payload)
                if case.name.startswith("relay_"):
                    size = int(case.name.removeprefix("relay_"))
                    self.assertEqual(len(case.payload), case.items * size)
                    self.assertTrue(all(len(line) == size for line in case.payload.splitlines(True)))

    def test_live_transport_receipt_binds_samples_and_drivers(self):
        protocol = runpy.run_path(str(CRATES / "bench/transport.py"))
        samples = {
            phase: {"cpu_ms": i, "clock_ns": i, "interrupt_wakeups": 0, "rss": 1024, "footprint": 512}
            for i, phase in enumerate(PHASES, 1)
        }
        rows = [
            {"seed": i, "quiet_ns": [4] * protocol["QUIET"], "stream_ns": [3] * protocol["STREAM"],
             "large_ns": [7] * protocol["BURST"], "samples": samples}
            for i in range(300, 303)
        ]
        images = {"blood": "1" * 64, "rust": "2" * 64}
        summary = protocol["summarize"](rows)
        live = {
            "runs": 3, "platform": "macOS", "arch": "arm64", "images": images,
            "samples": dict.fromkeys(images, rows), "summary": dict.fromkeys(images, summary),
        }
        record = {
            "cpu": "arm64", "reference": images["rust"], "drivers": {"transport": images["blood"]},
            "benchmarks": {"platform": "macOS", "live": live},
        }
        check_live(record)
        for altered in (
            {"images": {**images, "blood": "3" * 64}},
            {"summary": {**live["summary"], "rust": {**summary, "quiet_p95_ms": 42}}},
            {"samples": {**live["samples"], "blood": rows[1:]}},
            {"runs": 1},
        ):
            with patch.dict(live, altered), self.assertRaises(ValueError):
                check_live(record)
        with patch.dict(rows[0], {"stream_ns": [0] * protocol["STREAM"]}), self.assertRaises(ValueError):
            check_live(record)

    def test_linux_distro_cli_must_accept_the_documented_flag(self):
        blood = Mock(env={})
        blood.build.return_value = Path("candidate")
        refused = sp.CompletedProcess([], 1, stdout=b"", stderr=b"")
        with (
            patch("sys.platform", "linux"),
            patch("subprocess.run", return_value=refused),
            self.assertRaisesRegex(ValueError, "Linux forge"),
        ):
            distro_cli(blood, Path("work"), Path("reference"))

    def test_archive_requires_the_universal_host_and_matching_benchmark_platform(self):
        data = json.loads((CRATES / "evidence/darwin-arm64.json").read_text(encoding="utf-8"))
        for field, value in (("cpu", None), ("cpu", "x86_64"), ("platform", "linux")):
            row = {**data, field: value}
            if value is None:
                del row[field]
            with self.subTest(field, value=value), self.assertRaisesRegex(ValueError, "universal host"):
                check_result(row, archive=True)
        for field, value in (("arch", "x86_64"), ("platform", "Linux-6.0-aarch64")):
            bench = {**data["benchmarks"], field: value}
            with self.subTest(field), self.assertRaisesRegex(ValueError, "benchmark host"):
                check_result({**data, "benchmarks": bench}, archive=True)

    def test_benchmarks_use_the_checkout_compiler_when_path_is_empty(self):
        toolchains = runpy.run_path(str(CRATES / "bench/run.py"))["toolchains"]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            compiler = root / "tmp/blood-toolchain/bin" / ("blood" + EXE)
            compiler.parent.mkdir(parents=True)
            compiler.touch()
            with (
                patch("workspace.ROOT", root),
                patch("pathlib.Path.home", return_value=root),
                patch.dict(os.environ, {"PATH": ""}, clear=True),
                patch("subprocess.check_output", side_effect=[f"rustc {RUSTC}", f"blood {VERSION}"]) as call,
            ):
                self.assertEqual(toolchains()["blood"], f"blood {VERSION}")
                self.assertEqual(call.call_args.args[0], [str(compiler), "--version"])

    def test_mutation_and_baseline_use_the_same_guard_mode(self):
        with tempfile.TemporaryDirectory() as temp:
            blood = Mock(root=Path(temp))
            src = blood.root / "sample.blood"
            src.write_text("true", encoding="utf-8")
            item = {"path": src.name, "before": "true", "after": "false"}
            test = "sample.regression"
            observation = {"stop": "Failed", "detail": f"blood failure: assert failed in {test} (sample_tests.blood:7)"}
            blood.tests.return_value = {"choices": [{"name": test, "observation": observation}]}
            baseline = {"choices": [{"name": test}]}
            self.assertEqual(mutations(blood, [("sample", item, [test])], baseline), {"sample": [test]})
            blood.tests.assert_called_once_with("--guard", test, fail=True)
            self.assertEqual(src.read_text(encoding="utf-8"), "true")
            observation["detail"] = "blood trap: assertion_failed in sample.fixture at sample_tests.blood:3"
            self.assertEqual(mutations(blood, [("sample", item, [test])], baseline), {"sample": [test]})
            for detail in (
                "blood failure: assert failed in sample.helper (sample.blood:7)",
                "blood trap: index_out_of_bounds at sample_tests.blood:7",
                "invalid frame: assert failed",
            ):
                observation["detail"] = detail
                with self.subTest(detail), self.assertRaises(ValueError):
                    mutations(blood, [("sample", item, [test])], baseline)
                self.assertEqual(src.read_text(encoding="utf-8"), "true")

    def test_windows_fixture_exit_must_be_observed(self):
        finish = runpy.run_path(str(CRATES / "contracts/transport/channel.py"))["Channel"].finish
        client = Mock(ready_pid=421)
        client.child.wait.return_value = 0
        client.child.stderr.read.return_value = b""
        client.replies.get.return_value = None
        gone = Mock()
        with patch.dict(finish.__globals__, os=SimpleNamespace(name="nt"), assert_gone=gone):
            finish(client)
        gone.assert_called_once_with(421)

    def test_windows_wait_is_observational_and_fails_for_a_live_fixture(self):
        gone = runpy.run_path(str(CRATES / "contracts/transport/channel.py"))["assert_gone"]
        winapi = Mock()
        winapi.OpenProcess.return_value = 81
        winapi.WaitForSingleObject.return_value = 258
        with (
            patch.dict(gone.__globals__, os=SimpleNamespace(name="nt")),
            patch.dict("sys.modules", {"_winapi": winapi}),
        ):
            with self.assertRaisesRegex(AssertionError, "unreaped"):
                gone(421)
            winapi.OpenProcess.assert_called_once_with(0x00100000, False, 421)
            winapi.WaitForSingleObject.assert_called_once_with(81, 2000)
            winapi.CloseHandle.assert_called_once_with(81)
            winapi.WaitForSingleObject.return_value = 0
            gone(421)
            retired = OSError("pid no longer allocated")
            retired.winerror = 87
            winapi.OpenProcess.side_effect = retired
            gone(421)
            retired.winerror = 5
            with self.assertRaises(OSError):
                gone(421)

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
        self.assertEqual(len(runtime), 497)
        self.assertEqual(len(selected["darwin"]), 473)
        self.assertEqual(len(selected["linux"]), 483)
        self.assertEqual(len(selected["win32"]), 458)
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
        self.assertNotIn("router.an expired queued prompt never reaches the agent", names)
        for os_name in ("darwin", "linux", "win32"):
            active = selected_plan(links, plan, os_name, True)
            tests = {name for _, _, selected in active for name in selected}
            self.assertEqual("router.an expired queued prompt never reaches the agent" in tests, os_name != "win32")
            self.assertTrue(tests.issubset(guards(os_name, True)[0]))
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
