"""Verify Wave 2C test inventory, concrete mutations and independent paired images.

The computer-use handshake includes live TCC and lock state. Do not copy
one builder's runtime permission values into the contract of another one.
"""

import argparse
import hashlib
import json
import math
import platform
import re
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
HELPER = HERE.parent
HELPERS = HELPER.parent
REPO = HELPERS.parent
RUST = REPO / "native/computer-use-helper"
PROOF = HELPER / "evidence"
PLATFORMS = ("darwin", "linux", "windows")
TEST = re.compile(r"#\[(?:tokio::)?test\]\s*(?:#\[[^\n]*\]\s*)*(?:pub )?(?:async )?fn (\w+)")
VERSION = ("0.5.1", 4, 1)


def inventory():
    names = set()
    for path in sorted(RUST.rglob("*.rs")):
        source = path.read_text(encoding="utf-8")
        tests = TEST.findall(source)
        if len(tests) != source.count("#[test]") + source.count("#[tokio::test"):
            raise ValueError(f"{path.name}: unrecognized Rust test attribute")
        for test in tests:
            key = path.relative_to(RUST).as_posix() + "::" + test
            if key in names:
                raise ValueError("ambiguous test " + key)
            names.add(key)
    return names


def cli_flags():
    return {
        flag
        for source in (RUST / "src").rglob("*.rs")
        for flag in re.findall(r'"(--[a-z][a-z0-9-]+)"', source.read_text(encoding="utf-8"))
    }


def actions():
    source = (RUST / "src/host/dispatcher.rs").read_text(encoding="utf-8")
    dispatch = source.split("pub fn dispatch_request(", 1)[1].split("#[cfg(test)]", 1)[0]
    arms = re.findall(r'^        ((?:"[a-z_]+"(?: \| )?)+) => ', dispatch, re.MULTILINE)
    return {action for arm in arms for action in re.findall(r'"([a-z_]+)"', arm)}


def source_order(candidates):
    # WindowsPath compares case-insensitively. Hash original path components
    # in the same case-sensitive order everywhere, including Cargo.toml.
    return sorted(candidates, key=lambda path: path.parts)


def sources(arm):
    candidates = []
    if arm == "rust":
        candidates.extend(RUST.rglob("*"))
        candidates.extend(RUST.parent / file for file in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"))
    else:
        for folder in (HELPER, HELPERS / "common", HELPERS / "process"):
            candidates.extend(folder.rglob("*"))
        candidates.extend([HELPERS / "package.lock", HELPERS / "scripts/verify_computer_use.py"])
    h = hashlib.sha256()
    for p in source_order(candidates):
        if not p.is_file() or set(p.relative_to(REPO).parts).intersection(
            {"vendor", "__pycache__", "evidence"}
        ):
            continue
        if p.suffix not in (
            ".c",
            ".m",
            ".cpp",
            ".h",
            ".rs",
            ".blood",
            ".in",
            ".py",
            ".toml",
            ".lock",
            ".json",
            ".ndjson",
        ):
            continue
        if p.is_symlink():
            raise ValueError("linked proof input " + p.name)
        h.update(p.relative_to(REPO).as_posix().encode() + b"\0")
        h.update(hashlib.sha256(p.read_bytes()).digest())
    return h.hexdigest()


def read(path):
    def unique(rows):
        value = dict(rows)
        if len(value) != len(rows):
            raise ValueError(f"duplicate key in {path.name}")
        return value

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)


def obligations(mapping):
    # Bind a successful mutation to the exact obligations it ran for. A
    # subsequent reassignment invalidates that receipt, even when both
    # mutation ids exist and both named tests passed.
    by_case = {}
    for group in ("rustTests", "flags", "actions"):
        for item, cases in mapping[group].items():
            for case in cases:
                by_case.setdefault(case, []).append(f"{group}/{item}")
    return {case: sorted(names) for case, names in by_case.items()}


