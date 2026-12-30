#!/usr/bin/env python3
"""Run a host command with BLOOD_QA_VM set to a disposable SwiftVM clone.

Use under the repository heavy gate. The command can use swiftvm exec and
swiftvm cp with that ID. It owns guest readiness and teardown of its processes.
"""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import secrets
import signal
import subprocess
import time


def inventory():
    data = subprocess.check_output(["swiftvm", "list", "--json"], text=True)
    return {entry["id"]: entry for entry in json.loads(data)["machines"]}


def run(*args):
    subprocess.run(["swiftvm", *args], check=True)


def remove_trashed_bundle(machine, name, trash):
    # SwiftVM can move an otherwise deleted clone to the Trash. Do not
    # retain its private test state or remove anything without both IDs.
    if not re.fullmatch(r"blood-qa-[0-9a-f]{16}", name):
        raise RuntimeError("Unexpected QA clone name")
    path = trash / f"{name}.swiftvm"
    if not path.exists():
        return
    config = path / "config.json"
    if trash.is_symlink() or path.is_symlink() or config.is_symlink():
        raise RuntimeError("Unexpected symlink in QA clone path")
    details = json.loads(config.read_text())
    if details.get("id") != machine or details.get("name") != name:
        raise RuntimeError(f"Cannot confirm identity of discarded clone {name}")
    shutil.rmtree(path)


def discard(machine, name):
    def state():
        item = inventory().get(machine)
        if not item:
            return None
        if item["name"] != name:
            raise RuntimeError(f"QA clone {machine} changed identity")
        return item["state"]

    current = state()
    if current is None:
        return
    if current != "stopped":
        run("stop", machine)
    if state() != "stopped":
        raise RuntimeError(f"Failed to shut down QA clone {machine}")
    for attempt in range(1, 11):
        res = subprocess.run(["swiftvm", "delete", machine], capture_output=True, text=True)
        if res.returncode == 0 or state() is None:
            break
        if attempt == 10:
            raise RuntimeError(f"Failed to delete QA clone {machine}: {res.stderr.strip()}")
        time.sleep(2)
    if state() is not None:
        raise RuntimeError(f"Failed to remove QA clone {machine}")
    remove_trashed_bundle(machine, name, Path.home() / ".Trash")


@contextmanager
def isolated_vm(source):
    before = inventory()
    matches = [item for item in before.values() if source in (item["name"], item["id"])]
    if len(matches) != 1 or matches[0]["state"] != "stopped":
        raise RuntimeError("The QA source must be a single stopped SwiftVM machine")
    name = "blood-qa-" + secrets.token_hex(8)
    if any(item["name"] == name for item in before.values()):
        raise RuntimeError("QA clone name already exists")
    machine = None
    try:
        # A clone can finish in the daemon even if the CLI is interrupted.
        # Only a new ID with this run's unique name belongs to us.
        try:
            run("clone", matches[0]["id"], name, "--require-cow")
        finally:
            created = [key for key, item in inventory().items()
                       if key not in before and item["name"] == name]
            if len(created) == 1:
                machine = created[0]
        if not machine:
            raise RuntimeError(f"Cannot identify new QA clone {name}")
        print(f"Starting disposable QA clone {name} ({machine})", flush=True)
        run("start", machine)
        yield machine
    finally:
        if machine:
            discard(machine, name)
            print(f"Removed disposable QA clone {name}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if not args.command:
        parser.error("Supply a host command after the VM name")

    def interrupt(signum, _):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    with isolated_vm(args.source) as machine:
        result = subprocess.run(args.command, env={**os.environ, "BLOOD_QA_VM": machine})
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
