"""Protocol v6, the independent exec-v1 command lane and isolated Git fixtures."""
from __future__ import annotations

import contextlib
import json
import os
import shutil
import subprocess as sp
import sys
import time
from pathlib import Path

from lab import (SYSTEM, WINDOWS, alive, compact, finish_input, git_sandbox,
                 helper_pid, identical, line, require, running, sandbox, write_all)


def git(path, env, *args, data=b"", ok=True):
    with running(["git", *args], path, env) as child:
        stdout, stderr = child.communicate(input=data, timeout=20)
        if ok:
            require(child.returncode == 0, f"fixture git {args[0]} failed: {stderr[:320]!r}")
        return stdout


def repo_at(path, env):
    path.mkdir()
    git(path, env, "init", "-q", "-b", "main")
    git(path, env, "config", "user.name", "Fixture")
    git(path, env, "config", "user.email", "fixture@example.test")
    git(path, env, "config", "core.autocrlf", "false")
    (path / "base.txt").write_bytes(b"before\nsecond\n")
    (path / "rename.txt").write_bytes(b"old\n")
    (path / "binary.dat").write_bytes(b"\0a")
    (path / ".gitignore").write_text("*.ignore\nignored/\n", encoding="utf-8")
    git(path, env, "add", "-A")
    git(path, env, "commit", "-qm", "base")


@contextlib.contextmanager
def repo():
    with git_sandbox() as (root, env):
        env.update(GIT_AUTHOR_DATE="2025-01-02T03:04:05Z", GIT_COMMITTER_DATE="2025-01-02T03:04:05Z")
        path = root / "repo spaced"
        repo_at(path, env)
        yield root, env, path


def send(child, obj):
    write_all(child.stdin, compact(obj) + b"\n")


def finish(child, expected=0):
    out, err = finish_input(child, timeout=10)
    require(child.returncode == expected and not out and not err,
            f"unexpected daemon exit {child.returncode} {out[:120]!r} {err[:160]!r}")


def exchange(child, obj):
    send(child, obj)
    response = line(child.stdout, timeout=20)
    if not response:
        err = child.stderr.read(700) if child.poll() is not None else b""
        raise AssertionError(f"helper stopped at {obj['kind']}: {err!r}")
    reply = json.loads(response)
    identical("correlation", obj["id"], reply["id"])
    return reply


def batch(binary, mode, root, env, rows, status=0):
    data = b"".join((item if isinstance(item, bytes) else compact(item)) + b"\n" for item in rows)
    with running([binary, mode], root, env) as child:
        out, err = child.communicate(input=data, timeout=45)
        require(child.returncode == status, f"{mode}: expected {status}, got {child.returncode}: {err[:300]!r}")
        require(not out or out.endswith(b"\n"), "unterminated JSON reply")
        replies = [json.loads(row) for row in out.splitlines()]
        return sorted(replies, key=lambda row: row["id"]), err


def exec_cmd(uid, env, command, *args, **fields):
    return dict(id=uid, kind="exec", command=str(command), args=list(args), env=env,
                maxBuffer=16777216, timeout=10000) | fields


def commands(binary):
    with git_sandbox() as (root, env):
        def python(uid, source, **kw):
            return exec_cmd(uid, env, sys.executable, "-c", source, **kw)
        data = "猫🦊\n" * 32768
        rows = [exec_cmd(1, env, "git", "--version"),
                exec_cmd(2, env, "git", "hash-object", "--stdin", input="body\n"),
                python(3, "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())", input=data),
                python(4, "import sys; sys.stderr.buffer.write(b'bad\\n'); sys.exit(7)"),
                python(5, "import sys; sys.stdout.buffer.write(b'x\\xffy')"),
                python(6, "import sys; sys.stderr.buffer.write(('x'+'🐈'*1300).encode()); sys.exit(3)"),
                exec_cmd(7, dict(ONLY="present", DROP=None), sys.executable, "-c",
                         "import os; print(os.getenv('ONLY'),os.getenv('DROP'),os.getenv('HOME'))"),
                python(8, "import sys; sys.stdout.buffer.write(b'x'*100000)", maxBuffer=24),
                python(9, "import sys; sys.stderr.buffer.write(b'y'*100000)", maxBuffer=12),
                python(10, "import time; time.sleep(20)", timeout=90),
                exec_cmd(11, env, "no-such-bh-command-1234567"),
                exec_cmd(12, env, "git", "x\0y"), exec_cmd(13, env, "bad\0command"),
                exec_cmd(14, env, "git", "status", cwd="a\0b"), exec_cmd(15, {"A": "a\0b"}, "git"),
                dict(id=16, kind="no-such-kind"), b'{"id":17,', dict(id=18, kind="exec", args=[None]),
                dict(id=19, kind="exec", command="git", args=["--version"], maxBuffer=200)]
        if not WINDOWS:
            rows.extend([exec_cmd(20, env, "/bin/sh", "-c", "kill -INT $$"),
                         exec_cmd(21, env, "/bin/echo", "hello", maxBuffer=0),
                         exec_cmd(22, {"PATH": "/no-directory"}, "git", "--version")])
        replies, err = batch(binary, "--exec-v1", root, env, rows)
        require(len(replies) == len(rows) and not err, f"lost exec responses: {len(replies)}")
        identical("large duplex input", data, replies[2]["stdout"])
        require(replies[5]["message"].endswith("... (truncated)") and len(replies[5]["stderr"]) == 1301,
                "stderr preview truncation")
        require(replies[9].get("killed"), "timeout did not retire command")
        return replies


def refused(binary):
    """The privacy settings of macOS refuse with EPERM. A missing permission bit is EACCES."""
    with git_sandbox() as (root, env):
        path = root / "repo"
        repo_at(path, env)
        locked = path / "locked"
        locked.mkdir()
        profile = ('(version 1)(allow default)(deny process-exec (literal "/usr/bin/true"))'
                   f'(deny file-read* (subpath "{locked}"))')
        rows = {"--exec-v1": [exec_cmd(1, env, "/usr/bin/true")],
                "--serve-v3": [req("listTree", 2, rootPath=str(path), directoryPath="locked"),
                               req("listTree", 3, rootPath=str(locked)),
                               req("browseHostDirectory", 4, rootPath=str(locked))]}
        replies = []
        for mode, requests in rows.items():
            with running(["/usr/bin/sandbox-exec", "-p", profile, binary, mode], root, env) as child:
                replies += [exchange(child, row) for row in requests]
                finish(child)
        require(replies[0].get("code") == "EACCES" and
                all("(os error 1)" in (r.get("message") or r.get("error")) for r in replies), "nothing was refused")
        return replies


