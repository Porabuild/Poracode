"""Compare every command of the CLI: its text, its exit codes and the files and programs that it touches."""
from __future__ import annotations

import json
import os
import random
import signal
import subprocess as sp
import time

from cli_lab import EXT, OWN, SHARED, laboratory, script, steady, tree, write
from lab import NATIVE, ROOT, WINDOWS, Pair, compact, digest, identical, require

HOSTD = "PORACODE_HOSTD_BIN"


def difference(left, right, path=""):
    """The first place where two observations differ."""
    if type(left) is type(right) and isinstance(left, (list, tuple)) and len(left) == len(right):
        for i, (a, b) in enumerate(zip(left, right)):
            if a != b:
                shown = left[0] if isinstance(left[0], tuple) and all(isinstance(x, str) for x in left[0]) else i
                return difference(a, b, f"{path}[{i}: {shown}]" if shown != i else f"{path}[{i}]")
    if isinstance(left, dict) and isinstance(right, dict) and left.keys() == right.keys():
        key = next(k for k in left if left[k] != right[k])
        return difference(left[key], right[key], f"{path}[{key!r}]")
    if isinstance(left, str) and isinstance(right, str):
        at = next((i for i, (a, b) in enumerate(zip(left, right)) if a != b), min(len(left), len(right)))
        left, right = left[max(0, at - 80):at + 300], right[max(0, at - 80):at + 300]
    return f"{path}\nRust  {left!r:.1500}\nBlood {right!r:.1500}"


class Suite:
    def __init__(self, pair, lab):
        self.pair, self.lab = pair, lab

    def case(self, name, exercise):
        left, right = (self.lab.run(binary, exercise) for binary in (self.pair.rust, self.pair.blood))
        if left != right:
            raise AssertionError(f"{name} differs at {difference(left, right)}")
        # Every single run of a program is one comparison.
        self.pair.record(name, max(1, len(left[0])))
        return left


COMMANDS = ["version", "logs", "status", "service", "backup", "doctor", "serve", "relay", "pair", "stop", "up", "update", "uninstall", "upgrade"]
WORDS = ["--json", "--json=1", "--root", "--root=", "--root=x", "--lines", "--lines=0", "--lines=+3", "--lines=007", "--lines=-1", "--lines=many", "0", "3", "--log-file", "--follow=1",
         "status", "uninstall", "install", "--prefix", "--prefix=p", "--out", "--out=o", "--allow-live", "--resources=r", "--host", "--host=h", "--port", "--port=0", "--port=65535", "--port=65536",
         "--port=+80", "--port=1e3", "--port=", "--open", "--no-open", "--config", "--config=c", "--trusted-proxies=t", "--profile-namespace=n", "--host-mode=cli", "--build-version=2",
         "--framed-ipc", "--framed-ipc=1", "--", "--scope", "--scope=viewer", "--scope=admin", "--if-pid=0", "--if-pid=12", "--if-pid=4294967296", "--if-pid", "--local-only", "--tailnet",
         "--lan", "--bind-mode", "--bind-mode=local", "--bind-mode=lan", "--bind-mode=public", "--no-service", "--no-pair", "--relay-host=wss://r", "--relay-url", "--relay-url=http://r",
         "--channel", "--channel=beta", "--channel=stable", "1.2.3", "2.0.0", "-x", "--yes", "--bin-dir", "--bin-dir=b", "--from", "--from=f", "--resume", "--abandon-journal", "--confirm",
         "--bogus", "", "é", "--root=é", "=", "--=x"]


def refused(line):
    """Lines that end in the parser. What the others do has its own cases."""
    return not (line[:1] in (["--hello"], ["--version"], ["--help"], ["-h"], ["help"]))


def arguments(suite):
    fixed = [[], ["--hello"], ["--hello", "extra"], ["--version"], ["--version", "--json"], ["--help"], ["-h"], ["help"], ["help", "x"], ["version"], ["version", "--json"], ["--Hello"], ["-p"], ["run"],
             ["service"], ["service", "start"], ["service", "stop"], ["service", "restart"], ["service", "install"], ["service", "status", "--root", "/a", "--prefix", "/b"],
             ["service", "uninstall", "--prefix", "/b"], ["upgrade"], ["upgrade", "--confirm"], ["upgrade", "--abandon-journal"], ["upgrade", "--resume", "--abandon-journal", "--confirm"],
             ["upgrade", "--from", "x", "--confirm"], ["up", "--lan", "--tailnet"], ["up", "--lan", "--bind-mode", "lan", "--bogus"], ["stop", "--if-pid", "x"], ["update", "1", "2"],
             ["update", "1.0.0", "--channel", "stable"]]

    def lines(stage):
        for line in fixed:
            stage.call(*line)
        for version in ("2.0.0-nightly.42", "  spaced  ", " ", ""):
            stage.call("--version", PORACODE_APP_VERSION=version)
            stage.call("version", "--json", PORACODE_APP_VERSION=version)

    suite.case("arguments", lines)

    def storm(seed):
        def parser(stage):
            picks = random.Random(seed)
            for _ in range(60):
                # An unknown last word ends every line in the parser, after everything before it was read.
                line = [picks.choice(COMMANDS), *(picks.choice(WORDS) for _ in range(picks.randrange(5))), "--bogus"]
                if "--" in line:
                    line.remove("--")
                stage.call(*line)
            return tree(stage.base / "home")
        return parser

    for seed in range(8):
        suite.case("argument-storm", storm(seed))

    urls = ["wss://relay.example/host", "https://relay.example", "http://relay.example", "WSS://Relay.Example", "wss:relay", "wss:/relay", "wss:///relay", "wss:\\\\relay", "wss://", "wss://?x", "relay",
            "ftp://x", "wss://u:p@relay", "wss://@relay", "wss://u@", "wss://relay:99999", "wss://relay:80a", "wss://relay:", "wss://[::1]", "wss://[::1", "wss://[1::2::3]", "wss://1.2.3.256", "wss://1.2.3",
            "wss://0x7f.1", "wss://a b", "wss://a%20b", "wss://a%2eb", "wss://a%zz", "wss://<x>", " wss://relay ", "w\tss://relay", "wss://relay#f", "wss://relay?q", "wss://bücher.example", "wss://xn--bcher-kva.example",
            "wss://999999999999", "wss://4294967295", "wss://4294967296", "wss://09", "wss://a.09", "wss://.", "wss://a..b", "1wss://x", "wss//x", "wss://a|b", "wss://a^b", "mailto:x", "wss://a_b", "wss://a!b"]

    def relay_urls(stage):
        for url in urls:
            stage.call("up", "--no-service", "--relay-url", url)
        return tree(stage.root)

    suite.case("relay-url", relay_urls)


DOCUMENTS = ["", " ", "{", "{}", "[]", "null", "7", '"x"', "{invalid", '{"a":1,}', '{"a" 1}', '{"a":tru}', '{"a":"\x01"}', '{"a":"\\ud800"}', '{"a":"\\x"}', '{"a":01}', '{"a":1e999}', '{"a":-}', "[1 2]", "[1,]",
             "{} {}", '{"formatVersion":"1"}', '{"formatVersion":1.0,"pid":1}', '{"formatVersion":-1}', '{"formatVersion":2,"pid":1}', '{"formatVersion":18446744073709551615}',
             '{"formatVersion":1}', '{"formatVersion":1,"pid":0}', '{"formatVersion":1,"pid":"5"}', '{"formatVersion":1,"pid":-5}', '{"formatVersion":1,"pid":4294967296}', '{"formatVersion":1,"pid":4294967295}',
             '{"formatVersion":1,"pid":1000000000,"fencingEpoch":2,"url":""}', '{"formatVersion":1,"pid":1000000000,"fencingEpoch":-2,"url":7}', '{"formatVersion":2,"formatVersion":1,"pid":1000000000}',
             '{"formatVersion":1,"pid":1000000000,"url":"http://x/\\u00e9\\n\\"<\\u007f"}', "[" * 200, '{"a":' * 130 + "1" + "}" * 130, "\ufeff{}", '\n\n  {"a":\n1 x}']


def status(suite):
    def records(stage):
        for body in DOCUMENTS:
            write(stage.root / ".host-owner.json", body)
            stage.call("status", "--json")
            stage.call("status")
        write(stage.root / ".host-owner.json", b'{"formatVersion":1,"x":"\xff"}')
        stage.call("status")
        for epoch in ("4\n", " 7 ", "+5", "-1", "x", "", "18446744073709551615", "18446744073709551616", "1" * 65):
            write(stage.root / ".host-fencing-epoch", epoch)
            stage.call("status", "--json")
        (stage.root / ".host-owner.json").unlink()
        for epoch in ("4\n", "x", "9" * 65):
            write(stage.root / ".host-fencing-epoch", epoch)
            stage.call("status", "--json")
            stage.call("status")

    suite.case("owner-records", records)

    def owners(stage):
        live = {"formatVersion": 1, "pid": os.getpid(), "fencingEpoch": 7, "ownerGeneration": "g", "url": "http://127.0.0.1:1/"}
        write(stage.root / ".host-owner.json", live)
        stage.call("status", "--json")
        stage.call("status")
        write(stage.root / ".host-owner.json", "x" * 65537)
        stage.call("status")
        (stage.root / ".host-owner.json").unlink()
        (stage.root / ".host-owner.json").mkdir()
        (stage.root / ".host-fencing-epoch").mkdir()
        stage.call("status")
        for name in ("", ".", "missing", "a/../b", "home/", "ü ñ", "profile.host-v1/"):
            stage.call("status", "--root", name, "--json") if name else stage.call("status", f"--root={name}")
        for base in (str(stage.base / "x.host-v1"), " " + str(stage.base / "spaced") + " ", "", "relative"):
            stage.call("status", "--json", PORACODE_BASE_DIR=base)
        stage.call("status", PORACODE_BASE_DIR=None)
        stage.call("status", PORACODE_BASE_DIR=None, HOME=None)
        stage.call("status", PORACODE_BASE_DIR=None, HOME=None, USERPROFILE=None)
        stage.call("status", PORACODE_BASE_DIR=None, HOME="")
        if not WINDOWS:
            target = write(stage.base / "elsewhere", live)
            for name in (".host-owner.json", ".host-fencing-epoch"):
                (stage.root / name).rmdir()
                (stage.root / name).symlink_to(target)
            stage.call("status")
            alias = stage.base / "alias"
            alias.symlink_to(stage.root)
            stage.call("status", "--root", alias, "--json")

    suite.case("owner-states", owners)


