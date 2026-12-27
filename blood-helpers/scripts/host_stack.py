"""Run one Rust host, switching all six helper binaries as a single unit."""
import argparse
import json
import secrets
import sqlite3
import subprocess as sp
import time
import uuid
from pathlib import Path

import hostd
import rpc
from lab import (BIN, EXT, HELPERS, NAMES, RUST, SYSTEM, WINDOWS, compact, digest, executable,
                 alive, helper_pid, identical, require, sandbox, stack_images)
from verify_git_helper import repo
from verify_mcp_relay import normalize_result, server, stdio
from verify_relay_server import relay
from verify_usage_scanner import record, snapshot


def terminal_post(client, route, body):
    headers = {"x-poracode-protocol-version": "17", "x-poracode-command-id": str(uuid.uuid4())}
    result = client.post(route, body, headers=headers, timeout=35)
    require(result.get("ok"), f"terminal route failed: {route}")


def terminal(client, location):
    thread = str(uuid.uuid4())
    base = "/api/threads/" + thread + "/terminal/"
    terminal_post(client, "/api/terminal/start", dict(shellId=thread, projectLocation=location,
                  windowsShellRuntime="powershell", initialSize={"cols": 88, "rows": 22}))
    size = {"cols": 112, "rows": 35}
    try:
        terminal_post(client, base + "resize", size)
        # Split the output sentinel in the command so an echo cannot pass.
        command = "Write-Output ('BLOOD-' + 'HOST-OK')\r" if WINDOWS else "printf 'BLOOD-%s\\n' 'HOST-OK'; stty size\r"
        terminal_post(client, base + "write", {"data": command})
        deadline = time.monotonic() + 15
        while True:
            text = client.rpc("readTerminalScrollback", threadId=thread)
            if "BLOOD-HOST-OK" in text and (WINDOWS or "35 112" in text):
                break
            require(time.monotonic() < deadline, f"terminal missing output, got {len(text)} characters")
            time.sleep(0.04)
        identical("resized PTY", size, client.rpc("readTerminalSize", threadId=thread))
    finally:
        terminal_post(client, base + "close", {})
    return size


def exercise(folder):
    return exercise_paths({helper: executable(folder, helper) for helper in HELPERS})


def packaged(base, target):
    """Use the app's resource names, including the renamed executor."""
    paths = {}
    resources = base / "resources"
    for helper in HELPERS:
        filename = NAMES[helper] + EXT
        if helper == "execd":
            parent = resources / "execd"
            manifest = json.loads((parent / "manifest.json").read_bytes())
            entry = manifest["targets"][target]
            path = parent / target / ("execd-v1" + EXT)
            identical("staged executor filename", target + "/" + path.name, entry["relativePath"])
            identical("staged executor bytes", entry["bytes"], path.stat().st_size)
            identical("staged executor hash", entry["sha256"], digest(path))
        else:
            directory = "darwin-universal" if SYSTEM == "darwin" else target
            parent = resources / {"credstore": "credstore", "relay-server": "relay"}.get(helper, "wsl-helpers/" + helper)
            manifest = json.loads((parent / "manifest.json").read_bytes())
            require(directory in manifest["targets"], "staged target missing")
            identical("staged manifest helper", NAMES[helper], manifest["helper"])
            path = parent / directory / filename
            if helper == "relay-server":
                standalone = base / filename
                require(standalone.is_file() and standalone.resolve() == standalone, "invalid standalone relay")
                identical("relay copy", digest(path), digest(standalone))
        require(path.is_file() and path.resolve() == path, "invalid staged executable")
        paths[helper] = path
    return exercise_paths(paths)