def cancel(binary):
    with git_sandbox() as (root, env), running([binary, "--exec-v1"], root, env) as child:
        send(child, exec_cmd(90, env, sys.executable, "-c", "import time; time.sleep(30)"))
        send(child, {"id": 90, "kind": "cancel"})
        reply = json.loads(line(child.stdout))
        require(reply["killed"] and reply["signal"] == "SIGTERM", "cancel failed")
        second = exchange(child, exec_cmd(91, env, "git", "--version"))
        require(second["ok"], "cancel stopped the helper")
        finish(child)
        return reply, second


def long_lines(binary):
    with git_sandbox() as (root, env):
        large = b'{"id":42,"kind":"exec","input":"' + b"x" * 16777216 + b'"}'
        rows, err = batch(binary, "--exec-v1", root, env, [large, exec_cmd(43, env, "git", "--version")])
        identical("drained request", [42, 43], [r["id"] for r in rows])
        require(not rows[0]["ok"] and rows[1]["ok"] and b"drained" in err, "oversize recovery")
        return rows, err


def workflow(binary):
    with repo() as (root, env, path), running([binary, "--exec-v1"], root, env) as child:
        events = []
        def cmd(*args, cwd=path, input=None):
            req = exec_cmd(len(events) + 1, env, "git", *args, cwd=str(cwd))
            if input is not None:
                req["input"] = input
            reply = exchange(child, req)
            require(reply["ok"], f"git {args[0]}: {reply.get('message')}")
            events.append(reply["stdout"].replace(str(root), "<fixture>").replace(root.as_posix(), "<fixture>"))
            return reply["stdout"]
        cmd("status", "--porcelain=v2", "--branch")
        (path / "base.txt").write_bytes(b"after\nsecond\nthird\n")
        (path / "binary.dat").write_bytes(b"\0b\0c")
        (path / "漢字 🦊.txt").write_bytes(b"untracked\n")
        cmd("mv", "rename.txt", "moved name.txt")
        cmd("diff", "--", "base.txt")
        cmd("diff", "--numstat", "--", "base.txt", "binary.dat")
        cmd("add", "--", "base.txt", "漢字 🦊.txt")
        cmd("diff", "--cached", "--numstat")
        cmd("restore", "--staged", "--", "base.txt")
        cmd("add", "-A")
        cmd("commit", "-qm", "fixture change")
        cmd("branch", "feature/name")
        cmd("branch", "--list")
        cmd("worktree", "add", "-q", "../linked", "feature/name")
        cmd("status", "--porcelain=v2", "--branch", cwd=root / "linked")
        cmd("worktree", "list", "--porcelain")
        cmd("worktree", "remove", "../linked")
        cmd("branch", "-D", "feature/name")
        head = cmd("rev-parse", "HEAD").strip()
        require(len(head) == 40 and not (root / "linked").exists(), "worktree teardown")
        finish(child)
        return events


def req(kind, uid=1, **fields):
    return dict(id=uid, protocolVersion=6, kind=kind) | fields


def cli(pair):
    def usage(binary):
        with git_sandbox() as (root, env):
            results = []
            for flags in ([], ["--no"], ["--serve-v3", "--hello"], ["--watch-v2"], ["--exec-v2"]):
                p = sp.run([binary, *flags], input=b"", timeout=5, capture_output=True, cwd=root, env=env)
                require(p.returncode == 2 and not p.stdout, "unexpected CLI mode")
                results.append(p.stderr)
            return results
    pair.compare("usage", usage)
    with git_sandbox() as (root, env):
        for name, mode, rows, status in [
            ("serve-version", "--serve-v3", [req("listTree", protocolVersion=5), req("ping")], 2),
            ("serve-version", "--serve-v3", [req("ping", protocolVersion=7)], 2),
            ("serve-limit", "--serve-v3", [b" " * 2097152, req("ping")], 1),
            ("serve-json", "--serve-v3", [b"bad"], 0),
            ("serve-json", "--serve-v3", [b"{", b"\xff"], 0),
            ("serve-json", "--serve-v3", [{}], 0),
            ("serve-json", "--serve-v3", [req("statusBatch", detail="other")], 0),
            ("missing-fields", "--serve-v3", [req(kind, i) for i, kind in enumerate([
                "listTree", "searchTree", "searchFiles", "browseHostDirectory", "checkpoint", "bad-kind"])], 0),
            ("watch-json", "--watch-v3", [b"{"], 2),
            ("watch-unknown", "--watch-v3", [req("watch", extra=True)], 2),
            ("watch-version", "--watch-v3", [req("watch", protocolVersion=3)], 2),
            ("watch-id", "--watch-v3", [req("watch", uid=0)], 2),
            ("watch-id", "--watch-v3", [req("watch", uid=1 << 53)], 2),
            ("watch-path", "--watch-v3", [req("watch", rootPath="relative")], 2),
            ("watch-path", "--watch-v3", [req("watch")], 2),
            ("watch-path", "--watch-v3", [req("watch", rootPath=str(root / "absent"))], 0),
            ("watch-unknown", "--watch-v3", [req("anything")], 2),
            ("watch-limit", "--watch-v3", [b"x" * 65536], 2),
        ]:
            pair.compare(name, lambda b: batch(b, mode, root, env, rows, status))