def service(suite):
    marker = {"formatVersion": 1}

    def reports(stage):
        stage.call("service", "status")
        stage.call("service", "status", "--json")
        stage.call("service", "status", "--root", stage.base / "other")
        write(stage.root / ".host-fencing-epoch", "5\n")
        for record in ("{}", "x", {"version": 1}):
            write(stage.root / ".native-service-v1.json", record)
            stage.call("service", "status", "--json")
            stage.call("service", "status")
        stage.call("service", "uninstall")
        stage.call("service", "uninstall", "--json")

    suite.case("service-status", reports)

    def prefixes(stage):
        stage.prefix.mkdir()
        command = ("service", "status", "--prefix", stage.prefix, "--json")
        stage.call(*command)
        stage.call("service", "status", "--prefix", stage.base / "missing/deeper")
        for record in ("x", "[]", {}, marker, {**marker, "profileNamespace": 7}, {**marker, "profileNamespace": "relative"}, {**marker, "profileNamespace": str(stage.root)},
                       {"formatVersion": 2, "profileNamespace": str(stage.root)}, {"formatVersion": 3, "profileNamespace": str(stage.root)}, "x" * 16385):
            write(stage.prefix / "service-registration.json", record)
            stage.call(*command)
        for record in ("x", json.dumps("relative"), json.dumps(str(stage.prefix / "inside")), json.dumps(str(stage.base)), json.dumps(str(stage.root)), json.dumps(str(stage.root) + "/.")):
            write(stage.prefix / ".native-service-profile-v1.json", record, 0o600)
            stage.call(*command)
        own = {"version": 1, "root": str(stage.root), "executable": str(stage.prefix / "current/bin/poracode"), "uid": 501, "nonce": "a" * 48, "digest": "0" * 64,
               "definition": str(stage.base / "x.service")}
        platform = [k for k in own if k not in (("definition",) if suite.pair.arch and SHARED != OWN else ("uid", "nonce"))]
        write(stage.prefix / ".native-service-profile-v1.json", json.dumps(str(stage.root)), 0o600)
        stage.root.mkdir(exist_ok=True)
        for change in ({}, {"version": 2}, {"root": "/other"}, {"executable": "/other"}, {"extra": 1}, {"digest": None}, {"version": "1"}):
            record = {**{k: own[k] for k in platform}, **change}
            for mode in (0o600, 0o622):
                write(stage.root / ".native-service-v1.json", record, mode)
                stage.call(*command)
        write(stage.root / ".native-service-v1.json", list(own[k] for k in platform), 0o600)
        stage.call(*command)

    suite.case("service-prefix", prefixes)

    if WINDOWS:
        return

    def custody(stage):
        """Records that another user could have changed never count."""
        stage.prefix.mkdir()
        stage.root.mkdir()
        path = write(stage.prefix / ".native-service-profile-v1.json", json.dumps(str(stage.root)), 0o600)
        command = ("service", "status", "--prefix", stage.prefix)
        stage.call(*command)
        os.link(path, stage.base / "alias")
        stage.call(*command)
        (stage.base / "alias").unlink()
        for mode in (0o620, 0o602, 0o400, 0o000):
            path.chmod(mode)
            stage.call(*command)
        path.unlink()
        path.symlink_to(stage.base / "alias")
        stage.call(*command)
        path.unlink()
        os.mkfifo(path)
        stage.call(*command)
        path.unlink()
        path.mkdir()
        stage.call(*command)

    suite.case("service-custody", custody)


def backup(suite):
    names = ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm", ".host-fencing-epoch", "remote-access-auth.json", "shared-settings.json"]

    def copies(stage):
        out = stage.base / "out"
        stage.call("backup", "--out", out)
        stage.root.mkdir()
        stage.call("backup", "--out", out)
        for name in names[:1] + names[3:]:
            write(stage.root / name, os.urandom(0) + name.encode() * 40000)
        write(stage.root / "unrelated", "x")
        stage.call("backup", "--out", out)
        stage.call("backup", "--out", stage.base / "a/b/c", "--json")
        stage.call("backup", "--out", out)
        stage.call("backup", "--out", stage.root / "inside")
        stage.call("backup", "--out", "relative/copy")
        stage.call("backup", "--out", "home/../profile.host-v1/x")
        stage.call("backup", "--out", stage.tool)
        stage.call("backup", "--out", stage.tool / "below")
        (stage.base / "empty").mkdir()
        write(stage.root / "state.sqlite", "")
        stage.call("backup", "--out", stage.base / "empty", "--json")
        write(stage.root / ".host-owner.json", {"formatVersion": 1, "pid": os.getpid()})
        stage.call("backup", "--out", stage.base / "live")
        stage.call("backup", "--out", stage.base / "live", "--allow-live")
        stage.call("backup", "--root", stage.tool, "--out", stage.base / "file")
        return [tree(stage.base / name) for name in ("out", "a", "relative", "empty", "live", "file")]

    suite.case("backup-copies", copies)

    def refusals(stage):
        write(stage.root / "state.sqlite", "db")
        (stage.root / "state.sqlite-wal").mkdir()
        stage.call("backup", "--out", stage.base / "folder")
        (stage.root / "state.sqlite-wal").rmdir()
        if not WINDOWS:
            (stage.root / "state.sqlite-shm").symlink_to(stage.tool)
            stage.call("backup", "--out", stage.base / "link")
            (stage.root / "state.sqlite-shm").unlink()
            (stage.base / "alias").symlink_to(stage.root)
            stage.call("backup", "--out", stage.base / "alias/x")
            (stage.root / "state.sqlite").chmod(0)
            stage.call("backup", "--out", stage.base / "unreadable")
            locked = stage.base / "locked"
            locked.mkdir(mode=0o500)
            stage.call("backup", "--out", locked / "x")
            stage.root.chmod(0)
            stage.call("backup", "--out", stage.base / "closed")
            stage.root.chmod(0o700)
        return tree(stage.base / "unreadable"), sorted(p.name for p in stage.base.iterdir())

    suite.case("backup-refusals", refusals)


def logs(suite):
    def tails(stage):
        log = stage.root / "logs/server.log"
        stage.call("logs")
        stage.call("logs", "--json")
        write(stage.root / "logs/host.log", "old\n")
        stage.call("logs")
        bodies = ["", "\n", "one", "one\n", "one\r\ntwo\r\nthree", "\n\n\n", "a\n\nb\n", "x" * 40000 + "\n" + "y" * 40000, "".join(f"line {i} {'z' * (i % 90)}\n" for i in range(3000)), "é\u2028ü\x00\x1b[0m\n\"q\"\\\n"]
        for body in [*(b.encode() for b in bodies), b"bad \xff\xfe utf\xc3\n\xe2\x82\n", b"\xc3" * 16385 + b"\n"]:
            write(log, body)
            for lines in ("1", "2", "3", "100", "5000", "18446744073709551615"):
                stage.call("logs", "--lines", lines)
            stage.call("logs", "--json", "--lines", "4")
        stage.call("logs", "--log-file", stage.root / "logs/host.log")
        stage.call("logs", "--log-file", stage.root)
        stage.call("logs", "--log-file", stage.base / "missing")
        if not WINDOWS:
            (stage.base / "link").symlink_to(log)
            stage.call("logs", "--log-file", stage.base / "link")
            log.chmod(0)
            stage.call("logs")

    suite.case("log-tails", tails)

    def follow(late, json_lines):
        def follows(stage):
            log = stage.root / "logs/server.log"
            if not late:
                write(log, "first\nsecond\npart")
            child = sp.Popen([stage.tool, "logs", "--follow", "--lines", "1", *(["--json"] if json_lines else [])], env=stage.env, cwd=stage.base, stdout=sp.PIPE, stderr=sp.PIPE, bufsize=0)
            shown = b""

            def until(text):
                nonlocal shown
                while text not in shown:
                    block = child.stdout.read(4096)
                    require(block, f"the log ended before {text!r}: {shown!r}")
                    shown += block
            try:
                if late:
                    until(b"No server was started.")
                    write(log, "")
                    time.sleep(0.6)
                else:
                    until(b"part")
                with log.open("ab") as stream:
                    stream.write(b"ial\nnext\r\n\xff\nopen")
                until("�".encode() if not json_lines else "�".encode())
                log.rename(log.with_name("server.log.1"))
                time.sleep(0.6)
                write(log, "rotated\n")
                until(b"rotated")
                write(log, "cut\n")
                until(b"cut")
                with log.open("ab") as stream:
                    stream.write(b"w" * 200000 + b"\nend\n")
                until(b"end")
            finally:
                child.terminate()
                rest = child.communicate(timeout=10)
            return steady(shown), rest, child.returncode
        return follows

    for late in (False, True):
        for json_lines in (False, True):
            suite.case("log-follow", follow(late, json_lines))



def greeting(name, **changes):
    fields = {"helper": name, "helperVersion": "1.2.3", "protocolVersion": 1, **changes}
    return "printf '%s\\n' '" + json.dumps({k: v for k, v in fields.items() if v is not None}) + "'"


def doctor(suite):
    helpers = {"hostd": "poracode-hostd", "execd": "poracode-execd", "hostdb-writer": "poracode-hostdb-writer", "wsl-helpers/git-helper": "poracode-git-helper",
               "wsl-helpers/mcp-relay": "poracode-mcp-relay", "wsl-helpers/hook": "poracode-hook", "wsl-helpers/usage-scanner": "poracode-usage-scanner",
               "chrome-native-host": "poracode-chrome-native-host", "relay": "poracode-relay"}

    def discovery(stage):
        stage.call("doctor", "--json")
        stage.call("doctor", "--resources", stage.base / "missing", "--json")
        write(stage.base / "resources/x", "")
        stage.call("doctor")
        for expected in ("true", "1", " TRUE ", "false", "0", "maybe"):
            stage.call("doctor", "--json", PORACODE_EXPECT_COMPUTER_USE=expected)
        host = stage.fake_host(stage.base / "resources/hostd" / OWN / ("poracode-hostd" + EXT))
        stage.call("doctor", "--json")
        stage.call("doctor", "--resources", stage.base / "resources")
        write(stage.fixture / "hello", {"helper": "poracode-hostd", "helperVersion": "9", "remoteProtocolVersion": 21})
        stage.call("doctor", "--json", PORACODE_HOSTD_BIN=host)
        stage.call("doctor", "--json", PORACODE_HOSTD_BIN=stage.base / "missing")
        stage.call("doctor", "--json", PORACODE_HOSTD_BIN=stage.base)

    suite.case("doctor-discovery", discovery)
    if WINDOWS:
        return

    replies = {"plain": greeting("NAME"), "config version": greeting("NAME", protocolVersion=None, relayConfigVersion=4), "no protocol": greeting("NAME", protocolVersion=None),
               "other": greeting("poracode-other"), "failed": "exit 3", "failed after": greeting("NAME") + "; exit 300", "signal": "kill -9 $$", "terminated": "kill -TERM $$", "silent": "exit 0",
               "blank": "printf '\\n  \\n'", "late line": "printf '\\n\\n'; " + greeting("NAME") + "; echo more", "invalid": "echo '{x'", "array": "echo '[]'", "no name": greeting("NAME", helper=None),
               "no version": greeting("NAME", helperVersion=7), "noisy": "echo problem >&2; " + greeting("NAME"), "negative": greeting("NAME", protocolVersion=-1), "too much": "head -c 70000 /dev/zero",
               "exactly": "head -c 65536 /dev/zero | tr '\\0' ' '", "binary": "printf '\\377\\n'", "closed": "exec >&-; exit 0", "orphan output": greeting("NAME") + "; sleep 0.2 &"}

    def probes(names):
        def answers(stage):
            for (folder, name), key in zip(helpers.items(), names):
                script(stage.base / "r" / folder / OWN / name, replies[key].replace("NAME", name))
            stage.call("doctor", "--resources", stage.base / "r", "--json")
            stage.call("doctor", "--resources", stage.base / "r")
        return answers

    keys = list(replies)
    for at in range(0, len(keys), 7):
        suite.case("doctor-replies", probes((keys[at:] + keys)[:9]))

    def layouts(stage):
        base = stage.base / "r"
        script(base / "execd" / OWN / "poracode-execd", greeting("poracode-execd"))
        stage.call("doctor", "--resources", base, "--json")
        script(base / "execd" / OWN / "execd-v1", greeting("poracode-execd", helperVersion="packaged"))
        stage.call("doctor", "--resources", base, "--json")
        script(base / "relay" / SHARED / "poracode-relay", greeting("poracode-relay", helperVersion="shared"))
        script(base / "relay" / OWN / "poracode-relay", greeting("poracode-relay", helperVersion="own"))
        write(base / "hostd" / OWN / "poracode-hostd", "no program", 0o755)
        write(base / "hostdb-writer" / OWN / "poracode-hostdb-writer", "#!/bin/sh\n", 0o644)
        write(base / "wsl-helpers/hook" / OWN / "poracode-hook", "#!/missing/interpreter\n", 0o755)
        (base / "wsl-helpers/mcp-relay" / OWN / "poracode-mcp-relay").mkdir(parents=True)
        script(base / "computer-use-helper" / OWN / "poracode-computer-use", "exit 1")
        stage.call("doctor", "--resources", base, "--json")
        for root in (base / "computer-use-helper", base / "computer-use-helper" / OWN, base / "none"):
            stage.call("doctor", "--json", PORACODE_COMPUTER_USE_HELPER_ROOT=root)
        stage.call("doctor", "--json", PORACODE_COMPUTER_USE_HELPER_BIN="anything")
        # A helper that never answers costs the whole time limit once.
        script(base / "hostd" / OWN / "poracode-hostd", "sleep 30")
        stage.call("doctor", "--resources", base)

    suite.case("doctor-layouts", layouts)

    def identity(stage):
        """Where a copy of this program finds its release."""
        for folder in ("target/debug", "release/bin", "other/bin"):
            copy = stage.base / folder / "poracode"
            write(copy, stage.tool.read_bytes(), 0o755)
            for name, body in (("package.json", {"version": "9.8.7"}), ("standalone.json", {"version": " 1.1.1 "}), ("package.json", {"version": "  "}), ("package.json", "x"), ("standalone.json", {"version": 5})):
                write(copy.parents[1] / name, body)
                stage.call("--version", program=copy)
                stage.call("version", program=copy)
        link = stage.base / "link"
        link.symlink_to(stage.base / "release/bin/poracode")
        stage.call("--version", program=link)
        stage.call("doctor", "--json", program=link)

    suite.case("release-identity", identity)


