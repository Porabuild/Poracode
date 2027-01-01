"""Binary frame comparison for runtime scratch text and atomic event batches."""

import struct
import subprocess as sp
import sys
import tempfile


def spill(binary):
    def row(data):
        return struct.pack(">QII", len(data), 3, len(data)) + b"src" + data

    text = "a🌍".encode("utf-16-le")
    batch = struct.pack(">I", 2) + row(b"first") + row(b"last")
    cases = [
        (1, 0, text),
        (2, 0, b""),
        (1, 0, b"x"),
        (2, 0, b""),
        (3, 0, b""),
        (2, 0, b""),
        (8, 41, batch[:-1]),
        (6, 0, b""),
        (8, 41, batch),
        (6, 0, b""),
        (7, 41, b""),
        (6, 0, b""),
        (4, 0, b""),
    ]
    packets = [
        struct.pack(">IBIQ", 13 + len(payload), op, i, seq) + payload
        for i, (op, seq, payload) in enumerate(cases)
    ]
    with tempfile.TemporaryDirectory(prefix="poracode-spill-") as home:
        env = {"PATH": "/usr/bin:/bin", "HOME": home, "TMPDIR": home, "DO_NOT_TRACK": "1"}
        raw = sp.check_output([binary, "--queue-spill"], env=env, input=b"".join(packets), timeout=10)
    replies = []
    while raw:
        length, status, i = struct.unpack(">IBI", raw[:9])
        assert i == len(replies) and 5 <= length <= len(raw) - 4
        replies.append((status, raw[9 : 4 + length]))
        raw = raw[4 + length :]
    assert len(replies) == len(cases)
    assert replies[1] == replies[3] == (0, text)
    assert replies[6][0] == 1 and replies[7] == (1, b"Runtime event spool is empty")
    assert replies[11] == (0, struct.pack(">QQI", 42, 4, 3) + b"srclast")
    return replies


if __name__ == "__main__":
    assert spill(sys.argv[1]) == spill(sys.argv[2])
    print("scratch text, event FIFO, rollback and close match")