def request_shapes(pair):
    with git_sandbox() as (root, env):
        def compare(name, mode, row, status=0):
            return pair.compare(name, lambda b: batch(b, mode, root, env, [row], status))[0]

        for row in ([6, 8, "ping"], [6, 8, "ping", [], "summary"], [6, 8, "ping", [], {"full": None}],
                    b'{"protocolVersion":6, "id":8,"kind":"ping","extra":"\\ud800"}',
                    "\u3000".encode() + compact(req("ping", 8)) + b"\v"):
            require(compare("serve-positional", "--serve-v3", row)[0]["ok"], "valid helper request refused")
        require(not compare("serve-version", "--serve-v3", [7, 4, "ping"], 2)[0]["ok"], "bad version")
        for row in ([], [6, 1], ["x"], [6, {}, None], [6, 5, "ping", {}], [6, 5, "ping", [], "bad"],
                    [6, 1, "ping", [], "full", 1, 1, None, "", "", 1, None, True, [], "", "", 7],
                    req("ping", detail=False), req("ping", detail={}), req("ping", detail={"summary": 0}),
                    req("ping", detail={"summary": None, "x": 1}),
                    b'{"a:b":"a","protocolVersion":6,"id":2,"kind":"ping","limit":null}',
                    b'{"key":"\\ud800","id":9,"kind":"\\ud802","protocolVersion":6}'):
            require(not compare("serve-json", "--serve-v3", row)[0]["ok"], "bad request accepted")
        for field in ("protocolVersion", "id", "kind", "paths", "detail", "useIgnoreFiles", "limit",
                      "rootPath", "excludePatterns", "entryType"):
            base = compact(req("ping") | {field: None})
            for value in (b"-1", b"36893488147419103232", b"-0", b"1e9999", b'"\\ud800"'):
                row = base.replace(b"null", value)
                require(not compare("serve-json", "--serve-v3", row)[0]["ok"], f"invalid {field} accepted")
        for row in ([6, 8, "watch", str(root)], [7, 8, "unwatch", None], [6, 8, "unwatch"]):
            compare("watch-positional", "--watch-v3", row, 0 if row[2] == "watch" else 2)
        compare("watch-limit", "--watch-v3", b"\xff" + b" " * 65535)
        for row in ([1, "cancel"], [1, "cancel", None], [1, "exec", str(sys.executable), ["-V"], "", env, 5000, 100, None],
                    [1, "cancel", "", [], "", {}, 1, 1, "", 1], dict(id=1, kind="exec", timeout=-1)):
            compare("exec-positional", "--exec-v1", row)
        for replacement, expected in ((b'"second"', "second"), (b"null", "absent")):
            cmd = exec_cmd(1, env | {"BH_VALUE": "first"}, sys.executable, "-c",
                           "import os; print(os.environ.get('BH_VALUE', 'absent'))")
            row = compact(cmd).replace(b'"BH_VALUE":"first"', b'"BH_VALUE":"first","BH_VALUE":' + replacement)
            reply = compare("exec-environment", "--exec-v1", row)[0]
            require(reply["ok"] and reply["stdout"].strip() == expected, "last environment entry must win")
        if not WINDOWS:
            path = root / "file"
            path.touch()
            for program in (sys.executable, "no-such-fixture-program"):
                row = exec_cmd(1, env, program, cwd=str(path))
                identical("cwd error", 20, compare("exec-chdir", "--exec-v1", row)[0]["code"])
            closed = root / "closed"
            closed.mkdir(mode=0)
            compare("exec-closed-path", "--exec-v1", exec_cmd(1, {"PATH": str(closed)}, "no-such-fixture-program"))
            closed.chmod(0o700)


def link_walk(pair):
    with repo() as (root, env, path):
        target = path / "visible"
        target.mkdir()
        (target / "within-repository.txt").touch()
        outside = root / "outside"
        outside.mkdir()
        (outside / "outside-only.txt").touch()
        sub = path / "child"
        sub.mkdir()

        def link(source, destination):
            if WINDOWS:
                sp.run(["cmd.exe", "/d", "/c", "mklink", "/J", source, destination], cwd=root,
                       env=env, check=True, capture_output=True, timeout=10)
            else:
                source.symlink_to(destination, target_is_directory=True)

        link(outside / "return", target)
        link(path / "detour", outside / "return")
        link(path / "direct", target)
        link(path / "out", outside)
        link(sub / "back", path)
        allowed = ["direct", "child/back/visible"]
        refused = ["detour", "out", "out/return"]
        if not WINDOWS:
            link(sub / "relative", "../visible")
            link(sub / "detour", "../../outside/return")
            link(path / "another", "visible/../visible")
            link(path / "leave", "../" + path.name + "/visible")
            link(path / "loop", "loop")
            allowed += ["child/relative", "another"]
            refused += ["child/detour", "leave", "loop"]
        names = ["", "child", *allowed, *refused]
        rows = [req("listTree", i, rootPath=str(path), directoryPath=part) for i, part in enumerate(names)]
        result = pair.compare("link-resolution", lambda b: batch(b, "--serve-v3", root, env, rows))[0]
        require(len(result) == len(rows), "missing listTree response")
        types = {x["name"]: x["type"] for x in result[0]["treeEntries"]}
        require(types["detour"] == "file" and types["direct"] == "directory", "unsafe child traversal")
        for name, response in zip(names[2:], result[2:]):
            if name in allowed:
                identical("lexical alias", name + "/within-repository.txt", response["treeEntries"][0]["path"])
            else:
                require(not response["ok"] and "containment refused" in response["error"], f"traversed {name}")
        rows = [req("searchTree", i, rootPath=str(path), query=q, useIgnoreFiles=False)
                for i, q in enumerate(("within-repository", "outside-only", "direct"))]
        result = pair.compare("search-links", lambda b: batch(b, "--serve-v3", root, env, rows))[0]
        identical("no symlink descent", ["visible/within-repository.txt"], [e["path"] for e in result[0]["treeEntries"]])
        require(not result[1]["treeEntries"], "disclosed files outside the root")
        identical("link is a leaf", "file", result[2]["treeEntries"][0]["type"])

        def replace_root(binary):
            alias = root / ("root-" + binary.parent.name)
            link(alias, path)
            with running([binary, "--serve-v3"], root, env) as child:
                body = req("listTree", rootPath=str(alias))
                first = exchange(child, body)
                require(any(e["name"] == "direct" and e.get("hasChildren")
                            for e in first["treeEntries"]), "lost physical root while resolving a child")
                if WINDOWS:
                    alias.rmdir()
                else:
                    alias.unlink()
                link(alias, outside)
                second = exchange(child, {**body, "id": 2})
                names = {e["name"] for e in second["treeEntries"]}
                identical("updated root listing", {"outside-only.txt", "return"}, names)
                expired = exchange(child, {**body, "id": 3, "timeoutMs": 0})
                require(not expired["ok"] and "timed out" in expired["error"], "expired root listing")
                finish(child)
                return first, second, expired
        pair.compare("root-replacement", replace_root)