SHOW = "for a in \"$@\"; do printf '%s\\n' \"$a\"; done; env | grep '^PORACODE_' | sort"
SETTINGS = [None, "x", "[]", {"$poracodeSettingsVersion": 7}, {"$poracodeSettingsVersion": 6}, {"$poracodeSettingsVersion": "3"}, {"remoteAccess": 5}, *({"remoteAccess": body} for body in (
    {"bindMode": "loopback"}, {"bindMode": "lan"}, {"bindMode": "tailnet"}, {"bindMode": "public"}, {"bindMode": 7}, {"host": "127.0.0.2"}, {"host": "0.0.0.0"}, {"host": "::1"}, {"host": "LocalHost"},
    {"host": " 10.0.0.1 "}, {"host": "example.test"}, {"bindMode": "tailnet", "host": "100.64.5.2"}, {"bindMode": "tailnet", "host": "100.128.0.1"}, {"bindMode": "tailnet", "host": "127.9.9.9"},
    {"port": 49200}, {"port": 0}, {"port": 65536}, {"port": -1}, {"port": "80"}, {"port": 1.5}, {"tlsCert": "/c", "tlsKey": "/k", "bindMode": "lan"}, {"tlsCert": "/c", "tlsKey": "/k", "host": "0.0.0.0"},
    {"tlsCert": "/c"}, {"tlsCert": " ", "tlsKey": "/k"}, {"tlsCert": None, "tlsKey": None}, {"tlsCert": 5, "tlsKey": "/k"}, {"relayUrl": "wss://relay.example/host"}, {"relayUrl": "ws://relay.example"},
    {"relayUrl": "wss://u:p@relay.example"}, {"relayUrl": "wss://relay?x"}, {"relayUrl": 5}, {"relayUrl": None}, {"port": 49200, "extra": [1, 2.50, 1e30, -0.0, 18446744073709551616, "\u007f"]}))]
CONFIGS = ["x", "[]", {}, {"nope": 1}, {"no\"pe\u00e9\n": 1}, {"port": "secret"}, {"port": 65536}, {"port": 0}, {"bindMode": "public"}, {"bindMode": "lan"}, {"bindMode": "loopback", "host": " 127.0.0.7 "},
           {"trustedProxies": []}, {"trustedProxies": ["10.0.0.1", " 10.1.0.0/16 "]}, {"trustedProxies": ["a", ""]}, {"trustedProxies": "a"}, {"logLevel": "warn", "logMaxBytes": 65536, "logMaxFiles": 3},
           {"logLevel": "loud"}, {"logMaxBytes": 65535}, {"logMaxFiles": 0}, {"logMaxFiles": 101}, {"shutdownDrainDeadlineMs": 499}, {"shutdownDrainDeadlineMs": 500}, {"host": None}, {"host": " "},
           {"tlsCert": "/c.pem", "tlsKey": "/k.pem", "bindMode": "lan", "port": 49300, "relayUrl": "wss://relay.example/host", "trustedProxies": ["10.0.0.1"], "shutdownDrainDeadlineMs": 20000, "logLevel": "info"},
           {"relayUrl": "http://relay"}, {"tlsKey": "/only"}, {"bindMode": "tailnet"}, " " * 1048577]


def serve(suite):
    if WINDOWS:
        return

    def matrix(rows, place):
        def options(stage):
            host = script(stage.base / "host", SHOW)
            for body in rows:
                target = {"settings": stage.root / "settings.json", "beside": stage.base / "profile.server.json", "inside": stage.profile / "poracode-server.json"}[place]
                if body is not None:
                    write(target, body)
                stage.call("serve", PORACODE_HOSTD_BIN=host)
                stage.call("serve", "--framed-ipc", PORACODE_HOSTD_BIN=host)
                stage.call("serve", "--host", "127.0.0.3", "--port", "1", PORACODE_HOSTD_BIN=host)
        return options

    for at in range(0, len(SETTINGS), 12):
        suite.case("serve-settings", matrix(SETTINGS[at:at + 12], "settings"))
    for place in ("beside", "inside"):
        for at in range(0, len(CONFIGS), 15):
            suite.case("serve-config", matrix(CONFIGS[at:at + 15], place))

    def environment(stage):
        host = script(stage.base / "host", SHOW)
        write(stage.root / "settings.json", {"remoteAccess": {"bindMode": "lan", "host": "0.0.0.0", "port": 5, "tlsCert": "/c", "tlsKey": "/k", "relayUrl": "https://r"}})
        write(stage.base / "profile.server.json", {"trustedProxies": ["1.1.1.1"], "logLevel": "warn", "logMaxFiles": 9, "shutdownDrainDeadlineMs": 600})
        rows = [dict(PORACODE_REMOTE_ACCESS_HOST="127.0.0.4"), dict(PORACODE_REMOTE_ACCESS_HOST=" "), dict(PORACODE_REMOTE_ACCESS_PORT="+70"), dict(PORACODE_REMOTE_ACCESS_PORT="70000"), dict(PORACODE_REMOTE_BIND_MODE="LoopBack"),
                dict(PORACODE_REMOTE_BIND_MODE="wide\"é"), dict(PORACODE_REMOTE_BIND_MODE="tailnet"), dict(PORACODE_REMOTE_TLS_CERT="/e"), dict(PORACODE_REMOTE_TLS_CERT="/e", PORACODE_REMOTE_TLS_KEY="/f"),
                dict(PORACODE_ALLOW_PLAINTEXT_LAN="1"), dict(PORACODE_REMOTE_RELAY_URL="x"), dict(PORACODE_HOSTD_RELAY_ADDR="x"), dict(PORACODE_REMOTE_TRUSTED_PROXIES="9"), dict(PORACODE_LOG_LEVEL="debug"),
                *(dict(PORACODE_SHUTDOWN_DRAIN_DEADLINE_MS=v) for v in ("1", "700", "999999", "soon", "-1")), dict(PORACODE_WEB_ROOT="/web"), dict(PORACODE_HEADLESS_SERVER="1"), dict(PORACODE_BASE_DIR=None)]
        for row in rows:
            stage.call("serve", **{HOSTD: host, **row})
            stage.call("serve", "--framed-ipc", **{HOSTD: host, **row})
        stage.call(**{HOSTD: host, "PORACODE_HEADLESS_SERVER": " 1 "})
        stage.call(**{HOSTD: host, "PORACODE_HEADLESS_SERVER": "yes"})
        flags = [["--open"], ["--no-open"], ["--trusted-proxies", "2.2.2.2"], ["--config", str(stage.base / "none.json")], ["--config", str(stage.base)], ["--profile-namespace=n", "--host-mode", "m", "--build-version=v"],
                 ["--root", "/r"], *(["--", *rest] for rest in (["--tls-cert", "a"], ["--tls-cert=a", "--tls-key=b"], ["--relay-url=z"], ["--relay-addr", "z"], ["--server-banner", "--host-control"], ["--web-root=/w"],
                 ["--profile-namespace", "q"], ["--shutdown-drain-ms=5"], ["--log-level", "x", "--log-max-files=1"], ["--execd=/e", "--credstore=/c"], ["--open", "", "a b"]))]
        for line in flags:
            stage.call("serve", *line, PORACODE_HOSTD_BIN=host)
            stage.call("serve", "--framed-ipc", *line, PORACODE_HOSTD_BIN=host)

    suite.case("serve-environment", environment)

    def ends(stage):
        for body in ("exit 0", "exit 7", "exit 255", "kill -9 $$", "kill -TERM $$", "exec >&-; exit 4", "cat; echo end"):
            helper = script(stage.base / "helper", body)
            stage.call("serve", PORACODE_HOSTD_BIN=helper, data=b"input")
            stage.call("relay", "--host=h", "--port=9", "--", "x", PORACODE_RELAY_BIN=helper, data=b"input")
        for path in ("/definitely/missing", str(stage.base), "sh", "missing-name"):
            stage.call("serve", PORACODE_HOSTD_BIN=path)
            stage.call("relay", PORACODE_RELAY_BIN=path)
        write(stage.base / "text", "plain", 0o755)
        write(stage.base / "mode", "#!/bin/sh\n", 0o644)
        for name in ("text", "mode"):
            stage.call("relay", PORACODE_RELAY_BIN=stage.base / name)

    suite.case("delegate-exits", ends)

    def signals(stage):
        body = "trap 'printf GOT > \"$CLI_FIXTURE/got\"; exit 5' SIGNAL; : > \"$CLI_FIXTURE/up\"; while :; do sleep 0.02; done"
        for command, variable in (("serve", HOSTD), ("relay", "PORACODE_RELAY_BIN")):
            for name, number in (("INT", signal.SIGINT), ("TERM", signal.SIGTERM)):
                helper = script(stage.base / "helper", body.replace("SIGNAL", name).replace("GOT", name))
                with sp.Popen([stage.tool, command], env={**stage.env, variable: str(helper)}, cwd=stage.base, stdout=sp.PIPE, stderr=sp.PIPE) as child:
                    deadline = time.monotonic() + 10
                    while not (stage.fixture / "up").exists() and time.monotonic() < deadline:
                        time.sleep(0.005)
                    child.send_signal(number)
                    stage.seen.append((command, name, child.wait(timeout=10), child.stdout.read(), child.stderr.read(), (stage.fixture / "got").read_text()))
                (stage.fixture / "up").unlink()
                (stage.fixture / "got").unlink()

    suite.case("delegate-signals", signals)


PROTOCOLS = {"credstore": ("credstore", "0.1.0", 1), "usage-scanner": ("wsl-helpers/usage-scanner", "0.1.0", 2), "relay": ("relay", "0.1.0", 3), "git-helper": ("wsl-helpers/git-helper", "0.8.7", 6),
             "mcp-relay": ("wsl-helpers/mcp-relay", "0.4.0", 1), "execd": ("execd", "0.5.0", 5), "hook": ("wsl-helpers/hook", "0.1.0", 1), "chrome-native-host": ("chrome-native-host", "0.1.0", 1),
             "wslfs": ("wsl-helpers/wslfs", "0.1.0", 2), "wslexec": ("wsl-helpers/wslexec", "0.1.0", 1)}
CAPABILITIES = ["executor-inventory-v2", "epoch-barrier-v1", "pipe-custody-v1", "mutual-hmac-v1", "lease-renewal-v1", "execution-readoption-v1", "stream-writeback-v1", "pipe-stderr-merge-v1", "pipe-stderr-tail-v1",
                "posix-pty-v1", "process-group-custody-v1", "unix-socket-custody-v1"]