def exercise_paths(paths):
    slots = {key: paths[key] for key in ["credstore", "execd", "mcp-relay"]}
    git = paths["git-helper"]
    scanner = paths["usage-scanner"]
    with repo() as (outer, _, path), relay(paths["relay-server"]) as proxy, sandbox("stack") as (root, env):
        config = root / "synthetic"
        (config / "projects").mkdir(parents=True)
        (config / "projects/sample.jsonl").write_bytes(record("stack-sample", 123, stamp=None))
        (root / "owner").mkdir()
        (root / "owner/settings.json").write_bytes(compact({"usage": {"autoRefresh": False, "showEstimatedCost": True}}))
        env.update(PORACODE_EXECD_PATH=str(slots["execd"]), PORACODE_EXECD_BIN=str(slots["execd"]),
                   PORACODE_MCP_RELAY_BIN=str(slots["mcp-relay"]), PORACODE_GIT_HELPER_BIN=str(git),
                   PORACODE_USAGE_SCANNER_BIN=str(scanner), PORACODE_HOSTD_RELAY_SECRET="isolated-secret",
                   PORACODE_MOCK_AGENTS="0", CLAUDE_CONFIG_DIR=str(config), CFFIXED_USER_HOME=env["HOME"],
                   GIT_CEILING_DIRECTORIES=str(outer))
        if not WINDOWS:
            env.update(SHELL="/bin/sh", ZDOTDIR=env["HOME"], PATH="/usr/bin:/bin:/usr/sbin:/sbin")
        args = ("--mint-pairing-token", "--relay-addr", f"127.0.0.1:{proxy.port}", "--relay-server-id", "stack",
                "--relay-origin-secret", secrets.token_urlsafe(32))
        pids = []
        location = {"kind": "windows" if WINDOWS else "posix", "path": str(path)}
        with hostd.serve(root, env, slots, args, owner_pids=pids) as ready:
            client = rpc.Client(ready)
            response = proxy.http(b"GET /s/stack/healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
            require(response.startswith(b"HTTP/1.1 200 ") and b'{"ok":true}' in response, "relay health failed")
            size = terminal(client, location)
            pids.append(helper_pid(pids[0], slots["execd"], "--serve"))
            mcp = normalize_result(client.rpc("probeMcpServer", server=server(stdio("normal"))))
            require(mcp["status"] == "available" and mcp["toolCount"] == 4, "MCP probe failed")
            status = client.rpc("getGitStatus", projectLocation=location)
            require(status["isRepo"] and status["branch"] == "main", "wrong project status")
            (path / "stack.txt").write_text("new\n")
            client.rpc("gitStagePaths", projectLocation=location, filePaths=["stack.txt"])
            require(len(client.rpc("getGitStatus", projectLocation=location)["staged"]) == 1, "staging failed")
            client.rpc("gitUnstageAll", projectLocation=location)
            pids.append(helper_pid(pids[0], git, "--serve-v3"))
            usage = client.rpc("refreshProviderUsage", providerIds=["claude"], force=True)["snapshots"]
            require(len(usage) == 1 and usage[0].get("tokens", {}).get("total") == 129, "usage probe failed")
            caches = list(root.rglob("claude-cost/*.json"))
            require(len(caches) == 1 and snapshot(caches[0])["files"][0]["offset"] > 0, "missing usage cache")
        require(not any(alive(pid) for pid in pids), "owner or worker survived shutdown")
        database = root / "owner/execd-state/custody.sqlite3"
        require(database.is_file(), "no durable executor state")
        with sqlite3.connect(database) as db:
            rows = db.execute("SELECT state,proof FROM executions").fetchall()
            require(rows and all(r == ("retired", 1) for r in rows), "PTY not retired")
            require(db.execute("SELECT count(*) FROM instances WHERE closed=0").fetchone()[0] == 0,
                    "open executor survived host shutdown")
            schema = db.execute("PRAGMA user_version").fetchone()[0]
        db.close()
        return size, mcp, status["branch"], usage[0]["tokens"], rows, schema


def all_helpers(pair, root, env):
    pair.stack = stack_images()
    pair.compare("hostd.all-six", lambda binary: exercise(binary.parent))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", type=Path, help="directory printed by stage.mjs")
    args = parser.parse_args()
    baseline = exercise(RUST)
    if args.stage:
        with sandbox("target") as (root, env):
            raw = sp.check_output([executable(RUST, "execd"), "--hello"], cwd=root, env=env, timeout=10)
        hello = json.loads(raw)
        identical("target platform", "win32" if WINDOWS else SYSTEM, hello["platform"])
        require(hello["arch"] in ("x64", "arm64"), "unsupported target")
        target = hello["platform"] + "-" + hello["arch"]
        base = args.stage.resolve() / target
        identical("staged helpers", baseline, packaged(base, target))
        if SYSTEM == "darwin":
            identical("staged Intel executor", baseline, packaged(base, "darwin-x64"))
    else:
        identical("all helper paths", baseline, exercise(BIN))
    print("Both complete helper stacks passed")
