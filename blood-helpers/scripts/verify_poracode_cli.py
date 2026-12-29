"""Compare every command of the CLI: its text, its exit codes and the files and programs that it touches."""
from __future__ import annotations

import json
import os
import random
import signal
import subprocess as sp
import time

from cli_lab import EXT, OWN, SHARED, difference, laboratory, script, steady, tree, write
import verify_admin_cli
from cli_units import internals, units
from cli_upgrades import archives, interruptions, journals, update, upgrades
from lab import SYSTEM, WINDOWS, Pair, digest, require

HOSTD = "PORACODE_HOSTD_BIN"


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


def arguments(suite):
    fixed = [[], ["--hello"], ["--hello", "extra"], ["--version"], ["--version", "--json"], ["--help"], ["-h"], ["help"], ["help", "x"], ["version"], ["version", "--json"], ["--Hello"], ["tui"], ["activate"],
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
            "wss://999999999999", "wss://4294967295", "wss://4294967296", "wss://09", "wss://a.09", "wss://.", "wss://a..b", "1wss://x", "wss//x", "wss://a|b", "wss://a^b", "mailto:x", "wss://a_b", "wss://a!b", "wss://xn--", "wss://xn--a", "wss://xn--Ü", "wss://xn--%C3%BC.x", "wss://xn--1ug", "wss://a.xn--bcher-kva"]

    def relay_urls(stage):
        for url in urls:
            stage.call("up", "--no-service", "--relay-url", url)
        return tree(stage.root)

    suite.case("relay-url", relay_urls)
    if WINDOWS:
        return

    def undecodable(stage):
        """The messages differ on purpose. Neither program may go on with another text."""
        for line in (["status", "--root", b"q\xff"], ["up", "--no-service", "--host", b"\xff"], [b"\xff"]):
            done = sp.run([stage.tool, *line], env=stage.env, cwd=stage.base, capture_output=True, timeout=60)
            stage.seen.append((repr(line), done.returncode, done.stdout))
        # Only a command that uses a variable refuses it. Rust goes on with such a path, so only the choice is compared.
        bad = {**{k.encode(): v.encode() for k, v in stage.env.items()}}
        host = stage.fake_host(stage.base / "resources/hostd" / OWN / "poracode-hostd")
        for line, change in ((["--version"], {b"HOME": b"\xff", b"USERPROFILE": b"\xff"}), (["status"], {b"HOME": b"\xff"}), (["pair"], {b"PORACODE_HOSTD_BIN": b"/q\xff"})):
            done = sp.run([stage.tool, *line], env={**bad, **change}, cwd=stage.base, capture_output=True, timeout=60)
            stage.seen.append((repr(line), done.returncode == 0, done.stdout))
        return tree(stage.root), host.is_file()

    suite.case("undecodable-arguments", undecodable)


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
        platform = [k for k in own if k not in (("definition",) if SYSTEM == "darwin" else ("uid", "nonce"))]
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
            write(stage.root / name, name.encode() * 40000)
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
                until("�".encode())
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
    def matrix(rows, place):
        def options(stage):
            host = stage.shown_host()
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
        host = stage.shown_host()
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
    if WINDOWS:
        return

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
                    try:
                        deadline = time.monotonic() + 10
                        while not (stage.fixture / "up").exists() and time.monotonic() < deadline:
                            time.sleep(0.005)
                        # A signal that comes before the CLI knows its child is lost, so repeat it.
                        while child.poll() is None and time.monotonic() < deadline:
                            child.send_signal(number)
                            time.sleep(0.25)
                        require(child.poll() is not None, f"{command} did not end after SIG{name}")
                    finally:
                        # Leaving the block waits without a limit.
                        child.kill()
                    stage.seen.append((command, name, child.returncode, child.stdout.read(), child.stderr.read(), (stage.fixture / "got").read_text()))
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

    def choices(change=None, after=None):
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
    """Commands that both programs hand to the server CLI. `administration` covers the ones that Blood has itself."""
    if WINDOWS:
        return
    node = "if [ \"$1\" = --version ]; then REPLY; fi; echo \"app=$PORACODE_APP_VERSION base=$PORACODE_BASE_DIR\"; for a in \"$@\"; do printf '%s\\n' \"$a\"; done; cat; exit 6"

    def nodes(stage):
        command = stage.install("9.8.7")
        stage.call("activate", "x", program=command)
        write(stage.prefix / "current/lib/server.cjs", "")
        package = stage.prefix / "current/package.json"
        for reply in ("echo v26.13.0; exit 0", "echo 26.13.0-x; exit 0", "echo v26.12.9; exit 0", "echo v27.0.0; exit 0", "echo nightly; exit 0", "exit 1", "printf 'v26.13.0\\377'; exit 0", "echo vv30.1.2.3; exit 0"):
            path = script(stage.base / "node", node.replace("REPLY", reply))
            for engines in ({"node": ">=26.13.0"}, {"node": "26"}, None):
                write(package, {"version": "9.8.7", **({"engines": engines} if engines else {})})
                stage.call("activate", "hello", program=command, PORACODE_NODE_PATH=path)
        path = script(stage.base / "node", node.replace("REPLY", "echo v99.0.0; exit 0"))
        for line in (["tui", "a b", ""], ["backup", "--to"], ["logs", "--bogus"], ["up", "--bogus"], ["serve", "--bogus"], ["service"], ["--hello", "--bogus"], ["completion", "bash"], [], ["é"]):
            stage.call(*line, program=command, PORACODE_NODE_PATH=path, data=b"typed")
        stage.call("activate", program=command, PORACODE_NODE_PATH=path, PORACODE_APP_VERSION="given")
        stage.call("activate", program=command, PORACODE_NODE_PATH="missing-node")
        stage.call("activate", program=command, PATH=str(stage.base))
        script(stage.base / "bin/node", node.replace("REPLY", "echo v99.0.0; exit 0"))
        stage.call("activate", program=command, PATH=f"{stage.base / 'bin'}:/usr/bin:/bin")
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