def blood_set(resources, change=None):
    """A complete set of Blood helpers for this system. `change` edits one helper before its digest is taken."""
    import hashlib
    platform, arch = OWN.split("-")
    for slot, (folder, version, protocol) in PROTOCOLS.items():
        if slot.startswith("wsl") and platform != "linux":
            continue
        hello = {"helper": "poracode-" + slot, "helperVersion": version, "relayConfigVersion" if slot == "mcp-relay" else "protocolVersion": protocol, "platform": platform, "arch": arch}
        if slot == "credstore":
            hello |= {"backend": "macos-keychain", "capabilities": ["macos-keychain-write-v1"]} if platform == "darwin" else {"backend": "linux-secret-service"}
        if slot == "mcp-relay":
            hello |= {"probe": True, "httpRelay": True, "scopedLaunch": True}
        if slot == "execd":
            hello["capabilities"] = list(CAPABILITIES)
        spec = {"slot": slot, "hello": hello, "body": None, "manifest": {}, "record": {}}
        if change:
            change(spec)
        second = {**spec["hello"], "protocolVersion": 6, "capabilities": [*spec["hello"].get("capabilities", []), "executor-inventory-pages-v1"]}
        body = spec["body"] or (f"printf '%s\\n' '{json.dumps(spec['hello'])}'" if slot != "execd" else
                                f"if [ \"$1\" = --hello ]; then printf '%s\\n' '{json.dumps(spec['hello'])}'; else printf '%s\\n' '{json.dumps(spec.get('second') or second)}'; fi")
        target = OWN if slot == "execd" or platform != "darwin" else "darwin-universal"
        name = "execd-v1" if slot == "execd" else "poracode-" + slot
        path = script(resources / "blood-helpers" / folder / target / name, body)
        record = {"bytes": path.stat().st_size, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), **spec["record"]}
        manifest = {"helperVersion": version, "relayConfigVersion" if slot == "mcp-relay" else "protocolVersion": protocol}
        if slot == "execd":
            manifest |= {"formatVersion": 1, "targets": {target: {"relativePath": f"{target}/{name}", **record}}}
        else:
            manifest |= {"helper": "poracode-" + slot, "targets": [target], "artifacts": {target: record}}
        write(resources / "blood-helpers" / folder / "manifest.json", {**manifest, **spec["manifest"]})


def backends(suite, fallbacks=False):
    if WINDOWS:
        return

    def on(slot, **changes):
        def change(spec):
            if spec["slot"] == slot:
                for key, value in changes.items():
                    spec[key] = {**spec[key], **value} if isinstance(value, dict) and spec.get(key) else value
        return change

    def choices(change=None, after=None, name="Resources"):
        def selection(stage):
            resources = stage.base / "resources"
            host = script(resources / "hostd" / OWN / "poracode-hostd", SHOW)
            script(resources / "relay" / SHARED / "poracode-relay", "echo rust relay; " + SHOW)
            script(resources / "credstore" / SHARED / "poracode-credstore", "exit 0")
            blood_set(resources, change)
            relay = resources / "blood-helpers/relay" / SHARED / "poracode-relay"
            if after:
                after(resources / "blood-helpers")
            env = {HOSTD: host}
            stage.call("serve", **env, PORACODE_HELPER_BACKEND="blood")
            stage.call("relay", **env, PORACODE_HELPER_BACKEND="blood")
            if change or after:
                return
            for choice in ("rust", "Blood", ""):
                stage.call("serve", **env, PORACODE_HELPER_BACKEND=choice)
                stage.call("relay", **env, PORACODE_HELPER_BACKEND=choice)
            stage.call("serve", **env, PORACODE_HELPER_BACKEND="blood", PORACODE_PINNED_SERVICE_V2="1")
            stage.call("serve", **env, PORACODE_HELPER_BACKEND="blood", PORACODE_PINNED_SERVICE_V2="0")
            stage.call("relay", **env, PORACODE_HELPER_BACKEND="blood", PORACODE_RELAY_BIN=relay)
            stage.call("serve", **env, PORACODE_HELPER_BACKEND="blood", PORACODE_CREDSTORE_BIN="/own", PORACODE_EXECD_BIN="/own")
            elsewhere = script(stage.base / "own-host", SHOW)
            for folder in (resources, "resources", ""):
                stage.call("serve", PORACODE_HOSTD_BIN=elsewhere, PORACODE_HELPER_BACKEND="blood", PORACODE_HELPER_RESOURCES=folder)
            for body in ({"bloodHelpersBackend": "blood"}, {"bloodHelpersBackend": "rust"}, {"bloodHelpersBackend": True}, "x", ""):
                write(stage.root / "settings.json", body)
                stage.call("relay", **env)
                stage.call("relay", **env, PORACODE_HELPER_BACKEND="rust")
                if body:
                    stage.call("serve", "--framed-ipc", "--", **env)
        return selection

    if not fallbacks:
        suite.case("backend-selection", choices())
    broken = [on("hook", hello={"helperVersion": "0.2.0"}), on("relay", hello={"protocolVersion": 4}), on("git-helper", hello={"arch": "mips"}), on("credstore", hello={"backend": "file"}),
              on("credstore", hello={"capabilities": [1]}), on("mcp-relay", hello={"protocolVersion": 1}), on("mcp-relay", hello={"probe": 1}), on("execd", hello={"capabilities": CAPABILITIES[1:]}),
              on("execd", second={"helper": "poracode-execd"}), on("hook", body="exit 1"), on("hook", body="echo x"), on("usage-scanner", body="sleep 20"), on("chrome-native-host", record={"sha256": "0" * 64}),
              on("hook", record={"bytes": 5}), on("hook", record={"bytes": 0}), on("relay", manifest={"helperVersion": "9"}), on("relay", manifest={"protocolVersion": 9}), on("relay", manifest={"helper": "x"}),
              on("relay", manifest={"targets": []}), on("execd", manifest={"formatVersion": 2}), on("execd", record={"relativePath": "x"}), on("hook", hello={"extra": 1}), on("hook", hello={"capabilities": "x"})]
    if fallbacks:
        for change in broken:
            suite.case("backend-fallback", choices(change))
        return

    def remove(name):
        return lambda tree_root: next(tree_root.glob(name)).unlink()

    def link(tree_root):
        folder = tree_root / "relay"
        folder.rename(tree_root.parent / "moved")
        folder.symlink_to(tree_root.parent / "moved")

    def empty(tree_root):
        next(tree_root.glob("relay/*/poracode-relay")).write_bytes(b"")

    def longer(tree_root):
        with next(tree_root.glob("relay/*/poracode-relay")).open("ab") as stream:
            stream.write(b"\n")

    for after in (remove("relay/*/poracode-relay"), remove("execd/manifest.json"), link, empty, longer, lambda root: write(root / "relay/manifest.json", "x"), lambda root: write(root / "relay/manifest.json", " " * 65537)):
        suite.case("backend-packages", choices(None, after))


def server_cli(suite):
    if WINDOWS:
        return
    node = "if [ \"$1\" = --version ]; then REPLY; fi; echo \"app=$PORACODE_APP_VERSION base=$PORACODE_BASE_DIR\"; for a in \"$@\"; do printf '%s\\n' \"$a\"; done; cat; exit 6"

    def nodes(stage):
        command = stage.install("9.8.7")
        stage.call("run", "x", program=command)
        write(stage.prefix / "current/lib/server.cjs", "")
        package = stage.prefix / "current/package.json"
        for reply in ("echo v26.13.0; exit 0", "echo 26.13.0-x; exit 0", "echo v26.12.9; exit 0", "echo v27.0.0; exit 0", "echo nightly; exit 0", "exit 1", "printf 'v26.13.0\\377'; exit 0", "echo vv30.1.2.3; exit 0"):
            path = script(stage.base / "node", node.replace("REPLY", reply))
            for engines in ({"node": ">=26.13.0"}, {"node": "26"}, None):
                write(package, {"version": "9.8.7", **({"engines": engines} if engines else {})})
                stage.call("run", "hello", program=command, PORACODE_NODE_PATH=path)
        path = script(stage.base / "node", node.replace("REPLY", "echo v99.0.0; exit 0"))
        for line in (["-p", "a b", ""], ["backup", "--to"], ["logs", "--bogus"], ["up", "--bogus"], ["serve", "--bogus"], ["service"], ["--hello", "--bogus"], ["pairings", "create"], [], ["é"]):
            stage.call(*line, program=command, PORACODE_NODE_PATH=path, data=b"typed")
        stage.call("run", program=command, PORACODE_NODE_PATH=path, PORACODE_APP_VERSION="given")
        stage.call("run", program=command, PORACODE_NODE_PATH="missing-node")
        stage.call("run", program=command, PATH=str(stage.base))
        script(stage.base / "bin/node", node.replace("REPLY", "echo v99.0.0; exit 0"))
        stage.call("run", program=command, PATH=f"{stage.base / 'bin'}:/usr/bin:/bin")
        stage.terminal(program=command, PORACODE_NODE_PATH=script(stage.base / "node", node.replace("REPLY", "echo v99.0.0; exit 0").replace("cat;", "")))

    suite.case("server-cli", nodes)


def requests(suite):
    def replies(stage):
        host = stage.fake_host(stage.base / ("host" + EXT))
        env = {HOSTD: host}
        for line in (["pair"], ["pair", "--json"], ["pair", "--scope", "viewer"], ["stop"], ["stop", "--root", "/x y"]):
            stage.call(*line, **env)
        for body in ("", "x", "{}", '{"pairingUrl":7}', '{"pairingUrl":"é\\n"}', "[1, 2.0, 1e2]", '{"b":1,"a":2,"b":3}'):
            write(stage.fixture / "ssh-pair", body)
            stage.call("pair", **env)
            stage.call("pair", "--json", **env)
        for body in ("\n", "  done  \n", "a\nb\n"):
            write(stage.fixture / "host-stop", body)
            stage.call("stop", **env)
        for verb, command in (("ssh-pair", "pair"), ("host-stop", "stop")):
            write(stage.fixture / ("fail-" + verb))
            stage.call(command, **env)
        stage.call("pair", PORACODE_HOSTD_BIN="/missing/host")
        for command in ("pair", "stop"):
            stage.call(command)
        if not WINDOWS:
            for body in ("exit 9", "kill -9 $$", "printf ' \\n ' >&2; exit 2", "printf '\\377bad' >&2; exit 2"):
                quiet = script(stage.base / "quiet", body)
                stage.call("pair", PORACODE_HOSTD_BIN=quiet)
                stage.call("stop", PORACODE_HOSTD_BIN=quiet)

    suite.case("host-requests", replies)

    def owned(stage):
        host = stage.fake_host(stage.base / ("host" + EXT))
        own = {"formatVersion": 1, "pid": os.getpid(), "ownerGeneration": "mine"}
        for change in ({}, {"ownerGeneration": ""}, {"ownerGeneration": "g" * 65}, {"ownerGeneration": None}, {"formatVersion": 2}):
            write(stage.root / ".host-owner.json", {**own, **change})
            stage.call("stop", "--if-pid", os.getpid(), PORACODE_HOSTD_BIN=host)
        write(stage.root / ".host-owner.json", own)
        stage.seen.append(("parent", stage.call("stop", "--if-pid", os.getppid(), PORACODE_HOSTD_BIN=host)[1:]))
        stage.seen = [tuple(str(part).replace(str(os.getpid()), "SELF").replace(str(os.getppid()), "PARENT") for part in row) for row in stage.seen]
        for pid in (1, 999999, 4294967294):
            stage.call("stop", "--if-pid", pid, PORACODE_HOSTD_BIN=host)
        write(stage.root / ".host-owner.json", {**own, "pid": 1000000000})
        stage.call("stop", "--if-pid", 1000000000, PORACODE_HOSTD_BIN=host)

    suite.case("stop-if-pid", owned)