def check_changes(directory):
    import mutations

    evidence = read(directory / "mutations.json")
    if not evidence["environment"]["compiler"].startswith("blood 0.0.28 "):
        raise ValueError("unexpected mutation toolchain")
    known = {}
    for key, test, test_file, path, original, mutant in mutations.cases(HELPER):
        known[key] = mutations.receipt(HELPER, key, test, test_file, path, original, mutant)
    recorded = {
        key: {k: v for k, v in record.items() if k != "obligations"}
        for key, record in evidence["killed"].items()
    }
    if known != recorded:
        bad = sorted(k for k in set(known) | set(recorded) if known.get(k) != recorded.get(k))
        raise ValueError(f"missing or stale mutation evidence: {bad}")
    return evidence["killed"]


def check_inventory(directory):
    killed = check_changes(directory)
    mapping = read(directory / "ledger.json")
    if mapping["version"] != 1 or tuple(mapping["contract"]) != VERSION:
        raise ValueError("stale ledger contract")
    expected = {"rustTests": inventory(), "flags": cli_flags(), "actions": actions()}
    if len(expected["rustTests"]) < 268 or len(expected["flags"]) < 7 or len(expected["actions"]) < 20:
        raise ValueError("incomplete discovery of Rust contract")
    used = set()
    for group, actual in expected.items():
        if set(mapping[group]) != actual:
            raise ValueError(f"stale {group}: " + str(sorted(set(mapping[group]) ^ actual)))
        for test, names in mapping[group].items():
            if (
                not isinstance(names, list)
                or not names
                or len(set(names)) != len(names)
                or not set(names) <= killed.keys()
            ):
                raise ValueError(f"{test}: require successful behavioral mutations")
            used.update(names)
    if used != killed.keys():
        raise ValueError("unreferenced mutation cases: " + str(sorted(killed.keys() - used)))
    expected_cases = obligations(mapping)
    stale = sorted(case for case, record in killed.items() if record.get("obligations") != expected_cases[case])
    if stale:
        raise ValueError(f"stale mutation mapping: {stale}")
    return len(expected["rustTests"]), len(killed)


def check_pairs(data):
    cases = data["cases"]
    if data["total"] != sum(cases.values()) or not all(type(v) is int and v > 0 for v in cases.values()):
        raise ValueError("bad paired case counts")
    if data["rust"] == data["blood"] or any(
        not re.fullmatch("[0-9a-f]{64}", data[k]) for k in ("rust", "blood")
    ):
        raise ValueError("not independent reference and release images")
    for key in [
        "hello.bare",
        "protocol.v1",
        "stdio.broken-pipe",
        "stdio.partial-utf8",
        "ndjson.hello",
        "ndjson.cancel",
        "ndjson.locked_use_begin",
        "ndjson.locked_use_end",
        "ndjson.locked_use_status",
    ]:
        if key not in cases:
            raise ValueError("missing " + key)
    if sum(n for k, n in cases.items() if k.startswith("malformed.")) < 20:
        raise ValueError("partial malformed input corpus")
    if cases.get("stdio.burst", 0) < 512 or cases.get("stdio.large", 0) < 2:
        raise ValueError("incomplete admission test")
    for action in actions() - {"list_windows", "shutdown"}:
        if not cases.get("ndjson." + action):
            raise ValueError("missing protocol coverage for " + action)
    if not cases.get("stdio.2") or not cases.get("stdio.3"):
        raise ValueError("missing shutdown replies")
    check_fixtures(data, cases)
    if data["system"] == "Darwin":
        if cases.get("darwin.pause-v1", 0) < 9 or cases.get("darwin.list_windows", 0) < 1:
            raise ValueError("missing Mac integration evidence")
        for name in ("click", "drag", "press_key", "scroll", "type_text", "get_window_state", "find_elements"):
            if not cases.get("mock." + name):
                raise ValueError("missing paired mock action " + name)
        from input_cases import corpus

        if sum(v for name, v in cases.items() if name.startswith("mock.")) < 37 + sum(1 for _ in corpus()):
            raise ValueError("incomplete paired request corpus")