def administration(suite):
    """The commands for the running host, against the recorded answers of the server CLI in Node."""
    suite.pair.record("administration", verify_admin_cli.compare(suite.pair.blood, jobs=4))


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
        # Windows removes a program that runs only after its end. PowerShell does it, and may leave a folder of its own.
        # Its script waits up to 30 seconds for the program and another 30 for the folder.
        deadline = time.monotonic() + 90
        while WINDOWS and any(p.name.startswith(".poracode-uninstall-") for p in stage.base.iterdir()) and time.monotonic() < deadline:
            time.sleep(0.1)
        return tree(stage.base / "prefix"), tree(bin_dir), sorted(steady(p.name) for p in stage.base.iterdir() if p.name != "Microsoft")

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


GROUPS = (internals, units, arguments, status, service, backup, logs, doctor, serve, backends, fallbacks, server_cli, requests, administration, up, uninstall, update, upgrades, interruptions, archives, journals)


def measured(name, alone):
    """One group in a process of its own. Threads would share their open files with every
    program that starts, and Linux refuses to start a file that is still open for writing."""
    import faulthandler
    # A group takes less than a minute. Show where one hangs instead of waiting for the job to end.
    faulthandler.dump_traceback_later(600, exit=True)
    started = time.monotonic()
    pair = Pair("poracode-cli", alone)
    with laboratory(pair) as lab:
        next(group for group in GROUPS if group.__name__ == name)(Suite(pair, lab))
    faulthandler.cancel_dump_traceback_later()
    return pair.cases, time.monotonic() - started


def run(pair, only=()):
    import multiprocessing
    from concurrent.futures import ProcessPoolExecutor, as_completed

    from lab import join
    require(pair.identity["helper"] == "poracode-cli", "unexpected helper")
    # The programs mostly wait.
    with ProcessPoolExecutor(max_workers=4, mp_context=multiprocessing.get_context("spawn")) as pool:
        jobs = {pool.submit(measured, group.__name__, pair.alone): group.__name__ for group in GROUPS if not only or group.__name__ in only}
        for job in as_completed(jobs):
            if job.exception():
                print(f"poracode-cli: {jobs[job]} FAILED: {str(job.exception())[:6000]}", flush=True)
                continue
            cases, seconds = job.result()
            for name, count in cases.items():
                pair.record(name, count)
            print(f"poracode-cli: {jobs[job]} in {seconds:.1f} s", flush=True)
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