def up(suite):
    def saves(stage):
        for line in (["--local-only"], ["--lan", "--port", "7"], ["--tailnet", "--host", "100.64.0.1"], ["--port", "9"], ["--relay-url", "wss://relay.example:8443/x"], ["--relay-host", "https://u:p@r"], [],
                     ["--host", "127.0.0.1"], ["--bind-mode", "local-only", "--no-pair", "--prefix", "p"], ["--host", "localhost"]):
            stage.call("up", "--no-service", *line)
            stage.seen.append(tree(stage.root))
        stage.call("up", *["--local-only"])
        return tree(stage.base / "home"), tree(stage.profile)

    suite.case("up-settings", saves)

    def existing(stage):
        path = stage.root / "settings.json"
        for body in SETTINGS[1:]:
            write(path, body)
            stage.call("up", "--no-service", "--local-only", "--port=5")
            stage.seen.append(path.read_bytes())
        for body in CONFIGS[:-1]:
            write(stage.base / "profile.server.json", body)
            stage.call("up", "--no-service", "--port=6")
            stage.call("up", "--no-service", "--local-only")
            stage.seen.append((stage.base / "profile.server.json").read_bytes())
        if not WINDOWS:
            (stage.base / "profile.server.json").unlink()
            path.unlink()
            path.symlink_to(stage.tool)
            stage.call("up", "--no-service", "--local-only")
            path.unlink()
            stage.root.chmod(0o500)
            stage.call("up", "--no-service", "--local-only")
            stage.root.chmod(0o700)
            path.mkdir()
            stage.call("up", "--no-service", "--local-only")
        write(stage.base / "file", "")
        stage.call("up", "--no-service", "--local-only", "--root", stage.base / "file")
        stage.call("up", "--no-service", "--local-only", "--root", stage.base / "file/below")
        stage.call("up", "--no-service", "--local-only", "--root", stage.base / "new/deep/root.host-v1")
        return tree(stage.base / "new")

    suite.case("up-existing", existing)
    if WINDOWS:
        return

    def certificates(stage):
        command = stage.install("1.0.0")
        write(stage.prefix / "current/lib/server.cjs", "")
        body = "if [ \"$1\" = --version ]; then echo v99.0.0; exit 0; fi; echo \"$2 $3 $PORACODE_BASE_DIR\" >> \"$CLI_FIXTURE/node\"; "
        make = "mkdir -p \"$PORACODE_BASE_DIR/tls\"; echo c > \"$PORACODE_BASE_DIR/tls/server.crt\"; echo k > \"$PORACODE_BASE_DIR/tls/server.key\""
        env = dict(program=command, PORACODE_NODE_PATH=stage.base / "node")
        script(stage.base / "node", body + "echo ' no luck ' >&2; exit 3")
        stage.call("up", "--no-service", "--lan", **env)
        script(stage.base / "node", body + make)
        stage.call("up", "--no-service", "--lan", **{**env, "PORACODE_REMOTE_TLS_CERT": "/given"})
        for _ in range(2):
            stage.call("up", "--no-service", "--lan", **env)
        (stage.root / "settings.json").unlink()
        stage.call("up", "--no-service", "--lan", **env)
        (stage.root / "settings.json").unlink()
        (stage.profile / "tls/server.key").unlink()
        stage.call("up", "--no-service", "--lan", **env)
        stage.call("up", "--no-service", "--lan", program=command, PORACODE_NODE_PATH="/missing")
        return tree(stage.profile), tree(stage.root), (stage.fixture / "node").read_text()

    suite.case("up-certificates", certificates)

    def questions(stage):
        for body in (None, {"bindMode": "lan", "relayUrl": "wss://u:secret@relay.example:44/x"}, {"bindMode": "tailnet", "tlsCert": "/c", "tlsKey": "/k"}, {"bindMode": "loopback", "relayUrl": "bad"}, {"relayUrl": "https://[::1]:443/"}):
            if body is not None:
                write(stage.root / "settings.json", {"remoteAccess": body})
            for answer in ("3", "1", " 1 ", "", "4", "x", "+3", "256"):
                stage.terminal("up", "--no-service", answers=[("Choice", answer)])
        stage.terminal("up", "--no-service", answers=[("Choice", "3")], streams=(0, 2))
        stage.terminal("up", "--no-service", "--local-only")

    suite.case("up-questions", questions)

    def relays(stage):
        for url in ("wss://relay.example", "https://Relay.Example:443/x", "wss://1.2.3", "wss://[2001:DB8:0:0:1:0:0:1]:9", "wss://[::ffff:1.2.3.4]", "wss://b\u00fccher.example", "wss://\u4f8b\u3048.test", "wss://a%2Eb", "x:y", "http://h", "foo://Host:7/x"):
            for mode in ("lan", "tailnet", "loopback", None):
                write(stage.root / "settings.json", {"remoteAccess": {**({"bindMode": mode} if mode else {}), "relayUrl": url}})
                stage.call("up", "--no-service")

    suite.case("up-descriptions", relays)


def fallbacks(suite):
    backends(suite, True)


def uninstall(suite):
    def removals(stage):
        command = stage.install()
        bin_dir = stage.home / ".local/bin"
        bin_dir.mkdir(parents=True)
        if WINDOWS:
            bin_dir = stage.home / "Local/Poracode/bin"
            write(bin_dir / "poracode.cmd", f'@echo off\r\nsetlocal DisableDelayedExpansion\r\nrem poracode-installer-shim v1\r\n"{stage.prefix}\\current\\bin\\poracode.exe" %*\r\n')
        else:
            (bin_dir / "poracode").symlink_to(command)
            (bin_dir / "other").symlink_to(command)
        stage.root.mkdir()
        stage.call("uninstall", program=command)
        stage.call("uninstall", "--yes", program=command)
        return tree(stage.base / "prefix"), tree(bin_dir), sorted(p.name for p in stage.base.iterdir())

    suite.case("uninstall", removals)

    def refusals(stage):
        stage.install()
        bin_dir = stage.base / "bin"
        bin_dir.mkdir()
        line = ("uninstall", "--yes", "--json", "--prefix", stage.prefix, "--bin-dir", bin_dir)
        for name in ("personal.txt", ".update-x", "backups", "service-registration.json", "service-definition-v1.json", "service-launcher-v1.exe", "legacy-install-migration.json",
                     "service-profile-migration.json", ".legacy-migration", ".native-service-profile-v1.json", "upgrade.lock"):
            path = write(stage.prefix / name, "{}")
            stage.call(*line)
            path.unlink()
        marker = stage.prefix / "releases/1.0.0/standalone.json"
        good = marker.read_text()
        for body in ("x", "{}", {"formatVersion": 3, "kind": "poracode-standalone-runtime", "version": "1"}, {"formatVersion": 1, "kind": "x", "version": "1"}, {"formatVersion": 1, "kind": "poracode-standalone-runtime", "version": " "}):
            write(marker, body)
            stage.call(*line)
        marker.unlink()
        stage.call(*line)
        write(marker, good)
        for owner in ("x", {"formatVersion": 1, "pid": os.getpid()}, {"formatVersion": 1, "pid": 1000000000}):
            write(stage.root / ".host-owner.json", owner)
            stage.call(*line)
        (stage.root / ".host-owner.json").unlink()
        write(stage.root / ".host-fencing-epoch", "x")
        stage.call(*line)
        (stage.root / ".host-fencing-epoch").unlink()
        for variables in (dict(PORACODE_BASE_DIR=stage.prefix / "p"), dict(PORACODE_BASE_DIR=stage.prefix / "releases/../../prefix"), dict(HOME=stage.prefix / "home")):
            stage.call(*line, **variables)
        for prefix in ("/", stage.base / "missing", stage.base, stage.tool):
            stage.call("uninstall", "--yes", "--prefix", prefix)
        launcher = stage.prefix / "releases/1.0.0/bin" / ("poracode" + EXT)
        launcher.unlink()
        stage.call(*line)
        write(launcher, "x", 0o755)
        if not WINDOWS:
            link = stage.prefix / "current"
            link.unlink()
            stage.call(*line)
            link.symlink_to(stage.base)
            stage.call(*line)
            link.unlink()
            (stage.prefix / "releases").rename(stage.base / "moved")
            (stage.prefix / "releases").symlink_to(stage.base / "moved")
            link.symlink_to("releases/1.0.0")
            stage.call(*line)
        return tree(stage.prefix)

    suite.case("uninstall-refusals", refusals)
    if WINDOWS:
        return

    def commands(stage):
        """Only a command that starts exactly this prefix is removed with it."""
        targets = {"own": "PREFIX/current/bin/poracode", "relative": "../prefix/current/bin/poracode", "release": "PREFIX/releases/1.0.0/bin/poracode", "foreign": "/usr/bin/true",
                   "alias": "BASE/alias/current/bin/poracode", "dots": "PREFIX/./current//bin/poracode", "other name": "PREFIX/current/bin/porachoice", "file": None}
        for name, target in targets.items():
            stage.install()
            bin_dir = stage.base / ("bin " + name)
            bin_dir.mkdir()
            alias = stage.base / "alias"
            if not alias.is_symlink():
                alias.symlink_to(stage.prefix)
            if target is None:
                write(bin_dir / "poracode", "own script")
            else:
                (bin_dir / "poracode").symlink_to(target.replace("PREFIX", str(stage.prefix)).replace("BASE", str(stage.base)))
            stage.call("uninstall", "--yes", "--json", "--prefix", alias if name == "alias" else stage.prefix, PORACODE_BIN_DIR=bin_dir)
            stage.seen.append((tree(bin_dir), stage.prefix.exists()))

    suite.case("uninstall-commands", commands)


def published(stage, version, target=OWN, *, name=None, sums=None, **options):
    """A release on the fixture's download server."""
    import hashlib
    folder = stage.release(stage.base / "build" / version, version, target=target, **options)
    name = name or f"poracode-{version}-{target}.{'zip' if WINDOWS else 'tar.gz'}"
    archive = stage.pack(folder, name)
    data = archive.read_bytes()
    write(stage.fixture / "files" / name, data)
    write(stage.fixture / "files/SHA256SUMS", sums if sums is not None else f"{'0' * 64}  other\n{hashlib.sha256(data).hexdigest().upper()} *{name}\r\n")
    return archive


