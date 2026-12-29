"""Cross-check live Rust and Blood output and the original JS cursor fixtures."""

import json
import random
import subprocess
from pathlib import Path

from equivalence import equivalent

ROOT = Path(__file__).resolve().parents[4]
FIXTURE = ROOT / "tests/fixtures/terminal-cursor/conformance.json"


def chunks(data, rng):
    cuts = sorted(rng.randrange(len(data) + 1) for _ in range(rng.randrange(24)))
    return [list(data[a:b]) for a, b in zip([0, *cuts], [*cuts, len(data)], strict=True)]


def generated():
    rng = random.Random(0x7501)
    for _ in range(512):
        data = rng.randbytes(rng.randrange(256))
        yield {"op": "decode", "chunks": chunks(data, rng)}
        text = "".join(rng.choices("A\r\n\u0301🤝🏽界👩‍💻\0π", k=rng.randrange(64)))
        yield {"op": "decode", "chunks": chunks(text.encode(), rng)}

    for seq in (
        "\x1b[3;4Habc\x1b[12C\x1b[2;3f",
        "\x1b[?25l\x1b[>1;5C\x1b[1;9H中\x1b[1mlast",
        "\x1bPqhide\x1b\\lang\x1bXhide\x07\x1b^hide\x07\x1b_hide\x1b\\",
        "\x1b(0\x1b(A\x1b[*5rest\x1b[π\x1bπ",
        "\x1b]2;one\x1b\x1b\\\x1b]0;two\x1bx\x07tail",
        "\x1b]7;file://localhost/a%20b\x1b\\",
        '\x1b]9; {"a":1e999,"b":"\\ud800"} \x07',
        "\x1b]99;p=title:one;p=body:two\x07\x1b]777;notify;Title;Body;a\x07",
        "\x1b]133;D;\u3000-42x\x07\x1b]633;D;-2147483648\x07",
        "\x1b]633;E;echo\\x20π\\x3b\\\\;nonce;a\x1b\\",
        "\x1b]633;P;Cwd=\\x2fπ\x07\x1b]633;P;=invalid\x07",
        "\x1b]7501;state=working:kind=:app=test:state=blocked\x07",
    ):
        for cut in range(len(seq) + 1):
            yield {"op": "strip", "layout": True, "chunks": [seq[:cut], "", seq[cut:]]}
    for size in (65532, 65533, 65534, 65535, 65536):
        yield {"op": "strip", "chunks": ["\x1b]0;", "x" * size, "😀\x07next"]}
    for depth in (62, 63, 64, 65):
        for leaf in ("", "1"):
            obj = '{"a":' + "[" * depth + leaf + "]" * depth + "}"
            yield {"op": "strip", "chunks": ["\x1b]9;", obj, "\x07"]}
    yield {"op": "strip", "layout": True, "chunks": ["\x1b[", "9" * 100000, "Cend"]}
    for pattern in (
        "",
        r"(?i)^approve\?",
        r"\p{Greek}+\s+\p{Nd}+",
        r"(?i)\bword\b",
        r"(?i)rate\s+limit",
        r"[\p{Letter}&&\p{ASCII}]+",
        r"\A(yes|no)\z",
        r"^(?:ab){2,4}$",
        r"[\d--[1]]",
        "[",
        "(",
        r"\k",
        r"(?<=x)y",
    ):
        yield {
            "op": "rules",
            "kind": "regex",
            "pattern": pattern,
            "chunks": [
                "",
                "\r\n",
                "Word",
                "κόσμος ४२",
                "yes",
                "abab",
                "Approve?\r\n",
                "Rate Limit",
                "no",
                "1",
                "3",
            ],
        }


def run(command, payload, count):
    proc = subprocess.run(command, input=payload, capture_output=True, check=True, timeout=30)
    lines = proc.stdout.splitlines()
    if len(lines) != count:
        raise AssertionError(f"{command[0]} returned {len(lines)} of {count} replies")
    return [json.loads(line) for line in lines]


def check(rust: Path, blood: Path) -> int:
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    requests = []
    for case in fixture["decodeCases"]:
        requests.append(
            {
                "op": "decode",
                "utf16": case["startCursor"],
                "chunks": [list(bytes.fromhex(step["hex"])) for step in case["chunks"]],
            }
        )
    for case in fixture["stringCases"]:
        requests.append(
            {
                "op": "advance",
                "utf16": case["startCursor"],
                "chunks": [{"units": step["units"] * step.get("repeat", 1)} for step in case["steps"]],
            }
        )
    requests.extend(generated())
    payload = b"".join(json.dumps(case).encode() + b"\n" for case in requests)
    reference = run([rust, "terminal"], payload, len(requests))
    candidate = run([blood], payload, len(requests))
    for i, (expected, actual) in enumerate(zip(reference, candidate, strict=True)):
        if not equivalent(expected, actual):
            raise AssertionError(
                f"terminal {i}: {str(requests[i])[:400]} expected {str(expected)[:400]}, got {str(actual)[:400]}"
            )
    for i, case in enumerate(fixture["decodeCases"]):
        steps = [*case["chunks"], case["end"]]
        for got, expected in zip(candidate[i], steps, strict=True):
            if got["units"] != expected["units"] or got["utf16"] != expected["toCursor"]:
                raise AssertionError(f"Node decoder fixture failed: {case['id']}")
    for i, case in enumerate(fixture["stringCases"], start=len(fixture["decodeCases"])):
        if candidate[i] != [[0, step["toCursor"]] for step in case["steps"]]:
            raise AssertionError(f"JS UTF-16 fixture failed: {case['id']}")
    return len(requests)
