"""Compare the commands for the running host with the server CLI in Node, which they replace.

Both programs run against the same scripted host. With `--node` the Node CLI
runs too, and `--record` keeps its answers in fixtures/admin_cli.json. Without
it the Blood CLI must give the answers that are recorded there.
 Their text, exit codes and
the exact requests that they send must agree. Two differences are wanted and
have no case: the Node runtime takes a missing `--env-file` for its own option
and ends with code 9, and it accepts `1.0` for the first choice of a list. Where Node prints the raw report
of its validator, the Blood CLI prints a sentence instead; those cases name
that sentence, and still must send the same requests.
"""
from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import os
import random
import re
import signal
import shutil
import subprocess as sp
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from admin_host import Fail, Host
from lab import WINDOWS, isolated, require

UUID = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
DIGEST = "ab" * 32
NODE = os.environ.get("PORACODE_NODE_PATH") or shutil.which("node")


RECORD = Path(__file__).parent / "fixtures" / "admin_cli.json"


class Lab:
    def __init__(self, base, node_cli, blood, recorded):
        self.base, self.node_cli, self.blood, self.recorded = base, node_cli, blood, recorded
        # Only the terminal UI needs an installed release. Elsewhere its version would hide the one that a case sets.
        # The copy stays beside the original, where it finds the same packages.
        self.bare = node_cli and node_cli.parents[2] / f"node-cli-bare-{os.getpid()}"
        if node_cli:
            shutil.copytree(node_cli.parent, self.bare / "lib")
        self.failures, self.answers, self.jobs, self.pool = [], {}, [], None

    def commands(self):
        return {"node": [NODE, str(self.node_cli)], "blood": [str(self.blood)]}

    def answer(self, key, *case):
        """What Node answers, now or when it was recorded."""
        if self.node_cli:
            return self.once(key, "node", *case)
        require(key in self.recorded, "no recorded answer. Run with --node and --record")
        return json.loads(json.dumps(self.recorded[key]))

    def start(self, given, flags):
        config, saved, extra = given
        try:
            with tempfile.TemporaryDirectory(dir=self.base) as folder:
                folder = Path(folder).resolve()
                root = folder / "profile.host-v1"
                root.mkdir()
                (folder / "profile.server.json").write_text(json.dumps(config))
                (root / "settings.json").write_text(json.dumps({"remoteAccess": saved}))
                host = folder / "host"
                host.write_text('#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n')
                host.chmod(0o755)
                env = {**isolated(folder), "PORACODE_BASE_DIR": str(folder / "profile"), "PORACODE_HOSTD_BIN": str(host), **extra}
                call = lambda *line: sp.run([str(self.blood), *line], capture_output=True, text=True, env=env, cwd=folder, timeout=30)
                seen, served = json.loads(call("configure", "--effective", "--json").stdout), call("serve", "--no-open")
                args = served.stdout.splitlines()
                require((seen["refusal"] is not None) == (served.returncode != 0 or not args), f"refusal {seen['refusal']!r}, but serve gave {served}")
                if seen["refusal"] is not None:
                    require(seen["refusal"] in served.stderr, f"{seen['refusal']!r} is not in {served.stderr!r}")
                    return
                for name, flag in flags.items():
                    passed = args[args.index(flag) + 1] if flag in args else None
                    value, source = seen["settings"][name], seen["sources"][name]
                    shown = ",".join(value) if isinstance(value, list) else None if value is None else str(value)
                    # A default of the host is not passed on.
                    require(shown == passed or (passed is None and source == "default"), f"{name} is {shown!r} from {source}, but serve passes {passed!r}")
        except Exception as error:  # noqa: BLE001 - every case reports
            self.failures.append(f"starting {given}: {error}")

    def certify(self, number):
        """A new certificate must carry a real TLS connection, and nothing may be overwritten."""
        import ssl
        try:
            with tempfile.TemporaryDirectory(dir=self.base) as folder:
                folder = Path(folder).resolve()
                env = {**isolated(folder), "PORACODE_BASE_DIR": str(folder / "profile")}
                call = lambda *line: sp.run([str(self.blood), *line], capture_output=True, text=True, env=env, cwd=folder, timeout=30)
                made = json.loads(call("init-tls", "--json").stdout)
                cert, key = Path(made["certPath"]), Path(made["keyPath"])
                require((cert, key) == (folder / "profile/tls/server.crt", folder / "profile/tls/server.key"), f"unexpected places {made}")
                require(WINDOWS or (key.stat().st_mode & 0o777, key.parent.stat().st_mode & 0o777) == (0o600, 0o700), "others can read the key")
                if WINDOWS:
                    seen = sp.run(["icacls", str(key)], capture_output=True, text=True, check=True).stdout
                    require(seen.count(":(") == 1 and "(F)" in seen and "(I)" not in seen, f"others can use the key: {seen}")
                der = ssl.PEM_cert_to_DER_cert(cert.read_text())
                require(hashlib.sha256(der).hexdigest() == made["fingerprint"], "the fingerprint is of another certificate")
                server, client = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER), ssl.create_default_context(cafile=str(cert))
                # This also refuses a key that does not belong to the certificate.
                server.load_cert_chain(cert, key)
                for name in ("localhost", "127.0.0.1", "::1"):
                    (a, b), (c, d) = (ssl.MemoryBIO(), ssl.MemoryBIO()), (ssl.MemoryBIO(), ssl.MemoryBIO())
                    ours, theirs = client.wrap_bio(a, b, server_hostname=name), server.wrap_bio(c, d, server_side=True)
                    done = set()
                    for _ in range(10):
                        for side, incoming, outgoing in ((ours, b, c), (theirs, d, a)):
                            try:
                                side.do_handshake()
                                done.add(side)
                            except ssl.SSLWantReadError:
                                pass
                            outgoing.write(incoming.read())
                    require(len(done) == 2, f"no connection as {name}")
                info = ours.getpeercert()
                names = {value for _, value in info["subjectAltName"]}
                require({"localhost", "127.0.0.1", "0:0:0:0:0:0:0:1"} <= names, f"names {names}")
                days = (ssl.cert_time_to_seconds(info["notAfter"]) - ssl.cert_time_to_seconds(info["notBefore"])) / 86400
                require(825 <= days < 825.1 and int(info["serialNumber"], 16) > 0, f"{days} days, serial {info['serialNumber']}")
                before = cert.read_bytes(), key.read_bytes()
                again = call("init-tls")
                require(again.returncode == 1 and "Refusing to overwrite" in again.stderr and before == (cert.read_bytes(), key.read_bytes()), f"{again}")
                other = call("init-tls", "--cert", "own.crt", "--key", str(cert))
                require(other.returncode == 1 and not (folder / "own.crt").exists(), f"{other}")
                shown = call("init-tls", "--cert", "a/own.crt", "--key", "b/own.key")
                require(shown.returncode == 0 and "cert: a/own.crt" in shown.stdout and (folder / "a/own.crt").read_bytes() != before[0], f"{shown}")
        except Exception as error:  # noqa: BLE001 - every case reports
            self.failures.append(f"certificate {number}: {error}")

    def once(self, name, arm, args, replies, fault, data, keys, files, env, shown=False):
        with tempfile.TemporaryDirectory(dir=self.base) as folder:
            folder = Path(folder).resolve()
            # `@/` in a case stands for this folder. A lone `@` is an ordinary character.
            work = folder / "work"
            work.mkdir()
            for path, content in (files or {}).items():
                (work / path).parent.mkdir(parents=True, exist_ok=True)
                (work / path).write_text(content if isinstance(content, str) else json.dumps(content))
                if path == "ui":
                    (work / path).chmod(0o755)
            profile = folder / "profile"
            merged = isolated(folder)
            merged.update({"PORACODE_BASE_DIR": str(profile), "PORACODE_APP_VERSION": "1.0.0", "NODE_NO_WARNINGS": "1", "TERM": "dumb"})
            merged.pop("ELECTRON_RUN_AS_NODE", None)
            for key, value in (env or {}).items():
                if value is None:
                    merged.pop(key, None)
                else:
                    merged[key] = value.replace("@/", f"{folder}/")
            program = [NODE, str(self.bare / "lib" / self.node_cli.name)] if arm == "node" and not shown else self.commands()[arm]
            line = program + [a.replace("@/", f"{folder}/") for a in args]
            with Host(profile, dict((replies() if callable(replies) else replies) or {}), fault) as host:
                if keys is None:
                    done = sp.run(line, input=data, capture_output=True, cwd=work, env=merged, timeout=20)
                    code, out, err = done.returncode, done.stdout, done.stderr
                else:
                    code, out, err = terminal(line, keys, work, merged, host, shown)
                require(not host.problems, f"{name}: {arm} sent {host.problems}")
                sent = host.commands
            tidy = lambda text: neutral(text.decode("utf-8", "backslashreplace"), str(folder))
            made = {str(p.relative_to(work)): p.read_text() for p in sorted(work.rglob("*")) if p.is_file()}
            return {"code": code, "out": tidy(out), "err": tidy(err) if keys is None or shown else "", "sent": json.loads(neutral(json.dumps(sent, ensure_ascii=False), json.dumps(str(folder), ensure_ascii=False)[1:-1])), "files": made}

    def case(self, name, args, replies=None, *, number=0, fault=None, data=b"", keys=None, files=None, env=None, says=None, instead=None, differs=None, shown=False):
        """`says` is the sentence of the Blood CLI where Node prints a validator report.
        `differs` is a sentence of the Blood CLI for the raw error of a Node library.
        `instead` is what the Blood CLI prints where Node fails for no good reason."""
        try:
            key = f"{number:04} {name}: {' '.join(args)}"[:120]
            case = (args, replies, fault, data, keys, files, env, shown)
            node, blood = self.answer(key, *case), self.once(key, "blood", *case)
            for run in (node, blood):
                run["sent"] = settled(run["sent"], keys is not None)
                for operation in {c["operationId"] for _, c in run["sent"] if "operationId" in c}:
                    run.update(json.loads(json.dumps(run).replace(operation, "OPERATION")))
            if self.node_cli and "completion" in args:
                node["out"] = native_catalog(node["out"], "service" in args)
            if "setup" in args:
                # The settings of the next start describe another host here. `starting` checks them.
                for run in (node, blood):
                    run["out"] = re.sub(r'(?s)\{\n  "formatVersion": \d,\n.*?\n\}\n', "{NEXT START}\n", run["out"])
            if self.node_cli:
                self.answers[key] = brief(node)
            else:
                blood = brief(blood)
            if instead is not None:
                require(node["code"] == 1 and blood["code"] == 0 and instead in blood["out"], f"expected {instead!r}, got {node} and {blood}")
                return
            if differs is not None:
                require(node["code"] == blood["code"] == 1 and differs in blood["out"] + blood["err"], f"expected {differs!r}, got {blood}")
                node["out"] = node["err"] = blood["out"] = blood["err"] = ""
            if says is not None:
                report = node["out"] + node["err"]
                require('"code":' in report.replace('\\"', '"') or '"code": ' in report, f"Node has a plain sentence now: {report[:300]}")
                require(says in blood["out"] + blood["err"], f"expected {says!r}, got {blood['out'] + blood['err']!r}")
                node["out"] = node["err"] = blood["out"] = blood["err"] = ""
            for key in node:
                if node[key] != blood[key]:
                    raise AssertionError(f"{key} differs\n  Node  {node[key]!r:.1400}\n  Blood {blood[key]!r:.1400}")
        except Exception as error:  # noqa: BLE001 - every case reports
            self.failures.append(f"{name} {args}: {error}")


def neutral(text, folder):
    """The text with `@` for the folder, and the paths in it as the record has them."""
    # JSON doubles a backslash, and a command line inside JSON does so twice.
    for times in (4, 2, 1):
        text = text.replace(folder.replace("\\", "\\" * times), "@")
    return re.sub(r"@(?:\\{1,4}[^\\\"'\s]+)+", lambda path: re.sub(r"\\+", "/", path[0]), text)


def settled(sent, timed):
    """The requests without the repeated questions for more output, and with the typed keys as one text."""
    out = []
    for version, command in sent:
        last = out[-1][1] if out else {}
        if command["action"] == "auth-write" and last.get("action") == "auth-write":
            last["data"] += command["data"]
        elif command["action"] not in ("auth-read", "run-read", "run-request-read") or not any(c == command for _, c in out):
            out.append([version, dict(command)])
    # How often it asked before a key was pressed depends on the time alone.
    if timed:
        out = [item for item in out if item[1]["action"] != "auth-read"]
    # The start and the first look at a run go out side by side.
    return sorted(out, key=lambda item: item[1]["action"]) if any(command["action"] == "run-start" for _, command in out) else out