def update(suite):
    if WINDOWS:
        return

    def newest(stage):
        command = stage.install("2.0.0-nightly.7")
        host = stage.fake_host(stage.base / "host")
        env = dict(program=command, PORACODE_HOSTD_BIN=host)
        for old in ("2.0.0-nightly.5", "2.0.0-nightly.6"):
            stage.release(stage.prefix / "releases" / old, old, cli=False, host=False)
            write(stage.home / "tui" / old / "x", "")
        write(stage.prefix / "releases/notes/x", "")
        write(stage.prefix / "releases/.hidden/standalone.json", '{"kind":"poracode-standalone-runtime","version":"1.0.0"}')
        write(stage.home / "tui/2.0.0-nightly.7/x", "")
        for body in ("x", "[]", [{"tag_name": "v1.0.0"}, {"tag_name": 5}, {"tag_name": "2.0.0-nightly.9"}, {"tag_name": "v2.0.0-nightly.x"}]):
            write(stage.fixture / "files/nightly", body)
            stage.call("update", **env)
        write(stage.fixture / "files/nightly", [{"tag_name": "v2.0.0"}, {"tag_name": "v2.0.0-nightly.8"}, {"tag_name": "v2.0.0-nightly.9"}])
        stage.call("update", **env)
        published(stage, "2.0.0-nightly.8")
        stage.call("update", **env, PORACODE_TUI_CACHE_DIR=stage.home / "tui")
        stage.call("update", "--json", program=command, PORACODE_HOSTD_BIN=host)
        stage.call("version", program=command)
        return tree(stage.prefix), tree(stage.home / "tui"), stage.calls()

    suite.case("update-newest", newest)

    def named(stage):
        command = stage.install("1.4.0", target="custom-target")
        env = dict(program=command, PORACODE_HOSTD_BIN=stage.fake_host(stage.base / "host"))
        write(stage.fixture / "files/stable", {"tag_name": "v1.4.0"})
        for line in ([], ["--json"], ["1.4.0"], ["v1.4.0", "--json"], ["1.4"], ["1.4.0-"], ["v1.4.0-nightly.1"], ["--channel", "stable"], ["--channel=nightly"], ["01.4.0"], ["1.5.0", "--json"], ["1.5.0-rc.1"]):
            stage.call("update", *line, **env)
        for base in ("https://mirror.example/x///", "http://plain"):
            stage.call("update", "1.5.0", **env, PORACODE_RELEASE_BASE_URL=base)
        published(stage, "1.5.0", sums="nothing\n")
        stage.call("update", "1.5.0", **env)
        write(stage.fixture / "files/SHA256SUMS", b"\xff\xfe")
        stage.call("update", "1.5.0", **env)
        published(stage, "1.5.0", "custom-target")
        write(stage.fixture / "wrong-digest")
        stage.call("update", "1.5.0", **env)
        (stage.fixture / "wrong-digest").unlink()
        write(stage.fixture / "fail-runtime-download-stdio")
        stage.call("update", "1.5.0", **env)
        (stage.fixture / "fail-runtime-download-stdio").unlink()
        stage.call("update", "1.5.0", program=command, PORACODE_HOSTD_BIN="/missing")
        stage.call("update", "1.5.0", "--json", **env)
        stage.call("update", "1.5.0", "--json", **env)
        return tree(stage.prefix), stage.calls()

    suite.case("update-named", named)

    def rejected(stage):
        stage.install("1.0.0")
        env = dict(PORACODE_HOSTD_BIN=stage.fake_host(stage.base / "host"))
        line = ("update", "1.1.0", "--prefix", stage.prefix, "--json")
        stage.call("update")
        stage.call("update", "--prefix", stage.base / "missing")
        stage.call("update", "--prefix", stage.base)
        for options in (dict(cli=False, host=False), dict(host=False), dict(kind="other"), dict(version="9.9.9")):
            fixed = {k: v for k, v in options.items() if k in ("cli", "host")}
            folder = stage.release(stage.base / "build/1.1.0", "1.1.0", **fixed)
            write(folder / "standalone.json", {"formatVersion": 2, "kind": "poracode-standalone-runtime", "version": "1.1.0", "target": OWN, **{k: v for k, v in options.items() if k not in fixed}})
            import hashlib
            archive = stage.pack(folder, "x.tar.gz").read_bytes()
            name = f"poracode-1.1.0-{OWN}.tar.gz"
            write(stage.fixture / "files" / name, archive)
            write(stage.fixture / "files/SHA256SUMS", f"{hashlib.sha256(archive).hexdigest()}  {name}\n")
            stage.call(*line, **env)
            sp.run(["rm", "-rf", folder], check=True)
        published(stage, "1.1.0")
        for name in ("upgrade.lock", "legacy-install-migration.json", "upgrade-journal.json"):
            path = write(stage.prefix / name, "{}")
            stage.call(*line, **env)
            path.unlink()
        write(stage.prefix / "releases/1.1.0/stale", "x")
        stage.call(*line, **env)
        write(stage.prefix / "releases/1.1.0/standalone.json", "x")
        stage.call("update", "1.2.0", "--prefix", stage.prefix)
        (stage.prefix / "current").unlink()
        stage.call(*line, **env)
        return tree(stage.prefix)

    suite.case("update-rejected", rejected)

    def running(stage):
        command = stage.install("1.0.0")
        published(stage, "1.1.0")
        with stage.served(command):
            stage.call("update", "1.1.0", program=command)
            stage.wait_owner()
            stage.call("status", "--json", program=command)
            stage.seen = [tuple(str(part).replace(str(stage.owner()), "PID") for part in row) for row in stage.seen]
        return tree(stage.prefix), tree(stage.root)

    suite.case("update-running", running)

    def shared(stage):
        """A release from a package cache first installs itself into the shared prefix."""
        cache = stage.release(stage.base / "cache/node_modules/poracode", "1.2.0")
        command = cache / "bin/poracode"
        archive = published(stage, "1.2.0")
        env = dict(program=command, PORACODE_INSTALL_DIR=stage.prefix)
        # The installed release refuses this relay before it touches a service.
        line = ("up", "--relay-url", "wss://u:p@relay.example")
        stage.prefix.mkdir()
        write(stage.prefix / "foreign", "x")
        stage.call(*line, **env)
        (stage.prefix / "foreign").unlink()
        stage.call(*line, **env, PORACODE_SERVER_TARBALL=archive)
        stage.call(*line, **env, PORACODE_SERVER_TARBALL=archive, PORACODE_SERVER_TARBALL_SHA256="0" * 64)
        stage.call(*line, **env, PORACODE_SERVER_TARBALL=archive, PORACODE_SERVER_TARBALL_SHA256=digest(archive))
        stage.seen.append(tree(stage.prefix))
        stage.call(*line, **env)
        for version in ("1.1.9", "1.10.0", "1.10.0-nightly.1", "x"):
            write(cache / "standalone.json", {"kind": "poracode-standalone-runtime", "version": version, "target": OWN})
            write(cache / "package.json", {"version": version})
            if version == "1.10.0":
                stage.call(*line, **env)
                published(stage, version)
            stage.call(*line, **env)
        (stage.prefix / "current").unlink()
        stage.call(*line, **env)
        return tree(stage.prefix), stage.calls()

    suite.case("update-shared", shared)

    def installs(stage):
        cache = stage.release(stage.base / "cache/poracode", "1.2.0")
        published(stage, "1.2.0")
        stage.call("up", "--relay-url", "wss://u:p@relay.example", program=cache / "bin/poracode")
        return tree(stage.home)

    suite.case("update-shared", installs)


JOURNAL = {"formatVersion": 1, "releaseId": "candidate", "updatedAt": "2026-01-01T00:00:00Z", "detail": None, "backupPath": None, "expectedVersion": None, "expectedEntrypointSha256": None, "forwardOnlyMigration": False}
PHASES = ("staging", "staged", "draining", "drained", "backup-captured", "swapped", "candidate-started", "qualified", "complete", "failed", "recovery-required")


def upgrades(suite, broken=False):
    if WINDOWS:
        return

    def archive(stage, version="2.0.0", **options):
        return stage.pack(stage.release(stage.base / "build" / version, version, **options), version + ".tar.gz")

    def ending(stage):
        return tree(stage.prefix), tree(stage.root)

    def fresh(stage):
        command = stage.install()
        stage.call("upgrade", "--from", archive(stage), "--json", program=command)
        stage.wait_owner()
        return ending(stage)

    def empty(stage):
        stage.call("upgrade", "--from", archive(stage), "--prefix", stage.prefix)
        stage.wait_owner()
        return ending(stage)

    def settle(stage, old):
        """Wait for the host that follows `old`, and hide its number."""
        new = stage.wait_owner(old)
        stage.seen = [tuple(steady(str(part)).replace(str(old), "OLD").replace(str(new), "NEW") for part in row) for row in stage.seen]
        return ending(stage)

    def live(plan=None, fail=None, after=None, args=(), settings=None, keep=None):
        def replaces(stage):
            command = stage.install()
            write(stage.root / "state.sqlite", "database")
            if settings:
                write(stage.root / "settings.json", settings)
            source = archive(stage)
            with stage.served(command, *args):
                old = stage.owner()
                if plan:
                    write(stage.fixture / "upgrade-plan", plan)
                    write(stage.fixture / "previous", "/releases/1.0.0/")
                if fail:
                    write(stage.fixture / ("fail-" + fail))
                if keep:
                    write(stage.fixture / keep)
                stage.call("upgrade", "--from", source, "--json", program=command)
                for name in (*(["fail-" + fail] if fail else []), *([keep] if keep else [])):
                    (stage.fixture / name).unlink()
                if after:
                    after(stage, command, source)
                if stage.owner() in (None, old):
                    result = ending(stage), "unchanged" if stage.owner() else "stopped"
                    stage.seen = [tuple(steady(str(part)).replace(str(old), "OLD") for part in row) for row in stage.seen]
                else:
                    result = settle(stage, old), "replaced"
            return result
        return replaces

    backup_plan = {"schemaVersion": 84, "latestSchemaVersion": 85, "backupRequired": True}
    if not broken:
        suite.case("upgrade-fresh", fresh)
        suite.case("upgrade-fresh", empty)
        suite.case("upgrade-live", live())
        suite.case("upgrade-live", live(settings={"remoteAccess": {"host": "127.0.0.1", "port": 49200}}))
        suite.case("upgrade-live", live(args=("--port", "5")))
        suite.case("upgrade-backup", live(plan=backup_plan))
    def twice(stage):
        """The second upgrade replaces a host that the first one started. A live host without a database is refused."""
        command = stage.install()
        stage.call("upgrade", "--from", archive(stage), program=command)
        old = stage.wait_owner()
        source = archive(stage, "3.0.0")
        stage.call("upgrade", "--from", source, program=command)
        write(stage.root / "state.sqlite", "database")
        stage.call("upgrade", "--from", source, program=command)
        result = settle(stage, old)
        stage.call("version", program=command)
        return result

    if not broken:
        suite.case("upgrade-live", twice)
        return
    for verb in ("hello", "upgrade-plan", "upgrade-config", "upgrade-status", "host-stop"):
        suite.case("upgrade-refused", live(fail=verb))
    for plan in ({"schemaVersion": 86, "latestSchemaVersion": 85, "backupRequired": False}, {"schemaVersion": "x"}, "x"):
        suite.case("upgrade-refused", live(plan=plan))
    # The old host has stopped here, so it must come back.
    suite.case("upgrade-restart", live(plan=backup_plan, fail="upgrade-backup"))

    def resume(*line):
        def finish(stage, command, source):
            for args in line:
                stage.call("upgrade", *[str(source) if arg == "FROM" else arg for arg in args], "--json", "--prefix", stage.prefix)
        return finish

    suite.case("upgrade-resume", live(fail="upgrade-admit", after=resume(["--resume"], ["--abandon-journal", "--confirm"], ["--resume", "--confirm"], ["--resume", "--confirm"])))
    suite.case("upgrade-resume", live(plan=backup_plan, fail="upgrade-admit", after=resume(["--from", "FROM"], ["--resume", "--confirm", "--from", "FROM"])))


def interruptions(suite):
    upgrades(suite, True)


def archives(suite):
    if WINDOWS:
        return

    def sources(stage):
        import io
        import tarfile
        command = stage.install()
        line = ("upgrade", "--json", "--from")
        good = stage.release(stage.base / "good", "2.0.0")
        for change in ("host", "cli", "version", "mode", "launcher", "hello", "capability", "long version", "no version"):
            folder = stage.release(stage.base / change, "2.0.0", host=change != "host", cli=change != "cli")
            image = folder / "resources/hostd" / OWN / "poracode-hostd"
            if change == "version":
                write(folder / "package.json", {"version": "2\u0007"})
            if change == "mode":
                image.chmod(0o644)
            if change == "launcher":
                (folder / "bin/poracode").chmod(0o644)
            if change == "hello":
                script(image, "echo x")
            if change == "capability":
                script(image, "echo '{\"helper\":\"poracode-hostd\",\"helperVersion\":\"1\",\"capabilities\":[]}'")
            if change == "long version":
                write(folder / "package.json", {"version": "v" * 129})
            if change == "no version":
                (folder / "package.json").unlink()
                (folder / "standalone.json").unlink()
                write(stage.fixture / "fail-serve")
            if change in ("cli", "no version"):
                continue
            stage.call(*line, stage.pack(folder, change + ".tar.gz"), program=command)
        write(stage.base / "text.tar.gz", "x")
        for name in ("text.tar.gz", "missing.tar.gz", "good"):
            stage.call(*line, stage.base / name, program=command)

        def member(name, kind=tarfile.REGTYPE, link=""):
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
                info = tarfile.TarInfo(name)
                info.type, info.linkname = kind, link
                tar.addfile(info)
            return write(stage.base / "member.tar.gz", buffer.getvalue())
        for name, kind, link in (("../up", tarfile.REGTYPE, ""), ("/abs", tarfile.REGTYPE, ""), ("a/../../b", tarfile.REGTYPE, ""), ("C:x", tarfile.REGTYPE, ""), ("a\\b", tarfile.REGTYPE, ""), ("link", tarfile.SYMTYPE, "/etc/passwd"),
                                 ("hard", tarfile.LNKTYPE, "bin"), ("pipe", tarfile.FIFOTYPE, ""), ("./", tarfile.DIRTYPE, ""), ("lonely", tarfile.REGTYPE, "")):
            stage.call(*line, member(name, kind, link), program=command)
        for name in ("legacy-install-migration.json", "service-profile-migration.json", ".legacy-migration", "service-registration.json"):
            path = write(stage.prefix / name, "{}")
            stage.call(*line, stage.pack(good), program=command)
            path.unlink()
        write(stage.root / "state.sqlite-wal", "x")
        stage.call(*line, stage.pack(good), program=command)
        (stage.root / "state.sqlite-wal").unlink()
        for owner in ("x", {"formatVersion": 1, "pid": 1000000000}, {"formatVersion": 1, "pid": os.getpid(), "ownerGeneration": "g"}):
            write(stage.root / ".host-owner.json", owner)
            stage.call(*line, stage.pack(good), program=command)
        return tree(stage.prefix), tree(stage.root)

    suite.case("upgrade-archives", sources)


