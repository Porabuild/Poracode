"""Send all requests of a case at once to both writers, and compare replies and files."""
import datetime
import filecmp
import json
from pathlib import Path
import re
import shutil

import hostdb_seed
from hostdb_fixtures import empty
from hostdb_run import excerpt, launch, table_changes

UUIDS = re.compile(rb"\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b")
CLOCK = re.compile(rb"\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")
MILLIS = re.compile(rb"(?<![\d.])1\d{12}(?![\d.])")


def days():
    """Today, and its neighbours for a run around midnight."""
    now = datetime.datetime.now(datetime.timezone.utc)
    return {(now + datetime.timedelta(days=d)).strftime("%Y-%m-%d").encode() for d in (-1, 0, 1)}


def masked(data, today, stored=None):
    """Hide random ids, and times that the run itself produced. With the ids of the final file, one that is not there stays different."""
    data = UUIDS.sub(lambda m: b"<uuid>" if stored is None or m[0] in stored else b"<uuid of nothing>", data)
    return CLOCK.sub(lambda m: b"<now>" if m[0][:10] in today else m[0], data)


def within_run(value, start, end):
    """Hide a time in milliseconds only when it lies between the start and the end of the run."""
    if isinstance(value, bytes):
        return MILLIS.sub(lambda m: b"<ms>" if start <= int(m[0]) <= end else m[0], value)
    if isinstance(value, int):
        return "<ms>" if start <= value <= end else value
    if isinstance(value, (list, tuple)):
        return [within_run(v, start, end) for v in value]
    return value


def plain(value, today):
    if isinstance(value, bytes):
        return masked(value, today)
    if isinstance(value, (list, tuple)):
        return [plain(v, today) for v in value]
    return value


def ids(value):
    if isinstance(value, bytes):
        return set(UUIDS.findall(value))
    return set().union(*map(ids, value)) if isinstance(value, (list, tuple)) else set()


def expected_replies(requests):
    """One reply for each line that is not blank, up to a shutdown."""
    count = 0
    for request in requests:
        if isinstance(request, str):
            count += bool(request.strip())
        else:
            count += 1
            if request[0] == "shutdown":
                break
    return count


def compare(rust, blood, source, folder, requests, mode="--batch", refused=False):
    """(problems, accepted operations). `source` fills a store of the current schema, or None starts with a new file.
    A case about a file that both writers refuse has to say so with `refused`."""
    folder, today = Path(folder), days()
    text = "".join((r if isinstance(r, str) else json.dumps({"id": i, "op": r[0], "params": r[1]}, ensure_ascii=False)) + "\n" for i, r in enumerate(requests)).encode()
    base = None
    if source:
        base = folder / "base.db"
        base.write_bytes(empty())
        source(str(base))
    ends, paths = [], [folder / "rust.db", folder / "blood.db"]
    for path, binary in zip(paths, (rust, blood)):
        if base:
            shutil.copyfile(base, path)
        code, *said = launch(binary, [mode, "--database", str(path)], text, expect=1 if refused else 0, replies=0 if refused else expected_replies(requests))
        # Paths of the two copies differ only in the name of the file.
        ends.append([code, *(data.replace(path.name.encode(), b"<db>") for data in said)])
    # What is equal needs no mask, and that is nearly everything.
    if ends[0] != ends[1]:
        known = [ids(hostdb_seed.contents(path)) for path in paths]
        ends = [[code, masked(out, today, stored), masked(err, today, stored)] for (code, out, err), stored in zip(ends, known)]
    (code, left, err), (code2, right, err2) = ([code, out.split(b"\n"), err] for code, out, err in ends)
    problems = []
    if (code, err) != (code2, err2):
        problems.append(f"exit: rust {code} {err[:300]!r} blood {code2} {err2[:300]!r}")
    if len(left) != len(right):
        problems.append(f"replies: rust {len(left)} blood {len(right)}")
    for i, (a, b) in enumerate(zip(left, right)):
        if a != b:
            problems.append(f"#{i} {str(requests[i] if i < len(requests) else '')[:300]}\n{excerpt(a, b)}")
    if not filecmp.cmp(*paths, shallow=False):
        stores = [hostdb_seed.contents(path) for path in paths]
        if stores[0] != stores[1]:
            problems += table_changes(*({"schema": schema, **dict(rows)} for schema, *rows in (plain(s, today) for s in stores)))
    accepted = {requests[i][0] for i, line in enumerate(left) if i < len(requests) and not isinstance(requests[i], str) and line.startswith(b'{"id":%d,"ok":true' % i)}
    return problems, accepted