def check_fixtures(data, cases):
    drivers = data["drivers"]
    if (
        set(drivers) != {"rust", "blood", "mock"}
        or not all(re.fullmatch("[0-9a-f]{64}", v) for v in drivers.values())
        or len({*drivers.values(), data["rust"], data["blood"]}) != 5
    ):
        raise ValueError("use independent drivers and release images")
    if len(data["fixtures"]) < 30 or not all(
        cases.get("fixture." + k, 0) >= 5 for k in ("png", "jpeg", "tree", "render", "prefer", "find")
    ):
        raise ValueError("partial image or tree corpus")
    expected = {(task, n) for task in ("tree", "render", "prefer", "find") for n in (1, 2, 6, 25, 5000)}
    actual = {(item["task"], item["nodes"]) for item in data["fixtures"] if "task" in item}
    if not expected <= actual:
        raise ValueError("missing tree fixture")
    for fmt in ("png", "jpeg"):
        for width, limit in ((64, 0), (512, 0), (512, 256), (1920, 1280), (3840, 1280)):
            images = [
                item
                for item in data["fixtures"]
                if item.get("format") == fmt and item["width"] == width and item["limit"] == limit
            ]
            if len(images) != 1:
                raise ValueError("missing or duplicate image fixture")
            (image,) = images
            if image["identical"] is not True:
                psnr = image["psnr"]
                if (
                    (fmt == "png" and limit == 0)
                    or not isinstance(psnr, (int, float))
                    or not math.isfinite(psnr)
                    or psnr < (36 if fmt == "png" else 30)
                ):
                    raise ValueError("invalid decoded image comparison")


def check_reference(data, system):
    from rust_suite import SMOKE

    tests = data["referenceTests"]
    own = {"darwin": "macos", "windows": "windows", "linux": "linux"}[system]
    library, protocol, integration = [], [], []
    for key in inventory():
        file, name = key.split("::")
        if file == "tests/protocol_roundtrip.rs":
            protocol.append(name)
        if file == f"tests/{SMOKE[data['system']]}.rs" and data["hostedWindow"]:
            integration.append(name)
        if not file.startswith("src/"):
            continue
        if any(file.startswith(f"src/backend/{os}/") for os in {"macos", "windows", "linux"} - {own}):
            continue
        if name == "leaves_minimized_pointer_validation_to_the_windows_backend" and own != "windows":
            continue
        # A leaf name can be shared by independent tests in two modules.
        module = Path(file).with_suffix("").parts[1:]
        if module[-1] == "mod":
            module = module[:-1]
        library.append("::".join((*module, "tests", name)))
    if sorted(tests["library"]) != sorted(library):
        raise ValueError("incomplete platform library tests")
    if sorted(protocol) != tests["protocol"] or sorted(integration) != tests["platform"]:
        raise ValueError("incomplete original integration tests")


def check_receipt(data, system):
    if (
        data["system"].lower() != system
        or data["source"] != sources("blood")
        or data["reference"] != sources("rust")
    ):
        raise ValueError(f"stale {system} qualification")
    check_pairs(data)
    check_reference(data, system)
    if data["toolchain"] != "0.0.28" or tuple(data["contract"]) != VERSION:
        raise ValueError("unexpected compiler or protocol version")
    for action in ("replays_protocol_v1_fixture", "hello_flag_emits_bare_handshake"):
        if data["cases"].get("original." + action) != 1:
            raise ValueError("missing original executable test " + action)
    if system == "darwin":
        image = data["universal"]
        if image["arm64"] != {key: data[key] for key in ("blood", "rust")}:
            raise ValueError("unverified arm64 slice")
        images = [
            image["image"],
            *(image[arch][key] for arch in ("arm64", "x86_64") for key in ("blood", "rust")),
        ]
        if len(set(images)) != 5 or not all(re.fullmatch("[0-9a-f]{64}", v) for v in images):
            raise ValueError("expected independent binaries for each architecture")
    if system != "darwin" and not data.get("hostedWindow"):
        raise ValueError("missing hosted window comparison")