def native_catalog(text, service=False):
    """The completion of Node without what the Blood CLI does not offer: `activate`, and the options of a service that knows no recovery."""
    gone = ("--config", "--recover")
    if not text.startswith("{"):
        lines = [line for line in text.split("\n") if line != "activate" and not (service and line in gone)]
        return "\n".join(lines)
    catalog = json.loads(text)
    del catalog["commands"]["activate"]
    catalog["commands"][""]["subcommands"].remove("activate")
    for action in ("install", "uninstall"):
        for option in gone:
            catalog["commands"][f"service {action}"]["options"].pop(option, None)
    return json.dumps(catalog, separators=(",", ":"), ensure_ascii=False) + "\n"


def brief(value):
    """The value with long texts as their digest, which keeps the record small."""
    if isinstance(value, str):
        return value if len(value) < 700 else f"{value[:200]}... {len(value)} characters, {hashlib.sha256(value.encode()).hexdigest()}"
    if isinstance(value, (list, tuple)):
        return [brief(item) for item in value]
    return {key: brief(item) for key, item in value.items()} if isinstance(value, dict) else value


# The shell leads the session, as in a real terminal, and tells the code of the program.
# It stays until everything is read: macOS can drop the last output when a leader ends.
LEADER = 'trap : INT; held=$1 tell=$2; shift 2; "$@"; echo $? > "/dev/fd/$tell"; read -r _ < "/dev/fd/$held"'


def terminal(line, keys, cwd, env, host, whole=False):
    """Answer each question of a program at a terminal. Its output stream stays a pipe,
    unless the program needs the `whole` terminal.
    A question like `@run-read` is the moment when the host gets that command."""
    import fcntl
    import pty
    import select
    import termios
    ours, theirs = pty.openpty()
    (held, release), (told, tell) = os.pipe(), os.pipe()

    child = sp.Popen(["/bin/sh", "-c", LEADER, "sh", str(held), str(tell), *line], stdin=theirs, stdout=theirs if whole else sp.PIPE, stderr=theirs, cwd=cwd, env=env, start_new_session=True, preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0), pass_fds=(held, tell))
    for end in (theirs, held, tell):
        os.close(end)
    shown, waiting, at, code = b"", list(keys), 0, None
    deadline = time.monotonic() + 15
    try:
        while time.monotonic() < deadline:
            asked = waiting and (any(c["action"] == waiting[0][0][1:] for _, c in host.commands) if waiting[0][0].startswith("@") else waiting[0][0].encode() in shown[at:])
            if asked:
                at = len(shown)
                time.sleep(0.05)
                answer = waiting.pop(0)[1]
                os.write(ours, answer if isinstance(answer, bytes) else answer.encode() + b"\r")
            if select.select([ours], [], [], 0.03 if code is None else 0)[0]:
                shown += os.read(ours, 65536)
            elif code is not None:
                break
            elif select.select([told], [], [], 0)[0]:
                code = int(os.read(told, 16))
        os.close(release)
        release = None
        out = b"" if whole else child.stdout.read()
        child.wait(timeout=10)
    finally:
        if release is not None:
            os.close(release)
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        if not whole:
            child.stdout.close()
        os.close(ours)
        os.close(told)
    require(code is not None, f"the program did not end, got {shown!r}")
    require(not waiting, f"no question {waiting}, got {shown!r}")
    for _, answer in keys:
        if isinstance(answer, str) and answer.startswith("s3cret") and answer.encode() in shown:
            raise AssertionError(f"a hidden answer was shown: {shown!r}")
    # A shell adds 128 to a signal, which Python shows as a negative number.
    return code if code < 128 else 128 - code, out, shown


