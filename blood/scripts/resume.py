#!/usr/bin/env python3
"""Read the current Blood handover, git state and ledgers without running a build."""

import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True
import kit_gate

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parent
DATA = ROOT / "parity"
STATES = ("verified", "partial", "planned")


def git(*args):
    return subprocess.check_output(
        ["git", "--no-optional-locks", *args], cwd=REPO, text=True, encoding="utf-8"
    )


def counts(rows):
    result = Counter(row["status"] for row in rows)
    if set(result).difference(STATES):
        raise ValueError("Unrecognized ledger state")
    return {"total": len(rows), **{key: result[key] for key in STATES}}


def inventory():
    features = json.loads((DATA / "feature-ledger.json").read_text(encoding="utf-8"))
    tests = json.loads((DATA / "test-parity-ledger.json").read_text(encoding="utf-8"))
    rows = features["features"]
    suites = tests["suites"]
    domains = {}
    for entry in rows:
        kind = entry["id"].partition(":")[0]
        domains.setdefault(kind, []).append(entry)
    verified = sum(item["verifiedCases"] for item in suites)
    declarations = sum(len(item["cases"]) for item in suites)
    if declarations != tests["inventory"]["declarations"]:
        raise ValueError("Test ledger declaration count disagrees with the suite list")
    return {
        "protocol": features["protocolVersion"],
        "features": counts(rows),
        "suites": counts(suites),
        "declarations": {"verified": verified, "total": declarations},
        "domains": {key: counts(group) for key, group in sorted(domains.items())},
    }, rows, suites


def changes():
    # Keep both ends of a rename visible without parsing quoted git paths.
    raw = git("status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all", "--", "blood")
    return [{"index": row[0], "tree": row[1], "path": row[3:]} for row in raw.split("\0") if row]


def busy(lock):
    """Report the local worker lock only when the optional local wrapper exists."""
    if not lock.is_file():
        return "absent"
    try:
        import fcntl
        with lock.open("rb") as stream:
            try:
                fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return "busy"
    except (ImportError, OSError):
        return "unknown"
    return "free"


def snapshot():
    data, features, suites = inventory()
    scratch = REPO / "tmp/blood"
    data.update(
        branch=git("branch", "--show-current").strip() or "(detached)",
        head=git("rev-parse", "HEAD").strip(),
        recent=git("log", "-8", "--format=%h %s", "--", "blood").splitlines(),
        changes=changes(),
        kit_findings=kit_gate.verify_receipt(),
        check_lock=busy(scratch / "worktree.lock"),
        heavy_waiter=busy(scratch / "heavy-wait.lock"),
        recovery_bundle=(scratch / "handover/current.zip").is_file(),
    )
    return data, features, suites


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="machine-readable checkpoint")
    parser.add_argument("--pending", choices=["feature", "suite"], help="list every remaining ledger row")
    parser.add_argument("--match", default="", help="limit pending rows to matching paths or feature ids")
    args = parser.parse_args()
    data, features, suites = snapshot()
    if args.pending:
        rows, field = (features, "id") if args.pending == "feature" else (suites, "source")
        data["pending"] = [
            row for row in rows if row["status"] != "verified" and args.match in row[field]
        ]
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return
    print(f"{data['branch']}  {data['head'][:12]}  protocol v{data['protocol']}")
    print("Read blood/HANDOVER.md for the current stage, known failures and next commands.")
    print("Ledger credit only. Use check_parity.py to audit the current tree.")
    print(f"{'Inventory':<22} {'Verified':>9} {'Partial':>9} {'Planned':>9} {'Total':>9}")
    for key in ("features", "suites", "declarations", *data["domains"]):
        row = data.get(key) or data["domains"][key]
        print(f"{key:<22} {row['verified']:>9} {row.get('partial', '-'):>9} "
              f"{row.get('planned', '-'):>9} {row['total']:>9}")
    print("\nKit receipt", " / ".join(data["kit_findings"]) or "matches the current inputs")
    print("Local check lock", data["check_lock"], " / heavy queue lock", data["heavy_waiter"])
    print("Local recovery bundle", "present" if data["recovery_bundle"] else "absent")
    print("\nRecent Blood commits")
    print("\n".join(data["recent"]))
    print(f"\nBlood paths with local changes ({len(data['changes'])})")
    for item in data["changes"]:
        print(item["index"] + item["tree"], item["path"])
    for row in data.get("pending", []):
        print(row["status"], row[field])


if __name__ == "__main__":
    main()