def console(binary):
    """The helper has no console on Windows, so its children must not open one."""
    source = ("import ctypes; k = ctypes.windll.kernel32; k.GetConsoleWindow.restype = ctypes.c_void_p; "
              "print(bool(k.GetConsoleWindow()))")
    with git_sandbox() as (root, env):
        rows, _ = batch(binary, "--exec-v1", root, env, [exec_cmd(1, env, sys.executable, "-c", source)])
        require(rows[0]["stdout"].strip() == "False", f"a child opened a console window: {rows}")
        return rows


def deep_search(pair):
    """Git on Windows leaves out folders beyond MAX_PATH unless long paths are on."""
    with repo() as (root, env, path):
        # Only the extended form of a path can create and remove such a tree.
        top = "\\\\?\\" + str(path / "deep")
        folder = "\\".join([top, *["folder-" + "x" * 40] * 6])
        os.makedirs(folder)
        try:
            Path(folder, "needle.txt").write_bytes(b"found")
            rows = [req(kind, i, rootPath=str(path), query="needle") for i, kind in enumerate(("searchFiles", "searchTree"))]
            result, _ = pair.compare("deep-search", lambda b: batch(b, "--serve-v3", root, env, rows))
            require(len(result[0]["fileEntries"]) == 1 and result[1]["treeEntries"], f"a deep file is missing: {result}")
        finally:
            shutil.rmtree(top)


def home_fallback(pair):
    """Without HOME, Git reads ~ from the drive and path on Windows before the profile."""
    with repo() as (root, env, path):
        homes = {}
        for name, text in (("drive", "[ssh]\nvariant=plink\n"), ("profile", "[core]\nabbrev=9\n")):
            homes[name] = root / (name + " home")
            homes[name].mkdir()
            (homes[name] / "selected").write_text(text, encoding="utf-8")
        with (path / ".git/config").open("ab") as config:
            config.write(b'[remote "origin"]\nurl=https://example.test/one\n'
                         b'[includeIf "hasconfig:remote.*.url:https://example.test/**"]\npath=~/selected\n')
        base = {k: v for k, v in env.items() if k.upper() not in ("HOME", "HOMEDRIVE", "HOMEPATH", "USERPROFILE")}
        base["USERPROFILE"] = str(homes["profile"])
        drive = homes["drive"].drive
        place = {"HOMEDRIVE": drive, "HOMEPATH": str(homes["drive"])[len(drive):]}
        for extra, overrides in ((place, WINDOWS), ({"HOMEDRIVE": drive}, False), ({}, False),
                                 (place | {"HOME": str(homes["profile"])}, False)):
            rows = [req("statusBatch", paths=[str(path)])]
            result, _ = pair.compare("home-fallback", lambda b: batch(b, "--serve-v3", root, base | extra, rows))
            require(result[0]["ok"], f"status needs a fallback {result}")
            identical("home folder", overrides, result[0]["statuses"][str(path)]["hasSshOverrides"])


def status_suite(pair):
    with repo() as (root, env, path):
        other = root / "unborn"
        other.mkdir()
        git(other, env, "init", "-q", "-b", "trunk")
        git(other, env, "remote", "add", "origin", "git@example.test:some/path")
        paths = [str(p) for p in (path, other, root, root / "absent", path)]
        config = path / ".git/config"
        empty = root / "empty-path"
        empty.mkdir()
        no_git = env | {"PATH": str(empty)}
        def compare(name, variables=no_git, **kw):
            rows = [req("statusBatch", i + 1, paths=paths, detail=detail, maxConcurrency=workers, **kw)
                    for i, (detail, workers) in enumerate([("full", 8), ("summary", 1)])]
            index = (path / ".git/index").read_bytes()
            result, _ = pair.compare(name, lambda b: batch(b, "--serve-v3", root, variables, rows))
            identical(name + " index unchanged", index, (path / ".git/index").read_bytes())
            return result[0]
        clean = compare("batch")
        require(clean["statuses"][str(other)]["headSha"] == "(initial)", "unborn branch")
        require(not clean["statuses"][str(root)]["isRepo"], "non-repository was resolved as repository")
        (path / "base.txt").write_bytes(b"changed\none more\ntwo more\n")
        (path / "binary.dat").write_bytes(b"\0b\xff")
        git(path, env, "mv", "rename.txt", "renamed ü.txt")
        (path / "new 🐈.txt").write_bytes(b"a\nb\nc")
        (path / "ignore.ignore").write_bytes(b"ignored\n")
        (path / "new.bin").write_bytes(b"binary\0\n")
        (path / "low").write_bytes(b"\x01" * 3 + b"hello!\n")
        (path / "high").write_bytes(b"\x01" * 4 + b"hello\n")
        (path / "window").write_bytes(b"x" * 8000 + b"\0\nlast")
        dirty = compare("changes")
        row = dirty["statuses"][str(path)]
        require(any(c["status"] == "R" for c in row["staged"]), "missing staged rename")
        counts = {c["path"]: c["insertions"] for c in row["unstaged"]}
        identical("binary threshold", (1, 0, 2), (counts["low"], counts["high"], counts["window"]))
        git(path, env, "config", "status.showUntrackedFiles", "no")
        compare("untracked-hidden")
        git(path, env, "config", "--unset", "status.showUntrackedFiles")
        git(path, env, "remote", "add", "origin", "https://example.test/one")
        git(path, env, "remote", "set-url", "--add", "origin", "https://example.test/two")
        git(path, env, "config", "url.ssh://git@example.test/.insteadOf", "https://example.test/")
        git(path, env, "config", "core.sshCommand", "")
        compare("remotes")
        git(path, env, "config", "--unset", "core.sshCommand")
        base = config.read_bytes()
        nested = path / ".git/nested"
        nested.mkdir()
        config.write_bytes(base + b'[includeIf "hasconfig:remote.*.url:https://example.test/**"]\npath=nested/selected\n')
        selected = nested / "selected"
        selected.write_text('[includeIf "onbranch:main"]\npath=child\n', encoding="utf-8")
        (nested / "child").write_text("[ssh]\nvariant=plink\n", encoding="utf-8")
        result = compare("hasconfig")
        require(result["statuses"][str(path)]["hasSshOverrides"], "conditional config")
        (nested / "child").write_text('[remote "invalid"]\nurl=https://ignored.test/\n', encoding="utf-8")
        require(not compare("forbidden-remote")["ok"], "conditional remote must force fallback")
        config.write_bytes(base + b'[includeIf "hasconfig:remote.*.url:https://unmatched.test/**"]\npath=nested/selected\n')
        require(not compare("forbidden-remote")["ok"], "unmatched forbidden remote")
        selected.write_text('[include]\npath=selected\n', encoding="utf-8")
        require(not compare("recursion")["ok"], "recursive include")
        config.write_bytes(base)
        git(path, env, "config", "status.renames", "copies")
        require(not compare("unsupported")["ok"], "copy detection requires fallback")
        git(path, env, "config", "--unset", "status.renames")
        require(not compare("env-fallback", no_git | {"GIT_CONFIG_COUNT": "0"})["ok"], "inherited flags")
        (path / ".gitattributes").write_bytes(b"*.txt filter=custom\n")
        require(not compare("attributes")["ok"], "content filters require fallback")
        (path / ".gitattributes").unlink()
        git(path, env, "add", "-N", "--", "low")
        require(not compare("intent")["ok"], "intent-to-add")
        git(path, env, "restore", "--staged", "--", "low")
        (path / ".git/index").write_bytes(b"damaged")
        omitted = compare("corrupt-index")
        require(omitted["ok"] and str(path) not in omitted["statuses"], "transient error should omit row")