def session(id="thread-1", **more):
    return {"id": id, "projectId": "project-1", "title": "Über \u0007 title", "agentKind": "codex", "presentationMode": "gui", "storedStatus": "idle", "archived": False, "done": True,
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-02T00:00:00.000Z", **more}


KEPT = {"formatVersion": 1, "scope": "persisted-profile"}
SAVED = {"formatVersion": 1, "scope": "saved-user"}
SERVER = {"id": "docs", "name": "Docs", "enabled": True, "transport": "http", "timeoutMs": 30000, "disabledToolCount": 1}
PROFILE = {"id": "work", "driver": "claude", "displayName": "Work", "enabled": True, "environmentNames": ["KEY_A", "KEY_B"]}
PROVIDER = {"runtimes": ["sdk", "cli"], "kind": "claude", "label": "Claude", "installed": True, "version": "2.1.0", "authState": "authenticated", "envKind": "posix",
            "providerMetadata": {"plan": "max", "authenticatedAs": "someone@example.com", "unknownMember": 1, "connectedProviders": [{"id": "x", "label": "X"}]}}
BARE = {"kind": "codex", "label": "Codex 🚀", "installed": False, "authState": "missing", "runtimes": [], "envKind": "wsl", "envDistro": "Ubuntu"}
PROVIDERS = {"providers": [PROVIDER, BARE, {**PROVIDER, "version": None, "kind": "pi"}], "profiles": [PROFILE, {**PROFILE, "id": "off", "enabled": False, "environmentNames": []}]}


def inventory(source="saved-cache", place=None, **observation):
    seen = {"source": "refresh"} if source == "refresh" else {"source": source, "state": "available", "version": 3, **observation}
    return {"profiles": PROVIDERS["profiles"], "configurationScope": "host", "providers": [PROVIDER, BARE], "observation": seen, "environment": place or {"kind": "native"}, "formatVersion": 1}


def updated(command):
    change = command["change"]
    row = session(command["threadId"], done=change["kind"] == "done", archived=change["kind"] == "archive")
    return {**KEPT, "change": change, "session": {**row, **({"title": change["title"]} if change["kind"] == "rename" else {})}, "runtime": "retired" if change["kind"] in ("archive", "done") else "unchanged"}


PLUGINS = {"formatVersion": 1, "scope": "global", "plugins": [{"name": "alpha", "version": None, "source": "user", "installed": True, "enabled": False, "hostSupported": True, "skillCount": 2, "mcpServerNames": ["one", "two"], "errorCount": 0, "warningCount": 1},
                                                              {"name": "beta", "version": "1.2", "source": "bundled", "installed": False, "enabled": True, "hostSupported": False, "skillCount": 0, "mcpServerNames": [], "errorCount": 3, "warningCount": 0}]}
CLIENTS = {"clients": [{"id": "c1", "scopes": ["session:read", "terminal:read"], "client": {"label": "Phone\u2028x", "deviceType": "mobile"}, "issuedAt": "a", "expiresAt": "2027", "connected": True}, {"id": "c2", "scopes": [], "issuedAt": "a", "expiresAt": "2028"}]}
METHODS = {"methods": [{"id": "oauth", "name": "Browser", "type": "agent"}, {"id": "key", "name": "Key", "type": "env_var", "variables": [{"name": "API_KEY"}, {"name": "ORG"}]}], "terminalLogin": False, "logout": True, "provider": {"kind": "claude", "n": 1.5}}
REPLIES = {
    "sessions-list": {"sessions": [session(), session("thread-2", archived=True, title="x" * 60)], "nextCursor": "next\ncursor", **KEPT},
    "sessions-inspect": lambda c: {**KEPT, "session": session(c["threadId"])},
    "sessions-stop": lambda c: {**KEPT, "threadId": c["threadId"], "retired": True},
    "sessions-update": updated,
    "providers-list": PROVIDERS,
    "providers-inventory": lambda c: inventory("refresh" if c["refresh"] else "saved-cache", {"kind": "wsl", "distro": c["wslDistro"]} if "wslDistro" in c else None),
    "providers-catalog": {"agents": [{"id": "goose", "name": "Goose", "description": "An agent\nof two lines", "extra": 1}]},
    "providers-drivers": {"formatVersion": 1, "scope": "saved-profile-drivers", "drivers": [{"id": "claude", "credentialEnvironmentName": "KEY"}, {"id": "codex", "credentialEnvironmentName": None}]},
    "plugins-list": PLUGINS, "plugins-refresh": PLUGINS,
    "mcp-list": {**SAVED, "servers": [SERVER, {**SERVER, "id": "b", "enabled": False, "transport": "stdio"}]},
    "mcp-inspect": lambda c: {**SAVED, "server": {"disabledTools": ["t1"], "headerNames": [], "environmentNames": ["A", "B\t"], **SERVER, "id": c["serverId"]}},
    "mcp-set-enabled": lambda c: {**SAVED, "change": "set-enabled", "serverId": c["serverId"], "enabled": c["enabled"]},
    "mcp-remove": lambda c: {**SAVED, "change": "remove", "serverId": c["serverId"]},
    "mcp-add": lambda c: {**SAVED, "formatVersion": 2, "change": "add", "serverId": c["server"]["id"]},
    "mcp-configure-checked": lambda c: {**SAVED, "formatVersion": 2, "change": "configure", "serverId": c["server"]["id"]},
    "mcp-prepare-configuration": lambda c: {**SERVER, "id": c["serverId"], "serverRevision": DIGEST},
    "mcp-check-add": lambda c: {**SAVED, "checked": True, "serverId": c["serverId"], "name": c["name"]},
    "clients-list": CLIENTS, "clients-revoke": {"revoked": True},
    "pairings-list": {"pairings": [{"id": "p1", "label": "Tablet", "expiresAt": "soon", "scopes": ["session:read"]}, {"id": "p2", "expiresAt": "later", "scopes": []}]}, "pairings-revoke": {"revoked": True, "list": [], "none": {}},
    "pairings-create": {"id": "p9", "pairingUrl": "https://box.example/pair#token=" + "k" * 43, "expiresAt": "2027-01-01T00:00:00.000Z", "scopes": ["session:read", "session:operate"], "label": 'My "phone"', "extra": 2},
    "auth-methods": METHODS,
    "auth-accounts": lambda c: {"agentKind": c["agentKind"], "environment": {"kind": "wsl", "distro": c["wslDistro"]} if "wslDistro" in c else {"kind": "native"}, "providers": [{"label": "GitHub", "id": "gh"}, {"label": "Other", "detail": "x"}]},
    "auth-login": {"authenticated": True}, "auth-logout": {"loggedOut": True},
    "providers-install": {"installed": True}, "providers-add": {"created": "work"}, "providers-configure": {"updated": True}, "providers-configure-checked": {"updated": True, "checked": True}, "providers-remove": {"removed": True}, "providers-unset-environment": {"names": ["A"]},
    "providers-check-add": lambda c: {"checked": True, "profileId": c["profile"]["id"], "driver": c["profile"]["driver"]},
    "providers-prepare-configuration": lambda c: {"profileId": c["instanceId"], "driver": "claude", "displayName": "Work", "profileRevision": DIGEST},
}
ODD = "The owner returned an unexpected reply."


def reading(lab, run):
    for args in (["sessions", "list"], ["sessions", "list", "--limit", "5", "--cursor", "abc", "--project", "project-1"], ["sessions", "inspect", "thread-1"], ["sessions", "inspect", "x" * 200], ["providers", "list"], ["providers", "list", "--refresh"],
                 ["providers", "list", "--wsl", "Ubuntu"], ["providers", "list", "--wsl", ""], ["providers", "catalog"], ["providers", "catalog", "--wsl", "Ubuntu"], ["providers", "drivers"], ["auth", "list"], ["auth", "list", "--wsl", "Ubuntu"], ["auth", "methods", "claude"],
                 ["auth", "methods", "claude", "--runtime", "sdk", "--wsl", "Ubuntu"], ["auth", "accounts", "claude"], ["auth", "accounts", "claude", "--wsl", "Ubuntu"], ["clients", "list"], ["pairings", "list"], ["plugins", "list"], ["plugins", "refresh"], ["mcp", "list"], ["mcp", "inspect", "docs"]):
        for json_flag in ([], ["--json"]):
            run("read", args + json_flag, REPLIES)
    empty = {"sessions-list": {**KEPT, "sessions": [], "nextCursor": None}, "providers-list": {"providers": [], "profiles": []}, "clients-list": {"clients": []}, "pairings-list": {"pairings": []}, "mcp-list": {**SAVED, "servers": []}, "plugins-list": {**PLUGINS, "plugins": []}, "providers-catalog": {"agents": []},
             "auth-methods": {"methods": [], "terminalLogin": True, "logout": False}, "auth-accounts": {"agentKind": "a", "environment": {"kind": "native"}, "providers": []}, "providers-drivers": {**REPLIES["providers-drivers"], "drivers": []}}
    for args in (["sessions", "list"], ["auth", "list"], ["clients", "list"], ["pairings", "list"], ["mcp", "list"], ["plugins", "list"], ["providers", "catalog"], ["auth", "methods", "a"], ["auth", "accounts", "a"], ["providers", "drivers"]):
        run("empty", args, empty)
    for state in ("missing", "invalid", "incompatible", "unavailable"):
        for version in (None, 7):
            run("cache", ["providers", "list"], {"providers-inventory": inventory(state=state, version=version)})


def wrong_replies(lab, run):
    for args, action, reply in ((["sessions", "list", "--limit", "1"], "sessions-list", REPLIES["sessions-list"]), (["sessions", "list", "--project", "other"], "sessions-list", REPLIES["sessions-list"]), (["sessions", "inspect", "a"], "sessions-inspect", {**KEPT, "session": session("b")}),
                                (["sessions", "stop", "a", "--yes"], "sessions-stop", {**KEPT, "threadId": "b", "retired": True}), (["sessions", "rename", "a", "--title", "New"], "sessions-update", {**KEPT, "change": {"kind": "rename", "title": "Old"}, "session": session("a"), "runtime": "unchanged"}),
                                (["sessions", "archive", "a", "--yes"], "sessions-update", {**KEPT, "change": {"kind": "archive"}, "session": session("a"), "runtime": "retired"}), (["sessions", "done", "a", "--yes"], "sessions-update", {**KEPT, "change": {"kind": "done"}, "session": session("a"), "runtime": "unchanged"}),
                                (["mcp", "enable", "a"], "mcp-set-enabled", {**SAVED, "change": "set-enabled", "serverId": "a", "enabled": False}), (["mcp", "enable", "a"], "mcp-set-enabled", {**SAVED, "change": "remove", "serverId": "a"}), (["mcp", "remove", "a", "--yes"], "mcp-remove", {**SAVED, "change": "remove", "serverId": "b"}),
                                (["providers", "list"], "providers-inventory", inventory("refresh")), (["providers", "list", "--refresh"], "providers-inventory", inventory()), (["providers", "list", "--wsl", "A"], "providers-inventory", inventory(place={"kind": "wsl", "distro": "B"})), (["providers", "list"], "providers-inventory", inventory(place={"kind": "wsl", "distro": "B"}))):
        for json_flag in ([], ["--json"]):
            run("other target", args + json_flag, {action: reply})
    for args, action, reply in ((["sessions", "list"], "sessions-list", {**REPLIES["sessions-list"], "more": 1}), (["sessions", "list"], "sessions-list", {**KEPT, "sessions": [session(id="")], "nextCursor": None}), (["sessions", "inspect", "a"], "sessions-inspect", {**KEPT, "scope": "other", "session": session("a")}),
                                (["mcp", "list"], "mcp-list", {**SAVED, "servers": [{**SERVER, "timeoutMs": 0}]}), (["mcp", "list"], "mcp-list", []), (["plugins", "list"], "plugins-list", 5), (["clients", "list"], "clients-list", {}), (["providers", "catalog"], "providers-catalog", {"agents": [{"id": 1}]}),
                                (["auth", "list"], "providers-list", {"providers": [{}], "profiles": []}), (["auth", "methods", "a"], "auth-methods", {"methods": []}), (["pairings", "list"], "pairings-list", {"pairings": [{"id": "x"}]}), (["providers", "list"], "providers-inventory", {**inventory(), "formatVersion": 2})):
        run("odd reply", args, {action: reply}, says=ODD)


def changing(lab, run):
    for args in (["sessions", "stop", "t", "--yes"], ["sessions", "rename", "t", "--title", "  New é  "], ["sessions", "archive", "t", "--yes"], ["sessions", "unarchive", "t"], ["sessions", "done", "t", "--yes"], ["sessions", "reopen", "t"], ["providers", "install", "goose"], ["providers", "install", "goose", "--wsl", "U"],
                 ["providers", "add", "work", "--driver", "claude"], ["providers", "add", "work", "--driver", "claude", "--name", "My work", "--config-file", "config.json", "--env-file", "env.json"], ["providers", "configure", "work", "--name", " Name "], ["providers", "configure", "work", "--enable"],
                 ["providers", "configure", "work", "--disable", "--config-file", "config.json"], ["providers", "configure", "work", "--env-file", "env.json"], ["providers", "configure", "work"], ["providers", "remove", "work", "--yes"], ["providers", "unset-env", "work", "A", "B"], ["mcp", "enable", "d"], ["mcp", "disable", "d"], ["mcp", "remove", "d", "--yes"],
                 ["mcp", "add", "d", "--config-file", "stdio.json"], ["mcp", "add", "h", "--config-file", "http.json"], ["mcp", "configure", "d", "--config-file", "stdio.json", "--yes"], ["clients", "revoke", "c"], ["clients", "remove", "c"], ["pairings", "revoke", "p"], ["pairings", "create"],
                 ["pairings", "create", "--preset", "viewer", "--label", " Phone ", "--ttl", "1h"], ["pairings", "create", "--scope", "session:read", "--scope=ports:forward", "--ttl", "1000ms"], ["auth", "login", "claude", "--method", "oauth"], ["auth", "login", "claude"], ["auth", "logout", "claude"], ["auth", "logout", "claude", "--credential", "c", "--runtime", "r"]):
        for json_flag in ([], ["--json"]):
            run("change", args + json_flag, REPLIES, files={"config.json": {"a": [1, 2.5, None], "b": {"c": "é"}}, "env.json": {"A": "1", "B": "secret"}, "stdio.json": {"transport": {"command": "run", "type": "stdio"}, "name": "D", "id": "d"},
                                                                  "http.json": {"id": "h", "name": "H.h", "enabled": False, "timeoutMs": 5, "description": "x", "disabledTools": ["t"], "transport": {"type": "http", "url": "https://h.example/mcp?x=1", "headers": {"X-A": "b"}}}})
    run("input", ["providers", "configure", "work", "--env-stdin"], REPLIES, data=b'{"A":"x\\u00e9"}')
    run("input", ["mcp", "add", "d", "--config-stdin"], REPLIES, data=json.dumps({"id": "d", "name": "D", "transport": {"type": "sse", "url": "http://a/"}}).encode())
    for data in (b"", b"[]", b"{", b'{"A":1}', b'{"1A":"x"}', b'{"__proto__":"x"}', b"\xff", b'{"A":"' + b"x" * 70000 + b'"}', b'{"A":"' + b"x" * 16385 + b'"}'):
        run("input", ["providers", "configure", "work", "--env-stdin"], REPLIES, data=data)
    good = {"id": "d", "name": "D", "transport": {"type": "stdio", "command": "run"}}
    for change in ({"id": "e"}, {"name": "poracode"}, {"name": "-x"}, {"name": "a b"}, {"extra": 1}, {"enabled": 1}, {"timeoutMs": 0}, {"timeoutMs": 1.5}, {"disabledTools": [""]}, {"transport": {"type": "stdio", "command": ""}}, {"transport": {"type": "stdio", "command": "x", "cwd": ""}}, {"transport": {"type": "stdio", "command": "x", "args": [1]}},
                   {"transport": {"type": "stdio", "command": "x", "env": {"A": 1}}}, {"transport": {"type": "http", "url": "ftp://x"}}, {"transport": {"type": "http", "url": "https://u:p@x"}}, {"transport": {"type": "http", "url": "https://x#f"}}, {"transport": {"type": "sse", "url": "x"}}, {"transport": {"type": "stdio", "command": "x", "env": {"A": "«redacted»"}}}, {"transport": {"type": "other"}}):
        run("definition", ["mcp", "add", "d", "--config-stdin"], REPLIES, data=json.dumps({**good, **change}).encode())
    for data in (b"", b"{", b"\xff", b" " * 65537, b"[]", b"null"):
        run("definition", ["mcp", "add", "d", "--config-stdin"], REPLIES, data=data)
    run("missing file", ["mcp", "add", "d", "--config-file", "none.json"], REPLIES)
    run("missing file", ["providers", "add", "w", "--driver", "d", "--config-file", "none.json"], REPLIES)
    run("odd file", ["providers", "configure", "w", "--env-file", "e.json"], REPLIES, files={"e.json": {"A": 1}}, says="Invalid environment JSON file.")


def confirming(lab, run):
    for args, question in ((["sessions", "stop", "thread-1"], "confirm: "), (["sessions", "archive", "thread-1"], "confirm: "), (["sessions", "done", "thread-1"], "confirm: "), (["mcp", "remove", "thread-1"], "confirm: "), (["providers", "remove", "thread-1"], "confirm: "), (["mcp", "configure", "thread-1", "--config-file", "s.json"], "confirm: ")):
        files = {"s.json": {"id": "thread-1", "name": "D", "transport": {"type": "stdio", "command": "run"}}}
        run("without terminal", args, REPLIES, files=files)
        run("without terminal", args + ["--json"], REPLIES, files=files)
        for answer in ("thread-1", "other", " thread-1 ", "thread-12\x7f", b"\x03", b"\x04", "th\x15thread-1", "thread\x1b[D-1"[:0] + "thread-1"):
            run("question", args, REPLIES, keys=[(question, answer)], files=files)
    single = {**REPLIES, "auth-methods": {**METHODS, "methods": METHODS["methods"][:1]}}
    preferred = {**REPLIES, "auth-methods": {**METHODS, "terminalPreferred": True}}
    for answer in ("1", "3", "0", "x", "", "4"):
        run("choose", ["auth", "logout"], REPLIES, keys=[("Provider number: ", answer)])
    run("choose", ["auth", "methods"], {**REPLIES, "providers-list": {"providers": [], "profiles": []}}, keys=[])
    for replies in (single, preferred):
        run("choose", ["auth", "login", "claude"], replies, keys=[])
    for answer in ("1", "2", "3", ""):
        run("choose", ["auth", "login", "claude", "--wsl", "U"], REPLIES, keys=[("method number: ", answer)])
    run("hidden", ["providers", "add", "work", "--driver", "claude", "--prompt-env", "A", "--prompt-env", "B"], REPLIES, keys=[("A (hidden): ", "s3cret-1"), ("B (hidden): ", "s3cret-é-2")])
    run("hidden", ["providers", "add", "work", "--driver", "claude", "--prompt-env", "A"], REPLIES, keys=[("A (hidden): ", "")])
    run("hidden", ["providers", "add", "work", "--driver", "claude", "--prompt-env", "A"], REPLIES, keys=[("A (hidden): ", "s3cret" + "y" * 3000)])
    run("hidden", ["providers", "add", "work", "--driver", "claude", "--prompt-env", "A"], REPLIES, keys=[("A (hidden): ", b"abc\x03")])
    run("hidden", ["providers", "configure", "work", "--prompt-env", "A", "--name", "N"], REPLIES, keys=[("A (hidden): ", "s3cret-1")])
    run("hidden", ["providers", "configure"], REPLIES, keys=[("Profile number: ", "1"), ("will be hidden): ", "A, B"), ("A (hidden): ", "s3cret-1"), ("B (hidden): ", "s3cret-2")])
    run("hidden", ["providers", "configure"], REPLIES, keys=[("Profile number: ", "9")])
    run("hidden", ["providers", "configure"], {**REPLIES, "providers-list": {"providers": [], "profiles": []}}, keys=[])
    run("hidden", ["providers", "configure", "work"], REPLIES, keys=[("will be hidden): ", "A,A")])
    run("hidden", ["providers", "configure", "gone", "--prompt-env", "A"], REPLIES, keys=[])
    run("hidden", ["providers", "configure", "work", "--prompt-env", "A"], {**REPLIES, "providers-prepare-configuration": {"profileId": "work", "driver": "codex", "displayName": "Work", "profileRevision": DIGEST}}, keys=[])
    stdio = [("Transport (", ""), ("command (literal", "s3cret-run"), ("Arguments", '["a"]'), ("Environment JSON", '{"K":"s3cret"}'), ("Working directory", "")]
    run("guided", ["mcp", "add"], REPLIES, keys=[("Server ID: ", "files"), ("Server name [files]: ", ""), *stdio, ("ID to save: ", "files")])
    run("guided", ["mcp", "add", "files"], REPLIES, keys=[("Server name [files]: ", "Files"), *stdio, ("ID to save: ", "no")])
    run("guided", ["mcp", "add", "web"], REPLIES, keys=[("Server name [web]: ", ""), ("Transport (", "HTTP"), ("Server URL", "https://s3cret.example/"), ("Headers", ""), ("ID to save: ", "web")])
    run("guided", ["mcp", "add", "web"], REPLIES, keys=[("Server name [web]: ", ""), ("Transport (", "ftp")])
    run("guided", ["mcp", "add", "web"], REPLIES, keys=[("Server name [web]: ", ""), ("Transport (", "sse"), ("Server URL", "s3cret"), ("Headers", "{")])
    run("guided", ["mcp", "add", "web"], REPLIES, keys=[("Server name [web]: ", "chrome")])
    run("guided", ["mcp", "add", "web"], {**REPLIES, "mcp-check-add": Fail("It exists already.")}, keys=[("Server name [web]: ", "")])


def logging_in(lab, run):
    def host(output, code=0, **more):
        state = {"at": 0, "typed": ""}

        def read(_):
            step = output[min(state["at"], len(output) - 1)]
            wants = step[1] if isinstance(step, tuple) else ""
            if wants and wants not in state["typed"]:
                return {"data": "", "cursor": state["at"], "finished": False}
            state["at"] += 1
            done = state["at"] > len(output) - 1
            return {"data": step[0] if isinstance(step, tuple) else step, "cursor": state["at"], "finished": done, **({"exitCode": code} if done and code is not None else {})}

        def write(command):
            state["typed"] += command["data"]
            return {}
        return {**REPLIES, "auth-login": {"sessionId": UUID}, "auth-read": read, "auth-write": write, "auth-close": {}, **more}
    for code in (0, 3, None):
        for json_flag in ([], ["--json"]):
            run("login", ["auth", "login", "claude", "--method", "oauth", *json_flag], lambda code=code: host(["open the page\r\n", "bye"], code))
    run("login", ["auth", "login", "claude", "--method", "oauth"], lambda: host(["x"], **{"auth-close": Fail("busy")}))
    run("login", ["auth", "login", "claude", "--method", "oauth"], lambda: host(["x"], **{"auth-read": Fail("gone")}))


def stopping(lab, run):
    waits = lambda c: {"data": "" if c["cursor"] else "open the page", "cursor": 1, "finished": False}
    login = {**REPLIES, "auth-login": {"sessionId": UUID}, "auth-read": waits, "auth-write": {}, "auth-close": {}}
    run("login", ["auth", "login", "claude", "--method", "oauth"], login, keys=[("open the page", b"\x03")])
    run("login", ["auth", "login", "claude", "--method", "oauth"], {**login, "auth-close": Fail("busy")}, keys=[("open the page", b"\x03")])

    def typed():
        state = {"text": ""}

        def write(command):
            state["text"] += command["data"]
            return {}

        def read(command):
            if state["text"].endswith("\r"):
                return {"data": "done", "cursor": 2, "finished": True, "exitCode": 0}
            return waits(command)
        return {**login, "auth-read": read, "auth-write": write}
    run("login", ["auth", "login", "claude", "--method", "oauth"], typed, keys=[("open the page", "s3cret é🚀")])
    oauth = {"formatVersion": 1, "scope": "saved-user-oauth", "server": SERVER, "usableCredentials": True, "headerAuthorization": False, "sharedServerIds": ["docs"], "serverRevision": DIGEST}

    def step(name, authorization, pause=0):
        def reply(c):
            time.sleep(pause)
            return {"version": 1, "operationId": c["operationId"], "action": name, "target": {"scope": "saved-user", "serverId": "docs"}, "authorization": authorization}
        return reply
    sign_in = {"mcp-auth-status": oauth, "mcp-auth-start": step("start", {"status": "redirect", "flowId": UUID, "authorizationUrl": "https://sso.example/"}), "mcp-auth-wait": step("wait", {"status": "authorized"}, 3), "integration-auth-cancel": lambda c: {"version": 1, "operationId": c["operationId"], "action": "cancel", "cancelled": True}}
    run("sign in", ["mcp", "auth", "login", "docs"], sign_in, keys=[("Keep this terminal open", b"\x03")])
    meta = {"formatVersion": 1, "scope": "persisted-thread", "threadId": "t", "exportId": UUID}

    def slow(c):
        time.sleep(3)
        raise Fail("late")
    export = {"sessions-export-start": {**meta, "format": "poracode-session-json", "chunkBytes": 65536, "expiresAt": 5}, "sessions-export-read": slow, "sessions-export-cancel": {**meta, "closed": True}}
    for output in ([], ["--output", "o"]):
        run("export", ["sessions", "export", "t", *output], export, keys=[("@sessions-export-read", b"\x03")])


def refusals(lab, run):
    # A host that `serve` started without PORACODE_BASE_DIR. Node cannot find it.
    run("host unnamed", ["sessions", "list"], REPLIES, fault="unnamed", instead="thread-1")
    for fault in ("old", "no-admin", "refused", "syntax", "proof", "unsigned", "cut", "version", "request-id"):
        for json_flag in ([], ["--json"]):
            run(f"host {fault}", ["sessions", "list", *json_flag], REPLIES, fault=fault)
    for words in ("Not found.", "bad token=abc Bearer abcdef next", "Authorization: Bearer abc.def", "authorization=abcdefghijklmnop1234 x", "see poracode://pair?x=1 now", "k" * 43 + " " + "k" * 42, "two\nlines\u0085", "PORACODE_SECRET_STORAGE_KEY=abc def", "control is unavailable", "ENOENT: no such file", "the control\nunavailable", "é" * 1999):
        for json_flag in ([], ["--json"]):
            run("host words", ["sessions", "list", *json_flag], {"sessions-list": Fail(words)})
    for base, env in ((["--base-dir", "@/profile"], {"PORACODE_BASE_DIR": None}), (["--base-dir", "@/x/../profile/"], {}), (["--base-dir", "@/none"], {}), (["--base-dir", "@/profile.host-v1"], {}), (["--base-dir", "/"], {}), (["--base-dir", "../profile"], {}), (["--base-dir"], {}), (["--base-dir", "--json"], {}), (["--base-dir", "a", "--base-dir", "b"], {})):
        run("profile", ["sessions", "list", *base], REPLIES, env=env)
        run("profile", ["sessions", *base, "list", "--json"], REPLIES, env=env)
    for env in ({"PORACODE_BASE_DIR": None}, {"PORACODE_BASE_DIR": None, "PORACODE_APP_VERSION": "1.0.0-nightly.5"}, {"PORACODE_BASE_DIR": "  "}, {"PORACODE_BASE_DIR": "relative"}, {"PORACODE_BASE_DIR": "@/home/.poracode-nightly"}, {"PORACODE_BASE_DIR": "@/home/.poracode", "PORACODE_APP_VERSION": "2.0.0-nightly.1"}, {"PORACODE_BASE_DIR": "@/home/.poracode-nightly", "PORACODE_APP_VERSION": "dev"}):
        run("channel", ["sessions", "list"], REPLIES, env=env)


GROUPS = {"providers": "list drivers catalog install add configure remove unset-env", "auth": "list accounts methods login logout", "sessions": "list inspect stop rename archive unarchive done reopen", "plugins": "list refresh", "mcp": "list inspect enable disable remove add configure", "clients": "list revoke remove", "pairings": "list revoke create"}
WORDS = ["--json", "--json=1", "--yes", "--limit", "--limit=0", "--limit=101", "--limit=5", "--limit=1e1", "--limit=", "--cursor=c", "--cursor=", "--project=p", "--title", "--title=T", "--title=  ", "--wsl=U", "--wsl", "--runtime=r", "--method=m", "--credential=c", "--driver=d", "--driver", "--name=N", "--name=", "--name=-x", "--enable", "--disable", "--refresh",
         "--config-file=c.json", "--config-file=", "--env-file=e.json", "--env-stdin", "--config-stdin", "--prompt-env=A", "--prompt-env=1", "--preset=viewer", "--preset=admin", "--preset=", "--scope=session:read", "--scope=x", "--label=L", "--label=", "--ttl=5m", "--ttl=1x", "--ttl=0s", "--ttl=25h", "--qr", "--bogus", "-x", "-xyz", "-", "--", "id", "a b", "é", "", "A", "-1", "--=x", "--a=x"]


def lines(lab, run):
    files = {"c.json": {"id": "id", "name": "N", "transport": {"type": "stdio", "command": "x"}}, "e.json": {"A": "1"}}
    for group in GROUPS:
        for action in ("", "nothing", "-x", "--json"):
            run("usage", [group, *([action] if action else [])], REPLIES)
        for action in GROUPS[group].split():
            run("bare", [group, action], REPLIES)
    chance = random.Random(int(os.environ.get("ADMIN_SEED", "7")))
    pairs = [(g, a) for g in GROUPS for a in GROUPS[g].split() if (g, a) != ("providers", "drivers")]
    for _ in range(int(os.environ.get("ADMIN_FUZZ", "260"))):
        group, action = chance.choice(pairs)
        run("line", [group, action, *chance.choices(WORDS, k=chance.randint(1, 4))], REPLIES, files=files, data=b'{"A":"1"}')


def helping(lab, run):
    for group in [*GROUPS, "projects"]:
        actions = GROUPS.get(group, "list inspect add").split() + {"sessions": ["export"], "providers": ["custom"], "mcp": ["auth"], "plugins": ["accounts", "catalogs", "inspect", "install"]}.get(group, [])
        for action in ("", *actions, "nothing", "-x"):
            for flag in ("--help", "-h"):
                run("help", [group, *([action] if action else []), flag], env={"PORACODE_BASE_DIR": "relative"})
    for group in ("run", "-p", "configure", "tui", "init-tls"):
        run("help", [group, "--help"])


def codes(lab, run):
    # Lowercase text around every size of the symbol, so that Node packs it as bytes too.
    for size in (1, 14, 15, 26, 27, 60, 61, 104, 122, 123, 180, 181, 213, 214, 400, 700, 1100, 2000, 2331, 2332):
        for json_flag in ([], ["--label", "L"]):
            run("qr", ["pairings", "create", "--qr", *json_flag], {"pairings-create": {**REPLIES["pairings-create"], "pairingUrl": ("https://box.example/" + "ab-_xyz" * 400)[:max(size, 12)]}, "pairings-revoke": {}},
                **({"says": None} if size else {}))


def project(id="p-1", place=None, **more):
    return {"createdAt": "2026", "id": id, "name": "Näme", "location": place or {"kind": "posix", "path": "/srv/a"}, "disabled": False, **more}


def projects(lab, run):
    wsl = {"kind": "wsl", "distro": "U", "linuxPath": "/home/a", "uncPath": "\\\\wsl$\\U\\home\\a"}
    replies = {"projects-list": {**KEPT, "projects": [project(), project("p-2", wsl, disabled=True), project("p-3", {"kind": "windows", "path": "C:\\a", "remoteServerId": "r", "more": 1})], "nextCursor": "c\n2"}, "projects-inspect": lambda c: {**KEPT, "project": project(c["projectId"], wsl)}, "projects-add": lambda c: {**KEPT, "created": c["path"].endswith("new"), "project": project(place={"kind": "posix", "path": c["path"]})}}
    for args in (["list"], ["list", "--limit", "3", "--cursor", "x"], ["inspect", "p-2"], ["add", "new"], ["add", "../old/./b/", "--name", " N "], ["add", "/"], ["list", "x"], ["inspect"], ["inspect", " "], ["add", "a", "b"], ["list", "--limit", "0"], ["list", "--limit", "05"], ["list", "--limit", "x"], [], ["drop"], ["add", "a", "--limit", "1"], ["list", "--limit", "2"]):
        for json_flag in ([], ["--json"]):
            run("projects", ["projects", *args, *json_flag], replies)
    run("projects", ["projects", "list"], {"projects-list": {**KEPT, "projects": [], "nextCursor": None}})
    run("projects", ["projects", "inspect", "a"], {"projects-inspect": {**KEPT, "project": project("b")}})
    run("projects", ["projects", "inspect", "a"], {"projects-inspect": {**KEPT, "project": project("a", {"kind": "mac", "path": "/"})}}, says=ODD)
    run("projects", ["projects", "list", "--limit", "101"], says="Use projects list")
    run("projects", ["projects", "list", "--cursor", ""], says="Use projects list")
    run("projects", ["projects", "add", "a", "--name", " "], says="Use an exact project ID")


def exports(lab, run):
    import base64
    import hashlib

    def host(data, **change):
        meta = {"formatVersion": 1, "scope": "persisted-thread", "threadId": "t", "exportId": UUID}

        def read(c):
            at = c["offset"]
            part = data[at:at + 65536]
            if "part" in change and at == 65536:
                return change["part"](meta, at, part)
            if part:
                return {**meta, "offset": at, "nextOffset": at + len(part), "data": base64.b64encode(part).decode(), "finished": False}
            return {**meta, "offset": at, "nextOffset": at, "data": "", "sha256": change.get("sum") or hashlib.sha256(data).hexdigest(), "finished": True}
        return {"sessions-export-start": {**meta, "format": "poracode-session-json", "chunkBytes": 65536, "expiresAt": 5, **change.get("start", {})}, "sessions-export-read": read, "sessions-export-cancel": change.get("cancel", {**meta, "closed": True})}
    big = json.dumps({"text": "é" * 100000}).encode()
    for data in (b"", b"{}", big):
        for output in ([], ["--output", "-"], ["--output", "out.json"], ["--output", "@/work/out.json"]):
            run("export", ["sessions", "export", "t", *output], lambda data=data: host(data))
    run("export", ["sessions", "export", "t", "--output", "there.json"], lambda: host(b"x"), files={"there.json": "old"})
    run("export", ["sessions", "export", "t", "--output", "none/out.json"], lambda: host(b"x"))
    run("export", ["sessions", "export", "t", "--output", "o"], lambda: host(b"x", sum=DIGEST))
    run("export", ["sessions", "export", "t", "--output", "o"], lambda: host(b"x", sum=DIGEST, cancel=Fail("busy")))
    run("export", ["sessions", "export", "u", "--output", "o"], lambda: host(b"x"))
    for part in (lambda m, at, p: {**m, "offset": at, "nextOffset": at + 5, "data": "AAAA", "finished": False}, lambda m, at, p: {**m, "exportId": OTHER, "offset": at, "nextOffset": at + 3, "data": "AAAA", "finished": False}, lambda m, at, p: {**m, "offset": 0, "nextOffset": 3, "data": "AAAA", "finished": False}, lambda m, at, p: {**m, "offset": at, "nextOffset": at + 3, "data": "AA-_", "finished": False}):
        run("export", ["sessions", "export", "t", "--output", "o"], lambda part=part: host(big, part=part))
    run("export", ["sessions", "export", "t"], {"sessions-export-start": Fail("busy")})
    for args in ([], ["a", "b"], ["a", "--output", " "], ["a", "--output"], ["a", "--json"]):
        run("export", ["sessions", "export", *args])


AGENT = {"id": "mine", "kind": "acp-generic:mine", "displayName": "Mine", "enabled": True, "revision": DIGEST, "command": {"binary": "agent", "argumentCount": 2, "cwd": "fixed", "fixedCwd": "/x"}, "environmentNames": ["A"], "authMode": "none", "models": []}


def agents(lab, run):
    def reply(command):
        inner = command["command"]
        base = {"scope": "custom-native-acp", "version": 1, "action": inner["action"]}
        more = {"list": {"agents": [AGENT, {**AGENT, "id": "b", "kind": "acp-generic:b", "enabled": False, "command": {"binary": "b", "argumentCount": 0, "cwd": "project"}, "environmentNames": [], "models": ["m", "n"]}]}, "check-add": {"checked": True, "id": inner.get("id")}, "remove": {"removed": True, "id": inner.get("id")}}
        return {**base, **more.get(inner["action"], {"agent": {**AGENT, "id": inner.get("id"), "kind": f"acp-generic:{inner.get('id')}"}})}
    replies = {"custom-providers": reply}
    files = {"a.json": {"binary": "agent", "args": ["--stdio"]}, "full.json": {"binary": "agent", "cwd": "fixed", "fixedCwd": "/x", "authMode": "envVar", "authEnvVar": "KEY", "capabilities": {"models": ["m"], "modes": ["x"]}}, "bad.json": {"binary": ""}, "fixed.json": {"binary": "a", "cwd": "fixed"}, "env.json": {"A": "1"}, "sealed.json": {"A": "lc-safe:v1:x"}, "text.json": "{"}
    for args in (["list"], ["inspect", "mine"], ["add", "mine", "--config-file", "a.json"], ["add", "mine", "--config-file", "full.json", "--name", "N", "--env-file", "env.json"], ["configure", "mine", "--enable"], ["configure", "mine", "--disable", "--name", "N", "--config-file", "a.json"], ["remove", "mine", "--yes"], ["remove", "mine"], ["add", "mine"], ["configure", "mine"], ["list", "x"], ["inspect"],
                 ["add", "mine", "--config-file", "text.json"], ["add", "mine", "--config-file", "none.json"], ["configure", "mine", "--enable", "--disable"], ["configure", "mine", "--env-stdin", "--env-file", "env.json"], ["add", "mine", "--config-file", "a.json", "--prompt-env", "A"]):
        for json_flag in ([], ["--json"]):
            run("agents", ["providers", "custom", *args, *json_flag], replies, files=files)
    run("agents", ["providers", "custom", "configure", "mine", "--env-stdin"], replies, data=b'{"A":""}')
    run("agents", ["providers", "custom", "list"], {"custom-providers": {"scope": "custom-native-acp", "version": 1, "action": "list", "agents": []}})
    run("agents", ["providers", "custom", "inspect", "mine"], {"custom-providers": {"scope": "custom-native-acp", "version": 1, "action": "inspect", "agent": {**AGENT, "id": "other", "kind": "acp-generic:other"}}})
    run("agents", ["providers", "custom", "remove", "mine"], replies, keys=[("configuration: ", "mine")])
    run("agents", ["providers", "custom", "remove", "mine"], replies, keys=[("configuration: ", "no")])
    run("agents", ["providers", "custom", "add", "mine", "--config-file", "a.json", "--prompt-env", "A", "--prompt-env", "B"], replies, keys=[("A (hidden; empty removes): ", "s3cret-1"), ("B (hidden; empty removes): ", "")], files=files)
    for name, says in (("bad.json", "Invalid ACP definition."), ("fixed.json", "Invalid ACP definition.")):
        run("agents", ["providers", "custom", "add", "mine", "--config-file", name], replies, files=files, says=says)
    run("agents", ["providers", "custom", "configure", "mine", "--env-file", "sealed.json"], replies, files=files, says="Enter plaintext environment values")
    for args in ([], ["drop"], ["inspect", "x" * 117], ["inspect", "-"], ["inspect", "a b"]):
        run("agents", ["providers", "custom", *args], replies, says="Run providers custom --help.")


ACCOUNT = {"id": UUID, "pluginName": "alpha", "serverName": "one", "label": "Me", "scopes": ["a", "b"], "status": "connected", "selected": True}


def accounts(lab, run):
    def accounts_reply(operation, rows, **more):
        return {"formatVersion": 1, "scope": "plugin-service-accounts", "pluginName": "alpha", "operation": operation, "accounts": rows, **more}
    other = {**ACCOUNT, "id": OTHER, "scopes": [], "status": "expired", "selected": False}
    oauth = {"formatVersion": 1, "scope": "saved-user-oauth"}
    status = lambda **m: {**oauth, "server": {k: v for k, v in SERVER.items()}, "usableCredentials": True, "headerAuthorization": False, "sharedServerIds": ["docs", "b"], "serverRevision": DIGEST, **m}
    replies = {"plugin-accounts-list": accounts_reply("list", [ACCOUNT, other]), "plugin-account-select": accounts_reply("select", [ACCOUNT, other]), "plugin-account-logout": accounts_reply("logout", [{**ACCOUNT, "status": "disconnected"}]), "mcp-auth-status": status(), "mcp-auth-logout": {**oauth, "serverId": "docs", "loggedOut": True, "headerAuthorization": True, "sharedServerIds": ["docs"]}}
    target = ["alpha", "--server", "one", "--account", UUID]
    for args in (["plugins", "accounts", "list", "alpha"], ["plugins", "accounts", "select", *target], ["plugins", "accounts", "logout", *target, "--yes"], ["plugins", "accounts", "logout", *target], ["mcp", "auth", "status", "docs"], ["mcp", "auth", "logout", "docs", "--yes"], ["mcp", "auth", "logout", "docs"], ["mcp", "auth", "status", "other"], ["mcp", "auth", "logout", "other", "--yes"],
                 ["plugins", "accounts"], ["plugins", "accounts", "drop"], ["plugins", "accounts", "list"], ["plugins", "accounts", "list", "Bad"], ["plugins", "accounts", "list", "beta"], ["plugins", "accounts", "select", "alpha"], ["plugins", "accounts", "select", "alpha", "--server", "one", "--account", "x"], ["plugins", "accounts", "select", "alpha", "--server", "one", "--account", OTHER], ["mcp", "auth"], ["mcp", "auth", "status"], ["mcp", "auth", "status", "a", "b"], ["mcp", "auth", "status", ""], ["mcp", "auth", "status", "docs", "--yes"]):
        for json_flag in ([], ["--json"]):
            run("accounts", [*args, *json_flag], replies)
    run("accounts", ["plugins", "accounts", "list", "alpha"], {"plugin-accounts-list": accounts_reply("list", [])})
    run("accounts", ["mcp", "auth", "status", "docs"], {"mcp-auth-status": status(usableCredentials=False, headerAuthorization=True, sharedServerIds=["docs", "docs"])})
    for answer in ("docs", "no"):
        run("accounts", ["mcp", "auth", "logout", "docs"], replies, keys=[("OAuth slot: ", answer)])
    for answer in (UUID, "no"):
        run("accounts", ["plugins", "accounts", "logout", *target], replies, keys=[("locally: ", answer)])

    def login(begin, end=None, given=None, **more):
        def step(name, authorization):
            def reply(c):
                place = given or ({"scope": "saved-user", "serverId": c["serverId"]} if "serverId" in c else {"scope": "plugin-service", "pluginName": c["pluginName"], "serverName": c["serverName"], "accountId": c.get("accountId", OTHER)})
                return {"version": 1, "operationId": more.get("operation") or c["operationId"], "action": name, "target": place, "authorization": authorization}
            return reply
        cancel = more.get("cancel") or (lambda c: {"version": 1, "operationId": c["operationId"], "action": "cancel", "cancelled": True})
        return {**replies, "mcp-auth-status": status(headerAuthorization=more.get("header", False)), "mcp-auth-start": step("start", begin), "plugin-account-start": step("start", begin), "mcp-auth-wait": step("wait", end), "plugin-account-wait": step("wait", end), "integration-auth-cancel": cancel}
    page = {"status": "redirect", "flowId": UUID, "authorizationUrl": "https://sso.example/a?b=c"}
    done, refused = {"status": "authorized"}, {"status": "error", "message": "It was denied."}
    for args in (["mcp", "auth", "login", "docs"], ["plugins", "accounts", "login", "alpha", "--server", "one", "--label", " Me "], ["plugins", "accounts", "login", "alpha", "--server", "one", "--label", "Me", "--account", UUID]):
        for json_flag in ([], ["--json"]):
            for replies_now in (login(done), login(page, done), login(refused), login(page, refused), login(page, done, operation=OTHER), login(done, given={"scope": "saved-user", "serverId": "x"}), login(refused, cancel=Fail("gone")), login(done, header=True)):
                run("sign in", [*args, *json_flag], replies_now)
    for args in (["mcp", "auth", "login"], ["mcp", "auth", "login", ""], ["plugins", "accounts", "login", "alpha"], ["plugins", "accounts", "login", "alpha", "--server", "one"], ["plugins", "accounts", "login", "alpha", "--server", "one", "--label", " "], ["plugins", "accounts", "login", "alpha", "--server", "one", "--label", "x", "--account", "y"]):
        run("sign in", args)


def catalogs(lab, run):
    git, local = {"type": "git", "url": "https://git.example/a", "ref": "main"}, {"type": "local", "path": "/srv/c"}
    catalog = {"id": UUID, "name": "Main", "source": git, "revision": "abc", "refreshedAt": 1767225600000, "entryCount": 2, "entries": [{"name": "alpha", "description": "First", "version": "1", "unavailable": []}, {"name": "beta", "description": "", "version": None, "unavailable": ["os", "arch"]}]}
    installed = {"pluginName": "alpha", "catalogId": UUID, "catalogName": "Main", "entryName": "alpha", "revision": "abc", "digest": DIGEST, "installedAt": 1, "enabled": True}
    inspection = {"catalogId": UUID, "entryName": "alpha", "digest": DIGEST, "revision": "abc", "name": "alpha", "version": None, "hostSupported": True, "defaultEnabled": False, "skills": ["s"], "mcpServers": [{"name": "m", "transport": "stdio", "environmentNames": ["K"], "headerNames": []}], "diagnostics": [{"severity": "warning", "code": "odd"}]}

    def reply(c, **more):
        out = {"formatVersion": 1, "scope": "global", "command": c, "catalogs": [catalog, {**{k: v for k, v in catalog.items() if k != "entries"}, "source": local}], "installations": [installed, {**installed, "enabled": None}, {**installed, "enabled": False}]}
        if "entryName" in c:
            out["inspection"] = inspection
        if c["action"] == "plugin-enabled":
            out["pluginState"] = {"pluginName": c["pluginName"], "enabled": c["enabled"]}
        return {**out, **more}
    actions = ["catalogs-list", "catalogs-add", "catalogs-inspect", "catalogs-refresh", "catalogs-remove", "package-inspect", "package-install", "package-update", "package-remove", "plugin-enabled"]
    replies = {name: reply for name in actions}
    for args in (["catalogs", "list"], ["catalogs", "add", "--path", "x/../c", "--yes"], ["catalogs", "add", "--url", "HTTPS://Git.Example:443/a/./b/../c d/%7Ex?", "--yes"][:3] + ["https://Git.Example:443/a/./b/../c%20d/~x", "--yes"], ["catalogs", "add", "--url", "https://g.example", "--ref", "v1", "--yes"], ["catalogs", "add", "--url", "https://g.example/é/{x}", "--yes"], ["catalogs", "inspect", UUID], ["catalogs", "refresh", UUID], ["catalogs", "remove", UUID, "--yes"], ["inspect", UUID, "alpha"],
                 ["install", UUID, "alpha", "--yes", "--review-digest", DIGEST], ["update", UUID, "alpha", "--yes", "--review-digest", DIGEST], ["install", UUID, "alpha", "--yes", "--review-digest", "cd" * 32], ["install", UUID, "alpha", "--yes"], ["install", UUID, "alpha"], ["remove", "alpha", "--yes"], ["enable", "alpha", "--yes"], ["disable", "alpha", "--yes"], ["disable", "alpha"], ["catalogs"], ["catalogs", "drop"], ["catalogs", "add"],
                 ["catalogs", "add", "--path", "a", "--url", "https://b"], ["catalogs", "add", "--path", "a", "--ref", "x"], ["catalogs", "inspect"], ["install", UUID], ["enable"], ["install", UUID, "alpha", "--review-digest", "x"], ["catalogs", "add", "--url", "http://x", "--yes"], ["catalogs", "add", "--url", "https://u:p@x/", "--yes"], ["catalogs", "add", "--url", "https://x/?q", "--yes"], ["catalogs", "add", "--url", "https://x/#f", "--yes"], ["catalogs", "add", "--url", "nothing", "--yes"], ["inspect", UUID, "beta"]):
        for json_flag in ([], ["--json"]):
            run("catalogs", ["plugins", *args, *json_flag], replies)
    for args, says in ((["catalogs", "inspect", "x"], "Use plugins catalogs list"), (["enable", "Bad", "--yes"], "Use plugins enable"), (["inspect", "x", "alpha"], "Use plugins inspect"), (["catalogs", "add", "--url", "https://x", "--ref", "", "--yes"], "Use a branch")):
        run("catalogs", ["plugins", *args], replies, says=says)
    run("catalogs", ["plugins", "catalogs", "list"], {"catalogs-list": lambda c: reply(c, catalogs=[], installations=[])})
    run("catalogs", ["plugins", "catalogs", "list"], {"catalogs-list": lambda c: reply({"action": "catalogs-inspect", "catalogId": UUID})})
    run("catalogs", ["plugins", "enable", "alpha", "--yes"], {"plugin-enabled": lambda c: reply(c, pluginState={"pluginName": "alpha", "enabled": False})})
    for answer in ("alpha", "no"):
        run("catalogs", ["plugins", "install", UUID, "alpha"], replies, keys=[("reviewed package: ", answer)])
        run("catalogs", ["plugins", "remove", "alpha"], replies, keys=[("credentials: ", answer)])
        run("catalogs", ["plugins", "disable", "alpha"], replies, keys=[("launches: ", answer)])
    run("catalogs", ["plugins", "catalogs", "remove", UUID], replies, keys=[("accounts: ", UUID)])
    run("catalogs", ["plugins", "catalogs", "add", "--url", "https://g.example"], replies, keys=[("source: ", "https://g.example/")])


RUN = {"formatVersion": 1, "scope": "controlled-run", "runId": UUID, "threadId": "thread-1"}
DONE = {"type": "run.finished", "state": "completed", "historyCommitted": True, "retirementConfirmed": True}
NATIVE_KIND = "windows" if WINDOWS else "posix"
CHOICES = {"formatVersion": 1, "scope": "controlled-run-options", "projectId": "p", "agentKind": "codex", "models": [{"id": "m1", "label": "Model\t1", "efforts": ["low", "high"]}, {"id": "m2", "label": "Two", "efforts": []}], "approvalPolicies": [{"id": "ask", "label": "Ask"}, {"id": "never", "label": "Never"}], "sandboxModes": [{"id": "ro", "label": "Read only"}]}


def running(events=(), finished=DONE, *, pages=None, pause=0.0, **more):
    """A host with one run, whose events come in pages. `start` waits until the last page was read."""
    def build():
        items = [*events, *([finished] if finished else [])]
        groups = pages if pages is not None else [items]
        ended = threading.Event()

        def read(c):
            at = c["cursor"]
            passed = 0
            for i, group in enumerate(groups):
                if passed == at:
                    last = i == len(groups) - 1
                    if last:
                        ended.set()
                    time.sleep(pause)
                    return {**RUN, "cursor": at, "nextCursor": at + len(group), "events": group, "finished": last}
                passed += len(group)
            return {**RUN, "cursor": at, "nextCursor": at, "events": [], "finished": True}

        def start(c):
            ended.wait(5)
            return {**RUN, "result": finished}
        prepared = lambda c: {**RUN, "threadId": inner(c).get("threadId", "thread-1")} if "directory" not in inner(c) else {"formatVersion": 1, "scope": "controlled-directory-run", "project": project("p", {"kind": NATIVE_KIND, "path": inner(c)["directory"]}), "created": True, "run": RUN}

        def inner(c):
            while "command" in c:
                c = c["command"]
            return c
        options = lambda c: {**CHOICES, "agentKind": c["agentKind"], "projectId": c.get("projectId", "p"), **({"runtimeVariant": c["runtimeVariant"]} if "runtimeVariant" in c else {})}
        folder = lambda c: {"formatVersion": 1, "scope": "controlled-directory-run", "project": project("p", {"kind": NATIVE_KIND, "path": c["directory"] + "/"}), "created": False, "options": options(c)}
        names = ["run-prepare", "run-files-prepare", "run-resume-prepare", "run-resume-files-prepare", "run-directory-prepare", "run-directory-files-prepare", "run-tool-events-prepare", "run-interactive-prepare", "run-repositories-prepare"]
        return {**{name: prepared for name in names}, "run-options": options, "run-directory-options": folder, "run-read": read, "run-start": start, "run-cancel": {**RUN, "retired": True}, "run-request-read": {**RUN, "request": None}, **more}
    return build


def delta(text, item="a", replace=False):
    return {"type": "text.delta", "itemId": item, "text": text, "replace": replace}


TASK = ["run", "--project", "p", "--provider", "codex", "--model", "m1"]
LAST = {"version": 1, "provider": "codex", "model": "m2", "effort": "high", "approvalPolicy": "ask", "sandboxMode": "ro", "updatedAt": "x"}


def runs(lab, run):
    talk = [delta("Hel"), delta("lo é"), delta("two", "b"), delta("Hello!", replace=True), {"type": "request.required", "requestType": "tool_call_approval", "summary": "s"}, {"type": "tool.started", "itemId": "t", "itemType": "command_execution", "toolName": "bash", "inputSummary": "ls"}]
    json_flag = ["--format", "json"]
    for args in ([*TASK, "hi"], [*TASK, "hi", *json_flag], ["run", "--directory", "sub", "--provider", "codex", "--model", "m1", "hi"], ["run", "--session", "thread-7", "go"], ["run", "--session", "thread-7", "go", "--file", "a.txt", *json_flag], [*TASK, "--effort", "high", "--approval-policy", "ask", "--sandbox", "ro", "--wsl", "U", "hi"], [*TASK, "--file", "a.txt", "--file", "b.txt", "hi"],
                 ["run", "--directory", ".", "--provider", "codex", "--model", "m1", "--file", "a.txt", "hi", *json_flag]):
        replies = running(talk) if "--session" not in args else (lambda: {**running(talk)(), "run-read": lambda c: {**RUN, "threadId": "thread-7", "cursor": 0, "nextCursor": 2, "events": [delta("x"), DONE], "finished": True}, "run-start": {**RUN, "threadId": "thread-7", "result": DONE}, "run-cancel": {**RUN, "threadId": "thread-7", "retired": True}})
        run("run", args, replies)
    run("run", [*TASK, "hi"], running(pages=[[delta("a")], [delta("b"), delta("c", "z")], [DONE]]))
    run("run", [*TASK, "hi"], running([]))
    for data in ("a prompt é\n".encode(), b"", b"  ", b"/help", b"\xff", b"x" * 16385, b"y" * 70000):
        ok = data[:1] == b"a"
        run("run", [*TASK, "--prompt-stdin"], running([delta("x")]), data=data, **({} if ok or len(data) > 65536 else {"differs": "not valid UTF-8" if data == b"\xff" else "Run requires a plain prompt"}))
    for finished in ({**DONE, "state": "failed", "error": "The model\nfailed."}, {**DONE, "state": "blocked"}, {**DONE, "historyCommitted": False}, {**DONE, "retirementConfirmed": False}):
        for more in ([], json_flag):
            run("run ended", [*TASK, "hi", *more], running([delta("part")], finished))
    run("run odd", [*TASK, "hi"], running([], DONE, pages=[[DONE, delta("late")]]))
    run("run odd", [*TASK, "hi"], running([], **{"run-read": lambda c: {**RUN, "cursor": 1, "nextCursor": 1, "events": [], "finished": False}}))
    run("run odd", [*TASK, "hi"], running([], **{"run-read": lambda c: {**RUN, "runId": OTHER, "cursor": 0, "nextCursor": 0, "events": [], "finished": False}}))
    run("run odd", [*TASK, "hi"], running([], **{"run-start": {**RUN, "result": {**DONE, "state": "failed"}}}))
    run("run odd", [*TASK, "hi"], running([], **{"run-cancel": {**RUN, "runId": OTHER, "retired": True}}))
    run("run odd", [*TASK, "hi"], running([], **{"run-cancel": Fail("gone")}))
    run("run odd", [*TASK, "hi"], running([], **{"run-prepare": Fail("Unknown model m1.")}))
    run("run odd", [*TASK, "hi"], running([], **{"run-start": Fail("It cannot start."), "run-read": lambda c: {**RUN, "cursor": 0, "nextCursor": 0, "events": [], "finished": False}}))
    run("run odd", ["run", "--session", "thread-7", "go"], running([], **{"run-resume-prepare": RUN}))
    run("run odd", ["run", "--directory", "sub", "--provider", "codex", "--model", "m1", "hi"], running([], **{"run-directory-prepare": lambda c: {"formatVersion": 1, "scope": "controlled-directory-run", "project": project("p", {"kind": "posix", "path": "/elsewhere"}), "created": True, "run": RUN}}))
    run("run big", [*TASK, "hi"], running(pages=[[delta("x" * 4000, str(i))] for i in range(3)] + [[delta("y" * 4096) for _ in range(128)] for _ in range(3)] + [[DONE]]))
    for args in (["run", "--options", "--project", "p", "--provider", "codex"], ["run", "--options", "--directory", "sub", "--provider", "codex"], ["run", "--options", "--project", "p", "--provider", "codex", "--wsl", "U"]):
        for more in ([], json_flag):
            run("choices", [*args, *more], running())
    run("choices", ["run", "--options", "--project", "p", "--provider", "codex"], running([], **{"run-options": {**CHOICES, "agentKind": "pi"}}))
    run("choices", ["run", "--options", "--project", "p", "--provider", "codex"], running([], **{"run-options": {**CHOICES, "projectId": "q"}}))
    run("choices", ["run", "--options", "--project", "p", "--provider", "codex"], running([], **{"run-options": {**CHOICES, "models": [], "approvalPolicies": [], "sandboxModes": []}}))


def defaults(lab, run):
    at = "../profile/tui/last-model.json"
    free = {"approvalPolicies": [], "sandboxModes": []}
    open_choices = lambda c: {**CHOICES, **free, "agentKind": c["agentKind"], "projectId": c.get("projectId", "p"), **({"runtimeVariant": c["runtimeVariant"]} if "runtimeVariant" in c else {})}
    for args in (["-p", "hi"], ["--print", "hi", "--format", "json"], ["run", "hi"], ["run", "--project", "p", "hi"], ["run", "--provider", "codex", "hi"], ["-p", "hi", "--model", "m1", "--approval-policy", "never", "--sandbox", "ro"], ["-p", "hi", "--model", "m1"], ["-p", "hi", "--approval-policy", "bad", "--sandbox", "worse"], ["-p", "hi", "--provider", "pi"], ["-p", "hi", "--effort", "low", "--file", "a.txt"], ["run", "--project", "p", "--wsl", "U", "hi"], ["-p", "hi", "--directory", "sub"]):
        for last in (LAST, None):
            run("defaults", args, running([delta("done")]), files={at: last} if last else None)
    for last in ({**LAST, "version": 2, "runtimeVariant": "sdk"}, {**LAST, "version": 3}, {**LAST, "effort": ""}, "{", {**LAST, "provider": "cursor", "model": "m1"}, {**LAST, "provider": "cursor:work", "model": "gone"}, {**LAST, "model": "m1", "approvalPolicy": "old"}, [], {**LAST, "runtimeVariant": "ignored"}):
        run("defaults", ["run", "--project", "p", "hi"], running([delta("done")]), files={at: last})
    run("defaults", ["run", "--project", "p", "--provider", "codex", "hi"], running([delta("done")], **{"run-options": open_choices}))
    run("defaults", ["run", "--project", "p", "--provider", "codex", "hi"], running([delta("done")], **{"run-options": {**CHOICES, **free, "models": []}}))
    run("defaults", ["run", "--project", "p", "hi"], running([], **{"run-options": CHOICES}), files={at: {**LAST, "version": 2, "runtimeVariant": "sdk"}})


def run_lines(lab, run):
    for args in ([], ["a", "b"], ["--options", "x"], ["--interactive", "hi"], ["--interactive", "--prompt-stdin"], ["--interactive", "--options"], ["--repo", " ", "hi"], ["--repo", "@x", "hi"], ["--repo", "a", "--options"], ["--file", "", "hi"], ["--file", "a", "--options"], ["--format", "xml", "hi"], ["--session", "s", "--model", "m", "hi"], ["--session", "s", "--options"], ["--session", "s", "--repo", "r", "hi"], ["--options", "--model", "m", "--project", "p", "--provider", "c"],
                 ["--project", "p", "--directory", ".", "--provider", "c", "--model", "m", "hi"], ["--directory", "", "--provider", "c", "--model", "m", "hi"], ["--directory", ".", "--wsl", "U", "--provider", "c", "--model", "m", "hi"], ["--project", "p", "--directory", ".", "hi", "--provider", "c"], ["--wsl", "U", "hi", "--provider", "c"], ["--bogus", "hi"], ["--model"], ["--json", "hi"]):
        run("line", ["run", *args], running())
        run("line", ["-p", *args], running())
    for args in (["--provider", "c", "--model", "m", "hi"], ["--project", "", "--provider", "c", "--model", "m", "hi"], ["--project", "p", "--provider", "", "--model", "m", "hi"], ["--project", "p", "--provider", "c", "--model", "", "hi"], ["--project", "p", "--provider", "c", "--model", "m" * 257, "hi"], ["--session", "", "hi"], ["--options", "--project", "p"], [*TASK[1:], *["--file", "f"] * 17, "hi"]):
        run("line", ["run", *args], running(), says="Invalid run arguments.")
    for prompt in (" ", "/help", "  /x", "z" * 16385):
        run("line", [*TASK, prompt], running(), says="Run requires a plain prompt")


def repositories(lab, run):
    def entry(id, name, **more):
        return {"id": id, "name": name, "location": {"kind": "posix", "path": "/r"}, "source": "found", "submodule": False, "state": "ready", "hidden": False, **more}
    known = [entry("", "root", source="root"), entry("web", "web"), entry("libs/a", "a@b"), entry("added:1", "extra", source="added"), entry("x", "same"), entry("y", "same"), entry("gone", "gone", state="missing"), entry("sub", "sub", state="not_downloaded"), entry("no", "no", hidden=True)]
    reply = lambda layout="folder": {"formatVersion": 1, "scope": "controlled-run-repositories", "repositories": {"projectId": "p", "layout": layout, "repositories": known}}
    for names in (["web"], ["web@main", "."], ["a@b@feat/x@1"], ["added:1@dev"], ["./web"], ["./libs/a@z"], ["same"], ["./x"], ["web@"], ["none@x"], ["gone"], ["sub"], ["no"], ["web", "./web"], ["root"], ["bad\u0007name"]):
        for more in ([], ["--format", "json"]):
            run("repo", [*TASK, "hi", *more, *[part for name in names for part in ("--repo", name)]], running([], **{"run-repositories": reply()}))
    run("repo", [*TASK, "hi", "--repo", "web"], running([], **{"run-repositories": reply("single")}))
    run("repo", ["-p", "hi", "--provider", "codex", "--model", "m1", "--approval-policy", "ask", "--sandbox", "ro", "--repo", "web"], running([], **{"run-repositories": reply()}))


TOKEN = "33333333-3333-4333-8333-333333333333"


def asking(lab, run):
    def host(*requests):
        """Each request is open until it is answered; the run ends after the last."""
        def build():
            state = {"at": 0}
            ended = threading.Event()

            def read(c):
                over = state["at"] >= len(requests)
                if over:
                    ended.set()
                events = [DONE] if over and c["cursor"] == 0 else []
                return {**RUN, "cursor": c["cursor"], "nextCursor": c["cursor"] + len(events), "events": events, "finished": over}

            def request(c):
                return {**RUN, "request": requests[state["at"]] if state["at"] < len(requests) else None}

            def respond(c):
                state["at"] += 1
                return {**RUN, "requestToken": c["requestToken"], "responded": True}

            def start(c):
                ended.wait(10)
                return {**RUN, "result": DONE}
            return {**running([])(), "run-read": read, "run-request-read": request, "run-request-respond": respond, "run-start": start}
        return build
    approval = {"requestToken": TOKEN, "requestType": "command_execution_approval", "payload": {"summary": "Run \u0007ls?", "details": {"command": "ls", "n": [1]}}}
    pick = {"requestToken": OTHER, "requestType": "tool_user_input", "payload": {"summary": "Pick", "options": [{"optionId": "a", "label": "A", "description": "first"}, {"optionId": "b", "label": "B"}, {"optionId": "c", "label": "C"}], "multiSelect": True}}
    free = {"requestToken": TOKEN, "requestType": "tool_user_input", "payload": {"summary": "Say"}}
    line = [*TASK, "--interactive", "hi"]
    ask, many, raw = "Choose a number, or j", "Choose numbers", "Response JSON"
    for answer in ("1", "2", " 2 "):
        run("ask", line, host(approval), keys=[(ask, answer)])
    run("ask", line, host(approval, pick), keys=[(ask, "1"), (many, "3, 1")])
    run("ask", [*line, "--format", "json"], host(approval), keys=[(ask, "1")])
    run("ask", line, host(approval), keys=[(ask, ""), ("Choose an advertised", "3"), ("Choose an advertised", "1,2"), ("Choose an advertised", "01"), ("Choose an advertised", "1")])
    run("ask", line, host(pick), keys=[(many, "1,1"), ("Choose an advertised", "2")])
    run("ask", line, host(approval), keys=[(ask, "J"), (raw, "{"), ("Invalid JSON.", "j"), (raw, '{"optionId":"allow","s3cret":1}')])
    run("ask", line, host(free), keys=[("Enter j to provide", "j"), (raw, '"text"')])
    run("ask", line, host(approval), keys=[(ask, b"\x03")])
    run("ask", line, host(approval), keys=[(ask, "j"), (raw, b"\x03")])
    run("stop", [*TASK, "hi"], running(pages=[[delta("a")], [delta("b")], [DONE]], pause=1.0), keys=[("@run-read", b"\x03")])


def completing(lab, run):
    for args in ([], ["bash"], ["zsh"], ["fish"], ["powershell"], ["tcsh"], ["--json"], ["--help"], ["-h"], ["bash", "zsh"], ["--query"], ["--query", "2", "--current=", "--"], ["--query", "1"], ["--query", "1", "--current="], ["--query", "1", "x", "--"]):
        run("completion", ["completion", *args])
        run("completion", ["--base-dir", "@/p", "completion", *args])
    words = ["serve", "run", "providers", "custom", "add", "list", "sessions", "configure", "setup", "pairings", "create", "mcp", "auth", "login", "plugins", "accounts", "catalogs", "completion", "bash", "version", "service", "install", "up", "--json", "--base-dir", "--base-dir=x", "--name", "--name=x", "=", "x", "--open", "--config", "--config=a", "--format", "--preset", "--preset=viewer", "--scope", "--scope=session:read", "--prompt-env", "--yes", "-h", "--help", "-v", "--host", "--bogus", "é", "", "a\tb", "--bind-mode=lan", "--unset"]
    ends = ["", "-", "--", "--f", "s", "l", "--scope=s", "--scope=", "--config-file=", "--config-file=a", "--preset=", "--format=", "--json=", "--bind-mode=l", "--base-dir=", "terminal:", "v", "x", "--unset=log"]
    chance = random.Random(11)
    for _ in range(260):
        run("query", ["completion", "--query", "1", f"--current={chance.choice(ends)}", "--", *chance.choices(words, k=chance.randint(0, 5))])


def configuring(lab, run):
    bare = {name: None for name in ("PORACODE_REMOTE_ACCESS_HOST", "PORACODE_REMOTE_ACCESS_PORT")}
    beside, saved = "../profile.server.json", {"host": " 10.0.0.1 ", "port": 5, "relayUrl": "wss://user:word@relay.example/host#x"}
    for args in (["--host", " h "], ["--port", "0"], ["--port", "70000"], ["--host", "h", "--port", "5", "--bind-mode", "tailnet", "--log-level", "debug", "--log-max-bytes", "65536", "--log-max-files", "3", "--shutdown-drain-deadline-ms", "500"], ["--tls-cert", "c.pem", "--tls-key", "../k.pem"], ["--tls-cert", "c.pem"], ["--trusted-proxies", " 10.0.0.1 , ::1"], ["--relay-url", "wss://r.example"], ["--unset", "port"], ["--unset", "port", "--unset", "host"], ["--unset", "port", "--port", "1"], [], ["--show"],
                 ["--show", "--effective"], ["--show", "--port", "1"], ["--effective", "--unset", "port"], ["--config", "own.json", "--port", "9"], ["--config", "own.json", "--show"], ["--port"], ["--bogus"], ["extra"], ["-x"]):
        for before in (None, saved):
            wrong = {"70000"} & set(args)
            for json_flag in ([], ["--json"]):
                run("configure", ["configure", *args, *json_flag], env=bare, files={beside: before} if before else None, **({"differs": "Invalid server configuration: port must be"} if wrong else {}))
    run("configure", ["configure", "--unset", "colour"], env=bare, says="Unknown setting colour")
    run("configure", ["configure", "--port", "many"], env=bare, differs="Invalid server configuration: port must be")
    run("configure", ["configure", "--bind-mode", "wide"], env=bare, differs="Invalid server configuration: bindMode must be")
    for damaged in ("{", '{"colour":1}', '{"port":"x"}', "[]"):
        run("configure", ["configure", "--port", "1"], env=bare, files={beside: damaged}, differs="Server config file")
    for host, port in (("", ""), ("::1", "8"), ("h", "x")):
        run("configure", ["configure"], env=bare, keys=[("Bind address [127.0.0.1]: ", host), ("Port [49152]: ", port)])
    run("configure", ["configure"], env=bare, files={beside: saved}, keys=[("Bind address [10.0.0.1]: ", ""), ("Port [5]: ", "")])
    run("configure", ["configure"], env=bare, keys=[("Bind address", b"\x03")])


def opening(lab, run):
    """The terminal UI is a script here. It notes what it was told and ends with the next code of a list."""
    if WINDOWS:
        return
    program = """#!/bin/sh
printf '%s\\n' "$PORACODE_TUI_BOOTSTRAP" | sed "s#$PORACODE_TUI_HOME#HOME#g; s#$PWD#PWD#g" >> "$NOTES"
[ -f "$NOTES.switch" ] && mv "$NOTES.switch" "$PORACODE_TUI_HOME/server-switch.json"
code=$(sed -n 1p "$NOTES.codes"); sed 1d "$NOTES.codes" > "$NOTES.rest"; mv "$NOTES.rest" "$NOTES.codes"
exit ${code:-0}
"""
    grants = {**REPLIES, "pairings-create": {"id": "p", "pairingUrl": "https://box.example/#token=far", "localPairingUrl": "http://127.0.0.1:9/#token=near", "expiresAt": "x", "scopes": []}}
    session = {"version": 1, "endpoint": "http://127.0.0.1:9", "sessionId": "old-1", "accessToken": "a", "refreshToken": "r", "refreshExpiresAtMs": 4102444800000}
    server = {"id": "s-0123456789ab", "name": "Box", "endpoint": "https://box.example", "addedAt": "x"}
    home = "../profile/tui/"

    def ui(name, args, codes="", more=None, switch=None, replies=grants, **rest):
        files = {"ui": program, "notes.codes": codes, **(more or {}), **({"notes.switch": switch} if switch else {})}
        run(f"ui {name}", args, replies, files=files, env={"PORACODE_TUI_BIN": "@/work/ui", "NOTES": "@/work/notes"}, keys=[], shown=True, **rest)
    for args in ([], ["--continue"], ["-c"], ["--session", "t", "--prompt", "hé", "--auto"], ["--repo", "web@main", "--repo", "x"], ["sub"]):
        ui("local", ["tui", *args], more={"sub/x": ""})
    ui("bare", [])
    ui("code", ["tui"], "5\n")
    ui("session", ["tui"], more={home + "session.json": session})
    ui("session refused", ["tui", "-c"], "77\n0\n", more={home + "session.json": session})
    ui("session refused twice", ["tui"], "77\n77\n", more={home + "session.json": session})
    for change in ({"refreshExpiresAtMs": 5}, {"version": 2}, {"more": 1}):
        ui("session unusable", ["tui"], more={home + "session.json": {**session, **change}})
    ui("no local link", ["tui"], replies={**REPLIES, "pairings-create": {"pairingUrl": "https://box.example/#token=far"}})
    ui("refused pairing", ["tui"], replies={**REPLIES, "pairings-create": Fail("busy")})
    for link in ("https://box.example/#token=t", "https://box.example:3100/pair#token=t&fp=x", "https://app.example/?host=http%3A%2F%2F10.0.0.1%3A5%2Fa%2Findex.html#token=t", "https://[::1]:8/x/y/#token=a%20b", "https://box.example/", "https://box.example/#token=", "nonsense"):
        ui("pair", ["tui", "--pair", link])
    ui("pair", ["tui", "--pair", "https://box.example/#token=t", "--name", " My box "], "77\n")
    ui("pair", ["tui", "--pair", "https://box.example/#token=t"], more={home + "servers.json": {"version": 2}})
    saved = {home + "servers.json": {"version": 1, "servers": [server]}}
    kept = {**saved, home + f"servers/{server['id']}/session.json": session}
    for query in ("box", server["id"], "other"):
        ui("server", ["tui", "--server", query, "--prompt", "p"], more=kept)
    ui("server without session", ["tui", "--server", "box"], more=saved)
    ui("server refused", ["tui", "--server", "box"], "77\n", more=kept)
    for target in ({"kind": "server", "id": server["id"]}, {"kind": "local"}, {"kind": "pair", "pairingUrl": "https://new.example/#token=n", "name": "New"}, {"kind": "server", "id": "s-000000000000"}, {"kind": "server", "id": "x"}):
        ui("switch", ["tui", "-c"], "78\n0\n", more=kept, switch={"version": 1, "target": target})
    ui("switch", ["tui"], "78\n")
    for args in (["--prefetch"], ["--prefetch", "x"], ["a", "b"], ["--session="], ["--pair", "x", "--server", "y"], ["--name", "n"], ["--repo", " "], ["--repo", "a", "-c"], ["--bogus"], ["-x"], [""]):
        ui("line", ["tui", *args])
    run("ui no terminal", ["tui"], grants)


def settling(lab, run):
    """Setup up to the start of its server, which needs a real host."""
    bare = {name: None for name in ("PORACODE_REMOTE_ACCESS_HOST", "PORACODE_REMOTE_ACCESS_PORT")}
    fresh = ["--new-profile", "p", "--driver", "claude"]
    for args in ([], ["--start"], ["--start", "--no-start"], ["--open", "--no-open"], ["--open", "--no-start"], ["--config="], ["--provider", " "], ["--method", "m"], ["--runtime", "r"], ["--profile", "a", "--new-profile", "b"], ["--driver", "d"], ["--profile-config-file", "f"],
                 ["--new-profile", "p"], [*fresh], ["--new-profile", "p", "--prompt-env", "A"], ["--profile", "p", "--provider", "q"], ["--profile-env", "--wsl", "Ubuntu"], ["--provider", "p", "--no-start"], ["--provider", "p", "--skip-auth"], ["--profile", "p", "--skip-auth"], ["--bogus"], ["extra"], ["-x"], ["--config"], ["--start=yes"],
                 ["--provider", "p", "--method", "m", "--runtime", "r"], ["--wsl", "Ubuntu"], ["--profile", "p", "--prompt-env", "A_KEY"], ["--prompt-env", "A_KEY"], ["--profile", "p", "--prompt-env", "1"]):
        run("setup line", ["setup", *args], env=bare)
    address = [("Bind address [127.0.0.1]: ", ""), ("Port [49152]: ", "5000")]
    begin = ("Start this profile in the foreground after configuring? [y/N]: ", "")
    run("setup", ["setup", "--no-start"], env=bare, keys=address)
    run("setup", ["setup", "--no-start", "--config", "own.json"], env=bare, keys=address)
    for answer in ("", "n", "NO", " no "):
        run("setup", ["setup"], env=bare, keys=[(begin[0], answer), *address])
    run("setup", ["setup"], env=bare, keys=[(begin[0], "maybe")])
    run("setup", ["setup"], env=bare, keys=[(begin[0], "y"), ("Authenticate a provider after startup? [Y/n]: ", "what")])
    run("setup", ["setup"], env=bare, keys=[(begin[0], b"\x03")])


def certifying(lab, run):
    # Keys and signatures are random, and some have a leading zero.
    for number in range(int(os.environ.get("CERTIFICATES", "24"))):
        lab.jobs.append(lab.pool.submit(lab.certify, number))
    for args in (["--cert"], ["--bogus"], ["x"], ["--json=1"], ["--key"]):
        run("certificate", ["init-tls", *args])


def starting(lab, run):
    """What `configure --effective` reports is what `serve` then gives to its host. Node has no part in this."""
    if WINDOWS:
        return
    flags = {"tlsCert": "--tls-cert", "tlsKey": "--tls-key", "relayUrl": "--relay-url", "logLevel": "--log-level", "logMaxBytes": "--log-max-bytes", "logMaxFiles": "--log-max-files", "shutdownDrainDeadlineMs": "--shutdown-drain-ms", "trustedProxies": "--trusted-proxies", "host": "--host", "port": "--port"}
    config = {"host": "127.0.0.2", "port": 7, "logLevel": "warn", "logMaxBytes": 70000, "logMaxFiles": 2, "shutdownDrainDeadlineMs": 900, "trustedProxies": ["::1", "10.0.0.0/8"], "relayUrl": "wss://r.example/x"}
    saved = {"host": "127.0.0.3", "port": 8, "relayUrl": "wss://s.example/"}
    tls = {"tlsCert": "/c.pem", "tlsKey": "/k.pem"}
    cases = [({}, {}, {}), (config, {}, {}), ({}, saved, {}), (config, saved, {}), ({"port": 9}, saved, {}), ({"bindMode": "loopback"}, saved, {}), ({"bindMode": "lan", **tls}, saved, {}), ({}, {"bindMode": "lan", **tls}, {}), ({}, {"bindMode": "lan"}, {}), ({"bindMode": "lan"}, {}, {}), ({"host": "192.168.1.5"}, {}, {}), ({"host": "192.168.1.5"}, {}, {"PORACODE_ALLOW_PLAINTEXT_LAN": "1"}),
             (config, saved, {"PORACODE_REMOTE_ACCESS_HOST": "localhost", "PORACODE_REMOTE_ACCESS_PORT": "77", "PORACODE_REMOTE_BIND_MODE": "loopback"}), ({}, tls, {}), ({"tlsCert": "/c.pem"}, {}, {}), (config, {}, {"PORACODE_SHUTDOWN_DRAIN_DEADLINE_MS": "5"})]
    for given in cases:
        lab.jobs.append(lab.pool.submit(lab.start, given, flags))


SUITES = [opening, settling, certifying, configuring, starting, completing, runs, defaults, run_lines, repositories, asking, stopping, projects, exports, agents, accounts, catalogs, codes, reading, wrong_replies, changing, confirming, logging_in, refusals, lines, helping]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("blood", type=Path)
    parser.add_argument("suites", nargs="*")
    parser.add_argument("--node", type=Path, help="the bundled server CLI, lib/server.cjs")
    parser.add_argument("--record", action="store_true", help="keep the answers of Node")
    parser.add_argument("--jobs", type=int, default=6)
    args = parser.parse_args()
    count = compare(args.blood.resolve(), args.node and args.node.resolve(), args.suites, args.jobs, args.record)
    print(f"{count} comparisons agree")


def compare(blood, node_cli=None, suites=(), jobs=6, record=False):
    recorded = {} if node_cli else json.loads(RECORD.read_text())
    with tempfile.TemporaryDirectory(prefix="ah-", dir=None if WINDOWS else "/tmp") as folder, ThreadPoolExecutor(jobs) as pool:
        lab = Lab(Path(folder).resolve(), node_cli, blood, recorded)
        waiting = lab.jobs
        lab.pool = pool
        for suite in SUITES:
            if suites and suite.__name__ not in suites:
                continue
            numbers = itertools.count()

            def run(name, line, replies=None, **more):
                # Windows has no pseudoterminal here, and other paths than the record.
                places = [*line, *(more.get("env") or {}).values()]
                if WINDOWS and (more.get("keys") is not None or any("/" in str(p) and "://" not in str(p) for p in places) or line[:2] == ["projects", "add"] or "--output" in line):
                    next(numbers)
                    return
                waiting.append(pool.submit(lab.case, f"{suite.__name__}/{name}", line, replies, number=next(numbers), **more))
            suite(lab, run)
        for job in waiting:
            job.result()
        if lab.bare:
            shutil.rmtree(lab.bare)
    if lab.failures:
        raise AssertionError("\n".join([*lab.failures[:int(os.environ.get("SHOW", "25"))], f"{len(waiting) - len(lab.failures)} comparisons agree, {len(lab.failures)} differ"]))
    if record:
        RECORD.write_text(json.dumps(dict(sorted(lab.answers.items())), ensure_ascii=False, indent=0, separators=(",", ":")) + "\n")
    return len(waiting)


if __name__ == "__main__":
    main()