def journals(suite):
    if WINDOWS:
        return

    def recoveries(active):
        def phases(stage):
            stage.install("1.0.0")
            candidate = stage.release(stage.prefix / "releases/candidate", "2.0.0")
            hostd = candidate / "resources/hostd" / OWN / "poracode-hostd"
            source = stage.pack(candidate)
            stage.root.mkdir()
            path = stage.prefix / "upgrade-journal.json"
            if active:
                (stage.prefix / "current").unlink()
                (stage.prefix / "current").symlink_to("releases/candidate")
            write(stage.fixture / "fail-serve")
            for phase in PHASES:
                journal = {**JOURNAL, "phase": phase, "prefix": str(stage.prefix), "releaseDir": str(candidate), "previousTarget": str(stage.prefix / "releases/1.0.0"), "nativeProfileRoot": str(stage.root),
                           "nativeHostSha256": digest(hostd), "expectedVersion": "2.0.0", "expectedEntrypointSha256": digest(candidate / "bin/poracode")}
                for line in (["--resume"], ["--abandon-journal", "--confirm"], ["--from", source], *([["--resume", "--confirm"]] if phase in ("draining", "qualified", "staged") else [])):
                    write(path, journal)
                    # A new staging ends at the handshake, long before a host would have to start.
                    if "--from" in line:
                        write(stage.fixture / "fail-hello")
                    stage.call("upgrade", *line, "--prefix", stage.prefix, "--json")
                    (stage.fixture / "fail-hello").unlink(missing_ok=True)
                    stage.seen.append(steady(path.read_bytes()) if path.exists() else None)
                write(path, journal)
                stage.call("serve", program=stage.prefix / "current/bin/poracode")
            return tree(stage.prefix)
        return phases

    suite.case("journal-phases", recoveries(False))
    suite.case("journal-phases", recoveries(True))

    def damaged(stage):
        stage.install("1.0.0")
        stage.root.mkdir()
        path = stage.prefix / "upgrade-journal.json"
        good = {**JOURNAL, "phase": "staged", "prefix": str(stage.prefix), "releaseDir": str(stage.prefix / "releases/candidate"), "previousTarget": str(stage.prefix / "releases/1.0.0"), "nativeProfileRoot": str(stage.root)}
        changes = [{key: value} for key in good for value in (None, 7, "x", True)] + [{"releaseId": name, "releaseDir": str(stage.prefix / "releases" / name)} for name in ("..", ".", "a/b", "é", "", "ok-1_2.3")]
        for change in changes:
            write(path, {**good, **change})
            stage.call("upgrade", "--abandon-journal", "--confirm", "--prefix", stage.prefix)
            stage.seen.append(path.exists())
        for key in good:
            write(path, {k: v for k, v in good.items() if k != key})
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        for body in ("x", "[]", "", " " * 262145):
            write(path, body)
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
            stage.call("service", "status", "--prefix", stage.prefix)
        path.unlink()
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        path.symlink_to(stage.tool)
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        return tree(stage.prefix)

    suite.case("journal-records", damaged)

    def locks(stage):
        import socket
        stage.install("1.0.0")
        path = stage.prefix / "upgrade.lock"
        good = {"formatVersion": 1, "token": "t" * 16, "pid": 1000000000, "processIdentity": None, "hostname": socket.gethostname(), "acquiredAt": "x", "releaseId": "y"}
        rows = [{}, {"pid": os.getpid()}, {"pid": 0}, {"pid": 2147483648}, {"pid": "1"}, {"token": "short"}, {"token": 5}, {"processIdentity": "id"}, {"processIdentity": 5}, {"hostname": socket.gethostname().upper()},
                {"hostname": "other"}, {"hostname": ""}, {"acquiredAt": 5}, {"releaseId": None}, {"formatVersion": 2}, {"extra": 1}]
        for change in rows:
            write(path, {**good, **change})
            stage.call("upgrade", "--resume", "--prefix", stage.prefix)
            stage.seen.append((path.exists(), sorted(steady(p.name) for p in stage.prefix.iterdir())))
            path.unlink(missing_ok=True)
        write(path, {k: v for k, v in good.items() if k != "processIdentity"})
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        for body in ("", "{", "held", " " * 16385):
            write(path, body)
            stage.call("uninstall", "--yes", "--prefix", stage.prefix)
        path.unlink()
        path.mkdir()
        stage.call("uninstall", "--yes", "--prefix", stage.prefix)
        path.rmdir()
        stage.prefix.chmod(0o500)
        stage.call("uninstall", "--yes", "--prefix", stage.prefix)
        stage.call("upgrade", "--resume", "--prefix", stage.prefix)
        stage.prefix.chmod(0o755)

    suite.case("install-lock", locks)


def units(suite):
    """The systemd service and the launchd definition, on every POSIX system."""
    if WINDOWS:
        return
    import shutil

    from cli_lab import service_drivers

    def scripted(drivers, name, lines):
        rust, blood = drivers
        base = rust.parent / "machine"

        def exercise(driver):
            shutil.rmtree(base, ignore_errors=True)
            for folder in ("script", "profile", "prefix"):
                (base / folder).mkdir(parents=True)
            text = "".join("\t".join(map(str, line)) + "\n" for line in lines(base))
            shown = []
            # A step can also be a change of the files between two parts of the script.
            for part in text.split("change\t"):
                change, _, rest = part.partition("\n") if shown else ("", "", part)
                if change:
                    eval(compile(change, "change", "eval"), {"base": base, "write": write, "json": json})
                done = sp.run([driver], input=rest.encode(), capture_output=True, env={**os.environ, "CLI_SCRIPT": str(base / "script")}, timeout=30)
                require(done.returncode == 0, f"driver failed: {done.stderr.decode()[-2000:]}")
                shown.append(done.stdout.decode())
            return shown, tree(base / "profile"), tree(base / "units"), tree(base / "prefix")
        left, right = exercise(rust), exercise(blood)
        if left != right:
            raise AssertionError(f"{name} differs at {difference(left, right)}")
        suite.pair.record(name, len(lines(base)))

    with service_drivers() as drivers:
        def unit(base, root="profile", executable="prefix/current/bin/poracode"):
            return ("unit", base / root, base / executable, base / "units")

        def loaded(base, *, additions="", reload="no", fragment=None):
            import hashlib
            name = "poracode-" + hashlib.sha256(str(base / "profile").encode()).hexdigest()[:32]
            return f"FragmentPath={base / 'units' / name if fragment is None else fragment}{'.service' if fragment is None else ''}|DropInPaths={additions}|NeedDaemonReload={reload}|"

        idle, busy = "ActiveState=inactive|MainPID=0", "ActiveState=active|MainPID=77|"

        def lifecycle(base):
            return [unit(base), ("start",), ("install",), ("reply", "loaded", loaded(base)), ("reply", "state", idle), ("install",), ("start",), ("uninstall", "no"), ("reply", "state", busy), ("uninstall", "yes"),
                    ("owner", 5, "yes"), ("owner", 5, "no"), ("restart", 5, "no"), ("restart", 5, "yes"), ("reply", "state", idle), ("owner", 5, "yes"), ("restart", 5, "yes"), ("reply", "disable", "!systemctl failed: x"),
                    ("uninstall", "yes"), ("reply", "disable", ""), ("uninstall", "yes"), ("uninstall", "yes"), ("install",)]

        scripted(drivers, "systemd-lifecycle", lifecycle)

        def answers(base):
            own = loaded(base)
            lines = [unit(base), ("reply", "loaded", own), ("reply", "state", idle), ("install",)]
            for reply in ("", "x", own + "FragmentPath=/x", own.replace("DropInPaths=|", ""), loaded(base, reload="maybe"), loaded(base, reload="yes"), loaded(base, additions="/etc/x.conf"), loaded(base, fragment=""),
                          loaded(base, fragment="", reload="yes"), loaded(base, fragment="/other"), "!systemctl timed out", own + "|"):
                lines += [("reply", "loaded", reply), ("start",), ("install",), ("uninstall", "yes")] if reply != "" else [("reply", "loaded", "x"), ("start",)]
            lines += [("reply", "loaded", own)]
            for state in ("x", "ActiveState=active", "MainPID=3", "ActiveState=|MainPID=0", "ActiveState=active|MainPID=x", "ActiveState=active|MainPID=-1", "ActiveState=active|MainPID=0", "ActiveState=failed|MainPID=9",
                          "ActiveState=active|MainPID=3|ActiveState=active", "MainPID=3|ActiveState=active", "ActiveState=active|MainPID=3|Other=1"):
                lines += [("reply", "state", state), ("owner", 3, "yes"), ("uninstall", "yes")]
            return [*lines, ("reply", "loaded", loaded(base, reload="yes"), own), ("reply", "state", idle), ("install",), ("reply", "enable", "!denied"), ("install",)]

        scripted(drivers, "systemd-answers", answers)

        def custody(base):
            record, first = base / "profile/.native-service-v1.json", [unit(base), ("reply", "loaded", loaded(base)), ("reply", "state", idle)]
            lines = [*first, ("install",)]
            for change in ("write(base / 'profile/.native-service-v1.json', '{}')", "next((base / 'units').iterdir()).write_text('foreign')", "(base / 'profile/.native-service-v1.json').unlink()",
                           "next((base / 'units').iterdir()).unlink()"):
                lines += [("change", change), *first, ("start",), ("install",), ("uninstall", "yes")]
            require(record.parent.is_dir(), "missing profile")
            return lines

        scripted(drivers, "systemd-custody", custody)

        def names(base):
            lines = []
            for root, executable in (("profile", 'a "quoted" $HOME 100% \\ path'), ("missing", "x"), ("pro\u0001file", "x"), ("profile", "tab\u007f"), ("profile/../profile", "x"), ("\u00fc \u4e2d", "x")):
                lines += [("unit", base / root, base / executable, base / "units"), ("install",)]
            return [*lines, ("unit", "relative", "/x", base / "units"), ("install",), ("unit", base / "profile", "relative", base / "units"), ("install",)]

        scripted(drivers, "systemd-names", names)

        def roots(base):
            marker = "write(base / 'prefix/.native-service-profile-v1.json', json.dumps(str(base / 'profile')), 0o600)"
            return [unit(base), ("root", base / "prefix"), ("install",), ("change", marker), unit(base), ("root", base / "prefix"), ("root", base), ("change", "(base / 'prefix/.native-service-profile-v1.json').chmod(0o666)"), ("root", base / "prefix")]

        scripted(drivers, "systemd-roots", roots)

        def jobs(base):
            nonce, exe, home = "a" * 48, "/Users/alice/prefix/current/bin/poracode", "/Users/alice"
            rows = [("/Users/alice/profile.host-v1", exe, home, 501, nonce), ("/Users/alice/profile", exe, home, 501, nonce), ("/Users/a&b/<p>.host-v1", "/Users/a&b/x/current/bin/poracode", "/Users/a&b", 4294967295, "0123456789abcdef" * 3),
                    ("/Users/\u00fc \"q\"/p\\x.host-v1", exe, home, 501, nonce), *((root, exe, home, 501, nonce) for root in ("/", "/.host-v1", "/a/", "/a/..", "/a/.", "relative", "/a/b.host-v1/")),
                    ("/a/b", "/x", home, 501, nonce), ("/a/b", "/x/y/z", home, 501, nonce), ("/a/b", exe, "/h\u0001", 501, nonce), ("/a/b\ufffe", exe, home, 501, nonce), ("/a/b", exe, home, 0, nonce),
                    ("/a/b", exe, home, 501, "A" * 48), ("/a/b", exe, home, 501, "a" * 47)]
            lines = [("job", *row) for row in rows]
            job = {"label": "poracode-f60ac81a27ac84321bb1ae079c25c974", "program": "/usr/bin/env", "arguments": ["/usr/bin/env", "-i", "-C", "/Users/alice/prefix", "HOME=/Users/alice",
                   "PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin", "PORACODE_BASE_DIR=/Users/alice/profile", "PORACODE_SERVICE_REGISTRATION_NONCE=" + nonce, exe, "serve", "--root",
                   "/Users/alice/profile.host-v1"], "pid": 0, "lastExitStatus": 0, "onDemand": True, "session": "Aqua"}
            answers = [{"version": 1, "job": None}, {"version": 2, "job": None}, {"version": 1}, {"job": None}, {"version": 1, "job": None, "x": 1}, [1, None], {"version": 1.0, "job": None}, {"version": -1, "job": None}, 5, None]
            answers += [{"version": 1, "job": {**job, **change}} for change in ({}, {"pid": 77}, {"pid": 4294967295}, {"pid": 4294967296}, {"pid": -1}, {"pid": "7"}, {"label": "x"}, {"program": "/bin/sh"}, {"arguments": []},
                        {"arguments": [*job["arguments"], "x"]}, {"arguments": [1]}, {"arguments": "x"}, {"onDemand": False}, {"onDemand": None}, {"session": "Background"}, {"session": None}, {"lastExitStatus": -9}, {"lastExitStatus": "0"},
                        {"lastExitStatus": 1.5}, {"extra": 1})]
            answers += [{"version": 1, "job": {k: v for k, v in job.items() if k != key}} for key in job] + [{"version": 2, "job": job}, {"version": 1, "job": list(job.values())}, {"version": 1, "job": {}}]
            return [*lines, lines[0], *(("loaded", json.dumps(answer)) for answer in answers)]

        scripted(drivers, "launchd-jobs", jobs)