def submodules(pair):
    with repo() as (root, env, path):
        source = root / "module"
        repo_at(source, env)
        # Set up a real gitlink with Git plumbing. This stays completely local
        # and works on MinGit without a separate shell or a network transport.
        git(path, env, "clone", "--local", "-q", str(source), "child")
        git(path, env, "config", "-f", ".gitmodules", "submodule.child.path", "child")
        git(path, env, "config", "-f", ".gitmodules", "submodule.child.url", str(source))
        git(path, env, "config", "submodule.child.url", str(source))
        git(path, env, "add", ".gitmodules")
        oid = git(source, env, "rev-parse", "HEAD").decode().strip()
        git(path, env, "update-index", "--add", "--cacheinfo", f"160000,{oid},child")
        git(path, env, "commit", "-qm", "module")
        def compare():
            rows = [req("statusBatch", paths=[str(path)])]
            return pair.compare("submodule", lambda b: batch(b, "--serve-v3", root, env, rows))[0][0]
        compare()
        (path / "child/new").write_bytes(b"dirt\n")
        compare()
        (path / "child/base.txt").write_bytes(b"modified\n")
        compare()


def conflicts(pair):
    with repo() as (root, env, path):
        git(path, env, "switch", "-qc", "conflict")
        (path / "base.txt").write_bytes(b"side\n")
        git(path, env, "commit", "-qam", "side")
        git(path, env, "switch", "-q", "main")
        (path / "base.txt").write_bytes(b"main\n")
        git(path, env, "commit", "-qam", "main")
        git(path, env, "merge", "conflict", ok=False)
        require((path / ".git/MERGE_MSG").exists(), "no conflict")
        rows = [req("statusBatch", i, paths=[str(path)], detail=d) for i, d in enumerate(("full", "summary"))]
        replies, _ = pair.compare("conflict", lambda b: batch(b, "--serve-v3", root, env, rows))
        require(all(v["statuses"][str(path)]["mergeInProgress"] for v in replies), "conflict response missing")


def checkpoint(pair):
    with repo() as (root, env, path):
        sub = path / "sub"
        sub.mkdir()
        (sub / "added").write_bytes("utf8 ö\n".encode())
        (path / "base.txt").write_bytes(b"updated\n")
        (path / "rename.txt").unlink()
        (path / "hidden.ignore").write_bytes(b"ignored")
        no_git = env | {"PATH": str(root / "not-installed")}
        original = (path / ".git/index").read_bytes()
        head = git(path, env, "rev-parse", "HEAD")
        def take(binary, folder, variables=no_git, reference="refs/poracode/unit", message="snapshot"):
            body = req("checkpoint", rootPath=str(folder), refName=reference, message=message)
            result = batch(binary, "--serve-v3", root, variables, [body])[0][0]
            if result["ok"]:
                commit = result.pop("commit")
                identical("checkpoint ref", commit, git(folder, env, "rev-parse", reference).decode().strip())
                identical("checkpoint tree", result["tree"], git(folder, env, "rev-parse", commit + "^{tree}").decode().strip())
                result["metadata"] = git(folder, env, "show", "-s", "--format=%an %ae %cn %ce %s %P", commit)
                result["files"] = git(folder, env, "ls-tree", "-r", "--full-tree", "--name-only", commit)
            identical("real index", original, (path / ".git/index").read_bytes())
            identical("HEAD", head, git(path, env, "rev-parse", "HEAD"))
            return result
        partial = pair.compare("checkpoint-subtree", lambda b: take(b, sub))
        require(partial["ok"] and b"rename.txt" in partial["files"], "unrelated deletion staged")
        if WINDOWS:
            import ctypes
            from ctypes import wintypes
            short = ctypes.WinDLL("kernel32", use_last_error=True).GetShortPathNameW
            short.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
            short.restype = wintypes.DWORD
            result = ctypes.create_unicode_buffer(32768)
            length = short(str(path), result, len(result))
            require(0 < length < len(result), "short directory name unavailable")
            alias = Path(result.value)
        else:
            alias = root / "repository-alias"
            alias.symlink_to(path, target_is_directory=True)
        require(alias.samefile(path), "wrong checkpoint fixture identity")
        alternate = pair.compare("checkpoint-alias", lambda b: take(b, alias / sub.name,
                                 reference="refs/poracode/alias"))
        identical("subtree content through a directory alias", partial["tree"], alternate["tree"])
        identical("subtree paths through a directory alias", partial["files"], alternate["files"])
        complete = pair.compare("checkpoint-update", lambda b: take(b, path))
        require(complete["ok"] and b"rename.txt" not in complete["files"] and b"hidden.ignore" not in complete["files"],
                "checkpoint paths")
        for bad in ("", "bad", "refs/heads/..outside"):
            require(not pair.compare("bad-ref", lambda b: take(b, path, reference=bad))["ok"], "malformed ref")
        require(not pair.compare("bad-message", lambda b: take(b, path, message=""))["ok"], "empty message")
        alternate = no_git | {"GIT_INDEX_FILE": str(root / "external-index")}
        require(not pair.compare("index-fallback", lambda b: take(b, path, alternate))["ok"], "external index")
        (path / ".gitattributes").write_bytes(b"sub/added filter=external\n")
        require(not pair.compare("attributes", lambda b: take(b, path))["ok"], "unsupported filter")
        empty = root / "new"
        empty.mkdir()
        git(empty, env, "init", "-q", "-b", "main")
        (empty / "a").write_bytes(b"text\n")
        new = pair.compare("checkpoint-unborn", lambda b: take(b, empty))
        require(new["ok"] and b"Poracode checkpoints@poracode.local" in new["metadata"], "fallback identity")
        require(not (empty / ".git/index").exists(), "checkpoint published its in-memory index")