def check_benchmarks(data, performance):
    if (
        performance["order"] != ["rust", "blood"]
        or performance["runs"] < 7
        or performance["blood"] != data["toolchain"]
        or performance["arch"] != data["arch"]
    ):
        raise ValueError("unexpected performance environment")
    names = {"version", "hello", "roundtrip", "tree", "png-1920", "png-3840", "jpeg-1920", "jpeg-3840"}
    if set(performance["rows"]) != names:
        raise ValueError("missing benchmark task")
    for j, key in enumerate(performance["order"]):
        binary = performance["binaries"][j]
        if (
            binary["sha256"] != data[key]
            or binary["strippedBytes"] <= 0
            or binary["fixtureSha256"] != data["drivers"][key]
        ):
            raise ValueError("wrong release measured")
        for task, row in performance["rows"].items():
            values = row["observations"][j]
            expected = 1 if task in ("hello", "version") else 500 if task == "roundtrip" else 21
            if len(values) != performance["runs"] or not all(v["iterations"] == expected for v in values):
                raise ValueError("missing observations for " + task)
            for metric in ("medianMs", "p95Ms", "peakMiB", "wallMs", "cpuMs", "outputBytes"):
                observed = [v[metric] for v in values]
                if not all(math.isfinite(x) and x > 0 for x in observed):
                    raise ValueError("invalid " + metric)
                actual = round(statistics.median(observed), 5)
                if actual != row["medians"][j][metric]:
                    raise ValueError(f"{task}: incorrect {metric} median")
    if len({item["fixtureSha256"] for item in performance["binaries"]}) != 2:
        raise ValueError("the two fixture binaries must be independent")


def recorded_runs(directory, system):
    # One macOS receipt covers both slices. Linux builds are independent
    # native images, so require evidence from each architecture.
    by_system = {
        "darwin": ("darwin-universal",),
        "windows": ("win32-x64",),
        "linux": ("linux-x64", "linux-arm64"),
    }
    for target in by_system[system]:
        path = directory / ("computer-use-" + target + ".json")
        if system == "darwin" and not path.is_file():
            path = directory / "darwin.json"
        data = read(path)
        expected = (
            ("arm64", "aarch64") if target in ("linux-arm64", "darwin-universal") else ("amd64", "x86_64")
        )
        if data["arch"].lower() not in expected:
            raise ValueError(f"{target}: wrong architecture")
        check_receipt(data, system)
        yield target, data


def check(platforms, directory=PROOF, evidence=None, live=None):
    tests, mutations = check_inventory(directory)
    if live:
        sys.path.insert(0, str(HELPERS / "scripts"))
        from verify_computer_use import Comparison, run

        pair = Comparison(*live)
        run(pair)
    for system in platforms:
        for target, data in recorded_runs(evidence or directory, system):
            if system == "darwin":
                check_benchmarks(data, read((evidence or directory) / "benchmarks.json"))
            if (
                live
                and data["system"] == platform.system()
                and data["arch"] == platform.machine()
                and pair.images != (data["rust"], data["blood"])
            ):
                raise ValueError("the local images differ from the qualified images")
            print(
                f"computer-use ({target}): {tests} Rust tests, {mutations} mutation checks, {data['total']} paired cases"
            )
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=PLATFORMS, action="append")
    parser.add_argument("--directory", type=Path, default=PROOF)
    parser.add_argument("--evidence", type=Path, help="directory with stage.py receipts")
    parser.add_argument("--live", nargs=2, type=Path, metavar=("RUST", "BLOOD"))
    parser.add_argument("--inventory", action="store_true")
    options = parser.parse_args()
    if options.inventory:
        print(json.dumps(sorted(inventory()), indent=2))
    else:
        check(
            options.platform or [sys.platform if sys.platform != "win32" else "windows"],
            options.directory,
            options.evidence,
            options.live,
        )
