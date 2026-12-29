"""Compare the two public delivery paths in one optimized Blood consumer."""

from __future__ import annotations

import hashlib
import json
import runpy
from pathlib import Path

BENCH = runpy.run_path(str(Path(__file__).with_name("run.py")))
MODES = {
    "ansi": ("ansi_owned", "ansi"),
    "fanout": ("fanout", "shared_fanout"),
    "relay_128": ("relay_owned", "relay"),
    "relay_256": ("relay_owned", "relay"),
    "relay_1024": ("relay_owned", "relay"),
    "relay_524288": ("relay_owned", "relay"),
}
ARMS = ("owned", "optimized")


def fixtures(marker):
    for fixture in BENCH["fixtures"](marker):
        if fixture.name in MODES:
            yield fixture
    for size, count, passes in ((128, 128, 512), (256, 128, 512), (1024, 128, 512), (524288, 4, 32)):
        lines = []
        for i in range(count):
            if i % 4 == 3:
                update = {"type": "text_delta", "delta": ""}
                msg = {"type": "message_update", "assistantMessageEvent": update}
            else:
                update = {"delta": ""}
                msg = {"jsonrpc": "2.0", "method": "session/update", "params": update}
            prefix = f"{marker}-{i}-"
            remaining = size - len(BENCH["compact"](msg)) - len(prefix) - 2
            update["delta"] = prefix + "x" * remaining + marker
            line = BENCH["compact"](msg).encode() + b"\n"
            if len(line) != size or json.loads(line) != msg:
                raise ValueError(f"invalid {size} byte relay sample")
            lines.append(line)
        yield BENCH["Fixture"](f"relay_{size}", passes, "MiB/s", b"".join(lines), count, count * size)


def compare(image, env, runs):
    workloads = {}
    paths = dict.fromkeys(ARMS, image)
    for case, alternate in zip(fixtures("w"), fixtures("z"), strict=True):
        modes = dict(zip(ARMS, MODES[case.name], strict=True))
        result = BENCH["evaluate"](paths, env, case, alternate, runs, modes=modes)
        workloads[case.name] = {**result, "modes": modes}
    return {
        "runs": runs,
        "image_sha256": hashlib.sha256(image.read_bytes()).hexdigest(),
        "workloads": workloads,
    }