def trees(pair):
    with repo() as (root, env, path):
        directory = path / "nested"
        directory.mkdir()
        (directory / "ok").write_text("ok", encoding="utf-8")
        (path / "empty").mkdir()
        (path / ".hidden").touch()
        body = [req("listTree", i, rootPath=str(path), directoryPath=part)
                for i, part in enumerate(("", "nested", "nested\\.", "/nested", "../", "a/../", "foo:bar", "absent"))]
        body.append(req("listTree", 20, rootPath=str(path), timeoutMs=0))
        pair.compare("contained", lambda b: batch(b, "--serve-v3", root, env, body))
        if not WINDOWS:
            (path / "escape").symlink_to(root)
            (path / "link").symlink_to(directory)
            (path / "alias.txt").symlink_to(path / "base.txt")
            body = [req("listTree", i, rootPath=str(path), directoryPath=part)
                    for i, part in enumerate(("", "escape", "link", "alias.txt"))]
            tree = pair.compare("links", lambda b: batch(b, "--serve-v3", root, env, body))[0]
            require(not tree[1]["ok"] and tree[2]["treeEntries"][0]["path"] == "link/ok", "link scope")
        body = [req("browseHostDirectory", i, rootPath=str(p)) for i, p in enumerate([
            path, "::drives::", "relative", path / "base.txt", path / "absent"])]
        pair.compare("browse", lambda b: batch(b, "--serve-v3", root, env, body))
        large = root / "many"
        large.mkdir()
        for i in range(4002):
            (large / str(i)).touch()
        body = [req("browseHostDirectory", rootPath=str(large))]
        value = pair.compare("truncate", lambda b: batch(b, "--serve-v3", root, env, body))[0][0]
        require(len(value["hostEntries"]) == 4000 and value["truncated"], "unbounded picker")


def search(pair):
    with repo() as (root, env, path):
        files = ["src/CommandPalette.tsx", "src/cmdplt.ts", "src/components/CommandPalette.tsx", "Café.ts",
                 "src/Über.ts", "src/ΟΣ.ts", "src/가.ts", "src/dir2/file12.js", "src/dir2/file2.js",
                 "src/dir2/file02.js", "src/dir10/file2.js", "src/dir2/file01.js", "src/dir2/file2.jsx",
                 "src/🐈/🐈.txt", "foo/.hidden", "a.ignore", "ignored/a.txt"]
        for filename in files:
            dest = path / filename
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(b"fixture")
        queries = [
            ("searchTree", dict(query=q)) for q in ["", "cafe", "über", "οσ", "ΟΣ", "가", "cp", "cmdplt",
                "palette command", "dir2", "file", "🐈", "src", "dir10 file2", "\u0301"]
        ] + [
            ("searchFiles", dict(query=q, limit=limit)) for q in ["", "dir2", "file", "FOO", "ü", "Café", "src"]
            for limit in (0, 1, 5, 200)
        ] + [
            (mode, dict(query="file", excludePatterns=patterns, useIgnoreFiles=ignore))
            for mode in ("searchFiles", "searchTree") for ignore in (True, False)
            for patterns in (["**/dir2/**"], ["src/dir?/file[0-9].js"], ["**/*.jsx", "**/file12.*"],
                             ["**/dir[!1]/**"], ["src/dir2"], ["src/**/*2.js"])
        ] + [("searchTree", dict(query="src", entryType="directory")), ("searchTree", dict(query="src", entryType="file"))]
        rows = [req(kind, i, rootPath=str(path), **fields) for i, (kind, fields) in enumerate(queries)]
        batches = pair.compare("search-ranking", lambda b: batch(b, "--serve-v3", root, env, rows))
        require(len(batches[0]) == len(rows) and all(v["ok"] for v in batches[0]), "parallel search")
        for only in (True, False):
            with contextlib.ExitStack() as stack:
                children = [stack.enter_context(running([b, "--serve-v3"], root, env)) for b in (pair.rust, pair.blood)]
                q = req("searchFiles", rootPath=str(path), query="missing-unique")
                tree = req("searchTree", rootPath=str(path), query="missing-unique")
                def both(body):
                    results = [exchange(child, body) for child in children]
                    identical("search index", *results)
                    pair.record("invalidate-root" if only else "invalidate-all")
                    return results[0]
                require(not both(q)["fileEntries"] and not both(tree)["treeEntries"], "precondition")
                target = path / "missing-unique.txt"
                target.touch()
                require(not both(q)["fileEntries"] and not both(tree)["treeEntries"], "expected a warm cache")
                both(req("invalidateSearch", **({"rootPath": str(path)} if only else {})))
                require(both(q)["fileEntries"] and both(tree)["treeEntries"], "invalidated search not rebuilt")
                target.unlink()
                for child in children:
                    finish(child)