# Behavior that no command shows: a failure between two writes, a race for a
# lock, a scheduler that loses its answer. The unmodified Rust unit test and the
# Blood test of the same scenario must both pass on this system.
PAIRS = {
    "the end of a process is observed and its lock is taken over": {
        "": ["install_lock_recovers_after_holder_exit", "the_parent_of_a_child_process_is_this_process"],
        "darwin": ["waits_for_owned_process_exit_and_rejects_timeout"],
        "linux": ["retirement_requires_process_exit", "retirement_wait_survives_an_unrelated_signal"],
        "windows": ["retirement_requires_process_exit", "windows_pid_probe_observes_process_exit"]},
    "a prefix has one lock and only a dead holder loses it": {
        "": ["install_lock_excludes_competitors_and_preserves_a_replacement", "stale_reclamation_restores_a_racing_live_successor"]},
    "a failed write never changes what the journal says": {
        "": ["failed_journal_replace_preserves_the_previous_checkpoint", "interrupted_journal_writes_never_override_the_checkpoint",
             "directory_sync_failure_preserves_the_replaced_checkpoint"]},
    "the journal is replaced at once and only under the lock": {"": ["upgrade_journal_is_atomic_and_compatible_with_shared_schema"]},
    "the current link moves whole and comes back": {"": ["restore_only_repairs_a_missing_link_to_a_verified_previous_release"]},
    "the previous host returns only with unchanged evidence": {
        "": ["pre_swap_recovery_requires_unchanged_stopped_owner_build_journal_and_schema", "recovery_refuses_replaced_journal_or_changed_release"]},
    "the build of a direct launch is its own folder without a digest": {"": ["direct_build_requires_the_verified_helper_directory_and_no_claimed_digest"]},
    "a changed host is refused before it runs": {"": ["recovery_checks_host_digest_before_invoking_staged_binary"]},
    "a new owner is seen when its record appears": {"": ["owner_watch_observes_atomic_publication_and_removal"]},
    "only the image of the selected release counts as its host": {
        "darwin": ["rejects_unrelated_or_invalid_processes", "running_image_must_match_the_selected_release"], "windows": ["running_image_must_match_the_selected_release"]},
    "programs are bounded in time and output": {"linux": ["systemctl_transport_bounds_process_time_and_output"]},
    "the login agent has the identity of the Node installer": {"darwin": ["rejects_invalid_labels", "node_identity_and_plist_arguments", "rejects_invalid_account_nonce_and_paths"]},
    "a loaded job must match in every detail": {"darwin": ["loaded_requires_exact_identity"]},
    "a login agent is installed, started and removed with full custody": {
        "darwin": ["install_is_separate_from_start_and_uninstall_refuses_a_live_job", "foreign_loaded_job_modified_plist_and_lost_lock_prevent_effects"]},
    "POSIX paths split and compare by components": {"": ["strip_windows_verbatim_prefix_handles_drive_and_unc_paths"]},
    "Windows paths keep drives, shares and verbatim prefixes": {"windows": ["strip_windows_verbatim_prefix_handles_drive_and_unc_paths"]},
    "staged programs are held and the launcher is installed once": {"windows": ["staged_images_are_pinned_and_launcher_is_installed_once"]},
    "an installed Blood launcher stays selected and a damaged one never is": {"windows": ["an_installed_blood_launcher_stays_selected_and_a_damaged_one_never_is"]},
    "an interrupted installation recovers only with matching ownership": {"windows": ["interrupted_service_files_recover_only_with_matching_ownership"]},
    "an upgrade rebinds only the exact inactive task": {"windows": ["scheduled_upgrade_only_rebinds_the_exact_inactive_task_and_recovers_partial_replacement"]},
    "an upgrade continues after each failure without a second replacement": {"windows": ["scheduled_upgrade_retries_controller_failures_without_duplicate_replacement"]},
    "records are bounded and have one name": {"windows": ["records_are_bounded_and_reject_hardlinks"]},
    "PowerShell answers through UTF-8 with a byte order mark": {"windows": ["static_transport_fixture_accepts_utf8_and_bom"]},
    "an interrupted junction switch is repaired from its journal": {"windows": ["interrupted_junction_requires_both_verified_links_before_repair"]},
    "a junction switch keeps releases under any name": {"windows": ["junction_switch_preserves_releases_and_literal_paths"]},
    "a retired prefix loses its dangling junction only": {"windows": ["remove_retired_junctions_clears_dangling_current_junction_without_touching_releases"]},
    "a background program gets no console": {"windows": ["background_host_command_does_not_create_a_console", "background_host_console_child"]},
}


def internals(suite):
    import re
    from pathlib import Path

    from build import compiler, compiler_env
    from cli_lab import disposable
    from lab import RUST, SYSTEM

    source = (ROOT / "poracode-cli/windows_task.blood").read_text(encoding="utf-8")
    copy = source.split('r##"', 1)[1].rsplit('"##', 1)[0]
    identical("the task script", (NATIVE / "poracode-cli/src/windows_task.ps1").read_text(encoding="utf-8"), copy)
    suite.pair.record("task-script")
    triple = RUST.parent.name if RUST.parent.name.count("-") > 1 else None
    # A build of this crate alone has dependencies with fewer features. Keep them away from the reference.
    env = {**os.environ, "CARGO_TARGET_DIR": str((RUST.parents[1] if triple else RUST.parent) / "cli-unit-tests")}
    env.pop("CARGO_BUILD_BUILD_DIR", None)
    rust = sp.run(["cargo", "test", "--locked", "--profile", RUST.name, *(["--target", triple] if triple else []), "-p", "poracode-cli", "--lib"], cwd=NATIVE, env=env, capture_output=True, text=True, encoding="utf-8")
    require(rust.returncode == 0, "Rust unit tests failed: " + (rust.stdout + rust.stderr)[-3000:])
    with disposable(None if WINDOWS else "/tmp", "bh-tests-") as folder:
        blood = sp.run([compiler(), "test", "--guard", "poracode-cli"], cwd=ROOT, env=compiler_env(Path(folder).resolve(), fresh=False), capture_output=True, text=True, encoding="utf-8")
    require(blood.returncode == 0, "Blood unit tests failed: " + (blood.stdout + blood.stderr)[-3000:])
    passed = {name.rsplit("::", 1)[-1] for name in re.findall(r"^test (\S+) \.\.\. ok$", rust.stdout, re.M)}
    # Every test that ran passed. Only the ones for other systems are named as skipped.
    skipped = set(re.findall(r"^skipped poracode_cli\.(.*): target os mismatch", blood.stdout, re.M))
    declared = {name for path in (ROOT / "poracode-cli").glob("*_tests.blood") for name in re.findall(r'^test "(.*)"', path.read_text(encoding="utf-8"), re.M)}
    count = re.search(r"picked=(\d+) executed=(\d+) passed=(\d+) failed=0 skipped=(\d+)", blood.stdout)
    require(count and count[1] == count[2] == count[3] and int(count[3]) == len(declared - skipped) and int(count[4]) == len(skipped), "unexpected set of Blood tests")
    for title, systems in PAIRS.items():
        for name in (*systems.get("", ()), *systems.get(SYSTEM, ())):
            require(name in passed and title in declared - skipped, f"{name} has no counterpart that passed")
            suite.pair.record("unit." + name)


def benchmark(binary, root, env):
    """Commands that a person or a script runs: a status, the end of a large log and a backup with digests."""
    import shutil
    profile = root / "profile.host-v1"
    env = {**env, "PORACODE_BASE_DIR": str(root / "profile")}
    write(profile / ".host-fencing-epoch", "7\n")
    write(profile / ".host-owner.json", {"formatVersion": 1, "pid": os.getpid(), "fencingEpoch": 7, "ownerGeneration": "g", "url": "http://127.0.0.1:1/"})
    write(profile / "logs/server.log", "".join(f"2026-01-01T00:00:00.000Z line {i} of a server log\n" for i in range(100000)))
    write(profile / "state.sqlite", bytes(range(256)) * 32768)
    lines = (["status", "--json"], ["logs", "--lines", "500"], ["backup", "--allow-live", "--json", "--out", root / "copy"])
    rounds, spent = 12, 0
    for _ in range(rounds):
        for line in lines:
            start = time.perf_counter_ns()
            done = sp.run([binary, *line], env=env, cwd=root, capture_output=True, timeout=30)
            spent += time.perf_counter_ns() - start
            require(done.returncode == 0 and done.stdout, f"{line[0]} failed: {done.stderr!r}")
        shutil.rmtree(root / "copy")
    return "commands_per_s", rounds * len(lines) * 1e9 / spent


GROUPS = (internals, units, arguments, status, service, backup, logs, doctor, serve, backends, fallbacks, server_cli, requests, up, uninstall, update, upgrades, interruptions, archives, journals)


def run(pair, only=()):
    from concurrent.futures import ThreadPoolExecutor

    from lab import join
    require(pair.identity["helper"] == "poracode-cli", "unexpected helper")

    def measured(group):
        started = time.monotonic()
        with laboratory(pair) as lab:
            group(Suite(pair, lab))
        print(f"poracode-cli: {group.__name__} in {time.monotonic() - started:.1f} s", flush=True)

    # Each group has machines of its own. The programs mostly wait.
    with ThreadPoolExecutor(max_workers=4) as pool:
        jobs = [pool.submit(measured, group) for group in GROUPS if not only or group.__name__ in only]
    join("poracode-cli", jobs)


def main():
    """The comparison alone, for a system that has only the two programs."""
    import argparse

    from lab import BIN, RUST, executable
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("groups", nargs="*", metavar="GROUP", help="run only these: " + " ".join(g.__name__ for g in GROUPS))
    args = parser.parse_args()
    unknown = set(args.groups) - {g.__name__ for g in GROUPS}
    if unknown:
        parser.error(f"unknown group {min(unknown)}")
    pair = Pair("poracode-cli", alone=not executable(RUST, "hostd").is_file())
    pair.hello()
    run(pair, args.groups)
    print(f"poracode-cli: {sum(pair.cases.values())} differential comparisons across {len(pair.cases)} cases")


if __name__ == "__main__":
    main()
