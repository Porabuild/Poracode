"""Fixed boundary probes and reproducible, chunked cross-language records."""

import json
import random
import struct
import subprocess as sp
from pathlib import Path

from equivalence import equivalent


def fixtures():
    random_bytes = random.Random(0xB100D)
    identity = [1, 2, 3, 4, 5]
    for i in range(6):
        right = identity.copy()
        if i < 5:
            right[i] = 0
        yield {"op": "lease", "left": identity, "right": right}
    for n in (0, 1, 2**53 - 1, 2**63, 2**64 - 2, 2**64 - 1):
        yield {"op": "epoch", "epoch": n}
    for length in (0, 1, 5, 23, 24, 127, 255, 256, 511, 1024, 1025):
        body = random_bytes.randbytes(length)
        yield {"op": "json", "data": list(body), "limit": 1024}
        for delta in (-1, 0, 1):
            yield dict(op="pty", id="世间🌐", data=list(body), **{"from": 100, "to": 100 + length + delta})
    yield {"op": "pty", "id": "", "data": [], "from": 1, "to": 1}
    yield {"op": "pty", "id": "id", "data": [0], "from": 2**64 - 2, "to": 2**64 - 1}
    for size, kind in ((0, 1), (1025, 1), (2**32 - 1, 2), (0, 127), (1, 2), (20, 2)):
        payload = struct.pack(">IB", size, kind) + bytes(min(20, size))
        yield {"op": "frames", "chunks": [list(payload)]}
    for ident in (b"", b"\xff", b"\xc0\x80", b"\0", b"e", "é".encode()):
        data = b"\xff\0\x01"
        for start, end in [(0, 3), (0, 1), (3, 0)]:
            pty = struct.pack(">I", len(ident)) + ident + struct.pack(">QQ", start, end) + data
            packet = struct.pack(">IB", len(pty), 2) + pty
            whole = b"\0\0\0\2\1{}" + packet + b"\x00\x00\x00\x01\xffx"
            for cut in range(len(whole) + 1):
                yield {"op": "frames", "chunks": [list(whole[:cut]), list(whole[cut:])]}
    for _ in range(300):
        size = random_bytes.randrange(90)
        packet = struct.pack(">IB", size, random_bytes.choice((1, 2, 2, 77))) + random_bytes.randbytes(size)
        yield {"op": "frames", "chunks": [list(packet[i : i + 7]) for i in range(0, len(packet), 7)]}
    for text in (
        "null",
        "-0",
        "1.5",
        r'"\ud800"',
        r'{"a":1,"a":{"b":2}}',
        r'{"a":{"b":3,"b":"a"},"a":{"b":"end"}}',
        r'{"a":{"b":-2.125}}',
        r'{"a":{"b":1e999}}',
        r'{"a":{"b":18446744073709551616}}',
        r'{"a":{"\u0062":"ok"}}',
        r'{"x":[1,]}',
        r'{"x":{"inside":"\ud800"}}',
        r'{"x":"\ud800","id":9}',
        r'{"x":1e1000,"a":null}',
        r'{"list":[1,2],"a":{}}',
        r'{"kind":{"s":2,"s":1,"t":[1,false]},"a":3}',
        r'{"a":{"b":"\ud800"}}',
        "[]",
        '{"x":' + "[" * 512 + "]" * 512 + ',"id":2}',
        '{"a":null} trailing',
    ):
        for reader in (True, False):
            yield {
                "op": "fields",
                "text": text,
                "paths": ["a.b", "id", "list"],
                "tree": "kind",
                "reader": reader,
            }
    # Exercise selection across page boundaries including escaped keys,
    # UTF-8 bytes, duplicate keys and projections inside nested containers.
    scalars = [
        "true",
        "false",
        "null",
        "-0",
        "1.25e-3",
        "-1.0",
        "0e+2",
        "18446744073709551615",
        r'"\t\n\r💡"',
        "[]",
        "{}",
        r'{"k":true,"k":2}',
    ]
    skipped = [*scalars, r'"\ud800"', "1e999", "[" * 180 + "]" * 180]
    for i in range(250):
        left = random_bytes.choice(scalars)
        right = random_bytes.choice(scalars)
        other = random_bytes.choice(skipped)
        text = (
            r'{"dro\u0070":'
            + other
            + r',"m\u0065ta":{"key":'
            + left
            + ',"ignore":'
            + other
            + ',"key":'
            + right
            + '},"list":['
            + other
            + '],"keep":['
            + left
            + ","
            + right
            + "]}"
        )
        for take in (text, text[: random_bytes.randrange(len(text))]):
            yield {
                "op": "fields",
                "text": take,
                "paths": ["meta.key", "list"],
                "tree": "keep",
                "reader": True,
                "page": 1 + (i % 39),
            }
    for line in (
        b" \r\ntrue\nbad json\n 42",
        b"banner\n{}",
        b' {"x":1} \r\n',
        b"\xff\n{\xff}\n",
        b"{}\n[]\n[1]\n42\n",
        b"\xef\xbb\xbf \t{} \n",
        b'{"a":1}\n{"b"',
    ):
        for objects in (True, False):
            yield {"op": "lines", "data": list(line), "objects": objects}
            yield {"op": "first", "data": list(line), "objects": objects}
    for line in (b"   \xf0\x9f", b"  {\xf0\x9f\x8d\n", b"{\xed\xa0\x80}", b"\xc0\xaf", b"\xe0\x80"):
        yield {"op": "first", "data": list(line), "objects": False}
    for token in ("-0", "0", "0.0", "18446744073709551615", "18446744073709551616", "-9223372036854775809"):
        raw = ('{"id":' + token + ',"nested":[' + token + ']}\n').encode()
        yield {"op": "lines", "data": list(raw), "objects": True}
    for message in ({"id": 1, "params": {"text": "a\nb"}}, [1, True, None, "☂"], "abc"):
        yield {"op": "encode", "message": message}
    for name in (
        "poracode-steer-12",
        "poracode-voice-4",
        "poracode-interrupt-8",
        "poracode-child-read-10",
        77,
        "77",
        "unknown",
        None,
        True,
        {},
    ):
        for key in ("77", "poracode-voice-4", "poracode-steer-12", None):
            yield {"op": "oob", "id": name, "register": key}


def check(rust: Path, blood: Path) -> int:
    cases = list(fixtures())
    payload = b"".join(json.dumps(item).encode() + b"\n" for item in cases)

    def run(command):
        proc = sp.run(command, input=payload, capture_output=True, timeout=30, check=True)
        if proc.stderr:
            raise AssertionError(f"unexpected diagnostics from {command[0].name}")
        return [json.loads(row) for row in proc.stdout.splitlines()]

    expected, actual = run([rust, "base"]), run([blood])
    for index, (case, left, right) in enumerate(zip(cases, expected, actual, strict=True)):
        if not equivalent(left, right):
            raise AssertionError(f"base {index}: {str(case)[:220]}: {str(left)[:180]} != {str(right)[:180]}")
    return len(cases)