def watch(pair):
    with repo() as (root, env, path):
        env.pop("GIT_CONFIG_GLOBAL")
        env.pop("GIT_CONFIG_NOSYSTEM")
        extra = root / "other"
        extra.mkdir()
        (path / "node_modules").mkdir()
        ignored = path / "x.ignore"
        ignored.write_bytes(b"initial")
        excludes = Path(env["XDG_CONFIG_HOME"]) / "git/ignore"
        excludes.parent.mkdir(parents=True, exist_ok=True)
        require(not excludes.exists(), "unexpected global ignore rules")
        git(path, env, "worktree", "add", "-qb", "linked", "../linked")
        linked = root / "linked"
        metadata = Path((linked / ".git").read_text(encoding="utf-8").strip().split("gitdir: ", 1)[1])
        def exercise(binary):
            results = []
            with running([binary, "--watch-v3"], root, env) as child:
                def expect(uid, kind, scope=None):
                    v = json.loads(line(child.stdout))
                    require(v["id"] == uid and v["kind"] == kind and v.get("scope") == scope, f"watch: {v}")
                    results.append(v)
                    return v
                expect(0, "ready")
                def listen(uid, folder):
                    send(child, req("watch", uid, rootPath=str(folder)))
                    expect(uid, "ready")
                def drop(uid):
                    send(child, req("unwatch", uid))
                    expect(uid, "unwatched")
                # Drain setup activity on a separate root before subscribing to
                # the repository. No existing subscription's events are ignored.
                listen(8, extra)
                (extra / "baseline").write_bytes(b"fixture")
                expect(8, "changed", "worktree")
                listen(7, path)
                for i in range(24):
                    (path / "node_modules" / f"noise-{i}").write_bytes(b"noise")
                # The reference's debounce map emits simultaneously due
                # scopes in arbitrary order. A positive metadata event also
                # synchronizes FSEvents with worktree creation during setup.
                (path / ".git/HEAD").touch()
                ignored.write_bytes(b"ignored 1")
                notices = sorted((json.loads(line(child.stdout)) for _ in range(2)), key=lambda row: row["scope"])
                identical("both initial scopes", [dict(protocolVersion=6, id=7, kind="changed", scope=scope)
                          for scope in ("git", "worktree")], notices)
                results.extend(notices)
                ignored.write_bytes(b"ignored 2")
                require(expect(7, "changed", "worktree").get("gitChanged") is False, "ignored hint")
                for change in (excludes.touch, excludes.unlink):
                    change()
                    ignored.write_bytes(b"configuration changed")
                    require("gitChanged" not in expect(7, "changed", "worktree"), "missed empty ignore file change")
                    ignored.write_bytes(b"configuration unchanged")
                    require(expect(7, "changed", "worktree").get("gitChanged") is False, "no stable ignore hint")
                for i in range(40):
                    (path / "base.txt").write_text(f"value {i}\n", encoding="utf-8")
                expect(7, "changed", "worktree")
                (path / ".git/index.lock").touch()
                (path / ".git/index.lock").unlink()
                (path / ".git/HEAD").touch()
                expect(7, "changed", "git")
                drop(7)
                (path / "retired").touch()
                (extra / "live").touch()
                expect(8, "changed", "worktree")
                drop(8)
                listen(8, linked)
                metadata.joinpath("HEAD").touch()
                expect(8, "changed", "git")
                (path / ".git/refs/heads/main").touch()
                expect(8, "changed", "git")
                drop(8)
                finish(child)
            return results
        pair.compare("watch-events", exercise)


def cache_pressure(pair):
    with repo() as (root, env, path):
        for i in range(4100):
            (path / str(i)).write_bytes(b"one\ntwo")
        def exercise(binary):
            with running([binary, "--serve-v3"], root, env) as child:
                request = req("statusBatch", paths=[str(path)])
                first = exchange(child, request)
                require(len(first["statuses"][str(path)]["unstaged"]) == 4100, "lost untracked entries")
                second = exchange(child, request)
                identical("cache eviction", first, second)
                finish(child)
                return first
        pair.compare("cache-eviction", exercise)


def idle(pair):
    with repo() as (root, env, path):
        def exercise(binary):
            timed = env | {"PORACODE_GIT_HELPER_IDLE_EXIT_MS": "400"}
            with running([binary, "--serve-v3"], root, timed) as child:
                first = exchange(child, req("ping"))
                time.sleep(0.23)
                last = exchange(child, req("statusBatch", 2, paths=[str(path)]))
                start = time.monotonic()
                require(child.wait(timeout=4) == 0, "idle exit")
                require(time.monotonic() - start > 0.30, "activity did not reset deadline")
            with running([binary, "--serve-v3"], root, env | {"PORACODE_GIT_HELPER_IDLE_EXIT_MS": "0"}) as child:
                exchange(child, req("ping"))
                require(child.poll() is None, "zero deadline")
                finish(child)
            return first, last
        pair.compare("idle", exercise)


def live(binary):
    from hostd import serve
    from rpc import Client
    with repo() as (root, env, path), sandbox("host-git") as (owner, host_env):
        host_env.update(PORACODE_GIT_HELPER_BIN=str(binary), GIT_CEILING_DIRECTORIES=str(root))
        owner_pids = []
        with serve(owner, host_env, {}, ("--mint-pairing-token",), owner_pids=owner_pids) as ready:
            client = Client(ready)
            loc = {"kind": "windows" if WINDOWS else "posix", "path": str(path)}
            def rpc(method, **params):
                return client.rpc(method, projectLocation=loc, **params)
            state = rpc("getGitStatus")
            require(state["isRepo"] and state["branch"] == "main", "host Git status")
            files = sorted(v["name"] for v in rpc("listProjectTree")["entries"])
            require("base.txt" in files, "host listing")
            (path / "base.txt").write_bytes(b"after\nsecond\n")
            (path / "notes.txt").write_bytes(b"notes\n")
            single = rpc("getGitDiff", filePath="base.txt", staged=False)
            diffs = rpc("getGitDiffBatch", untrackedPaths=["notes.txt"])
            identical("host batch diff", single["diff"], diffs["unstaged"]["base.txt"])
            rpc("gitStagePaths", filePaths=["base.txt", "notes.txt"])
            staged = rpc("getGitStatus")
            require(len(staged["staged"]) == 2, "host staging")
            rpc("gitUnstageAll")
            require(not rpc("getGitStatus")["staged"], "host unstaging")
            rpc("gitStagePaths", filePaths=["base.txt", "notes.txt"])
            changed = rpc("gitCommit", message="host fixture")
            head = git(path, env, "rev-parse", "HEAD").decode().strip()
            require(len(head) == 40 and changed["message"] == "host fixture", "host commit")
            identical("host returned the committed object", head,
                      git(path, env, "rev-parse", "--verify", changed["hash"] + "^{commit}").decode().strip())
            identical("abbreviated hash", git(path, env, "rev-parse", "--short", "HEAD").decode().strip(), changed["hash"])
            results = rpc("searchProjectFiles", query="notes", limit=3)
            require(any(v["name"] == "notes.txt" for v in results["entries"]), "host search")
            selected = helper_pid(owner_pids[0], binary, "--serve-v3")
        require(not alive(selected), "Git worker survived host shutdown")
        return files, single["diff"], [v["path"] for v in staged["staged"]], results["entries"]


def run(pair):
    cli(pair)
    request_shapes(pair)
    link_walk(pair)
    for check in (commands, cancel, long_lines, workflow):
        pair.compare(check.__name__, check)
    if SYSTEM == "darwin":
        pair.compare("exec-refused", refused)
    if WINDOWS:
        pair.compare("console", console)
        deep_search(pair)
    for group in (status_suite, home_fallback, submodules, conflicts, checkpoint, trees, search, watch, idle, cache_pressure):
        group(pair)
    pair.compare("inherited-upstream", inherited_tracking)
    if not WINDOWS:
        pair.compare("inflight", cache_fence)
    cache_expiry(pair)
    pair.compare("hostd.git", live)


def benchmark(binary, root, env):
    # The fixture has its own .git and a discovery ceiling, including when
    # run from an ignored worktree directory.
    path = root / "bench"
    setup = env | {"GIT_CEILING_DIRECTORIES": str(root)}
    if not path.exists():
        repo_at(path, setup)
        for i in range(300):
            (path / f"item-{i}.txt").write_bytes(b"sample\n")
        (path / "base.txt").write_bytes(b"change\n")
    with running([binary, "--serve-v3"], root, setup) as service, running([binary, "--exec-v1"], root, setup) as executor:
        operations = [(service, req("statusBatch", paths=[str(path)])),
                      (service, req("searchFiles", query="item", limit=10, rootPath=str(path))),
                      (executor, exec_cmd(1, setup, "git", "diff", "--", "base.txt", cwd=str(path)))]
        for proc, message in operations:
            require(exchange(proc, message)["ok"], "warmup failed")
        start = time.perf_counter_ns()
        for _ in range(10):
            for proc, message in operations:
                require(exchange(proc, message)["ok"], "Git benchmark failed")
        elapsed = time.perf_counter_ns() - start
        finish(service)
        finish(executor)
        return "git_ops_per_s", 30 * 1e9 / elapsed


def inherited_tracking(binary):
    with repo() as (root, env, path):
        git(path, env, "remote", "add", "origin", "https://example.test/fixture")
        git(path, env, "update-ref", "refs/remotes/origin/other", "HEAD")
        git(path, env, "config", "branch.main.remote", "origin")
        git(path, env, "config", "branch.main.merge", "refs/heads/other")
        git(path, env, "config", "branch.main.poracodeSource", "origin/other")
        rows = [req("statusBatch", paths=[str(path)])]
        result = batch(binary, "--serve-v3", root, env, rows)[0][0]["statuses"][str(path)]
        require(result["tracking"] == "", "inherited remote not repaired")
        require(git(path, env, "config", "--get", "branch.main.remote", ok=False) == b"", "remote retained")
        require(git(path, env, "config", "--get", "branch.main.merge", ok=False) == b"", "upstream retained")
        return result


def cache_fence(binary):
    with repo() as (root, env, path):
        # A controlled ls-files process gives the test a barrier inside an
        # actual in-flight index build. Invalidation must not await that process.
        tool = root / "git"
        tool.write_text(
            "#!/bin/sh\n"
            '"$TEST_GIT" "$@" || exit 1\n'
            'if [ -e "$BARRIER/released" ]; then exit 0; fi\n'
            ': > "$BARRIER/entered"\n'
            'while [ ! -e "$BARRIER/released" ]; do sleep 0.01; done\n', encoding="utf-8")
        env["TEST_GIT"] = shutil.which("git", path=env["PATH"])
        env["BARRIER"] = str(root)
        (path / "old-fence.txt").touch()
        tool.chmod(0o700)
        env["PATH"] = str(root) + ":" + env["PATH"]
        with running([binary, "--serve-v3"], root, env) as child:
            body = req("searchFiles", rootPath=str(path), query="-fence")
            send(child, body)
            deadline = time.monotonic() + 5
            try:
                while not (root / "entered").is_file():
                    require(time.monotonic() < deadline, "index did not start")
                    time.sleep(0.01)
                (path / "old-fence.txt").rename(path / "new-fence.txt")
                reset = exchange(child, req("invalidateSearch", 2, rootPath=str(path)))
                require(reset["ok"], "in-flight invalidation failed")
            finally:
                (root / "released").touch()
            first = json.loads(line(child.stdout))
            second = exchange(child, body | {"id": 3})
            require(first["fileEntries"][0]["path"] == "old-fence.txt", "unexpected in-flight result")
            require(second["fileEntries"][0]["path"] == "new-fence.txt", "retired index was published")
            finish(child)
            return first, second


def cache_expiry(pair):
    # Both processes see the very same log and wall-clock interval. Keep
    # their short-lived services idle while the real 10s/15s TTLs elapse.
    with repo() as (root, env, path), contextlib.ExitStack() as stack:
        services = [stack.enter_context(running([b, "--serve-v3"], root, env)) for b in (pair.rust, pair.blood)]
        def same(body):
            a, b = [exchange(child, body) for child in services]
            identical("expiration", a, b)
            pair.record("cache-expiry")
            return a
        queries = [(req(mode, i + 1, rootPath=str(path), query="appearing"), field)
                   for i, (mode, field) in enumerate([("searchTree", "treeEntries"), ("searchFiles", "fileEntries")])]
        for q, key in queries:
            require(not same(q)[key], "expected empty cache")
        (path / "appearing.txt").touch()
        for q, key in queries:
            require(not same(q)[key], "stale index vanished early")
        for _ in range(8):
            same(req("searchTree", 3, rootPath=str(path), query="base"))
        time.sleep(15.1)
        for q, key in queries:
            require(same(q)[key][0]["path"] == "appearing.txt", "expired index still served")
        for service in services:
            finish(service)
