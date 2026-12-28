"""Watch subscriptions: requests, reported changes and the kernel watches behind them.

Both arms observe the same tree, so each step changes it once. After every
step the reported samples and the set of watched folders must agree.
"""
from __future__ import annotations

import concurrent.futures as futures
import contextlib
import json
import os
import random
import re
import shutil
import signal
import subprocess as sp
import threading
import time
from pathlib import Path

from lab import compact, git_sandbox, identical, line, require, running

QUIET = 0.35


class Watcher:
    def __init__(self, child):
        self.child = child
        self.lines = []
        self.last = 0.0
        self.changed = threading.Condition()
        self.count = 0
        self.hello = line(child.stdout)
        self.reader = threading.Thread(target=self.collect, daemon=True)
        self.reader.start()

    def collect(self):
        for text in iter(self.child.stdout.readline, b""):
            with self.changed:
                self.lines.append(text)
                self.last = time.monotonic()
                self.changed.notify_all()

    def write(self, data):
        self.child.stdin.write(data)
        self.child.stdin.flush()

    def ask(self, op, body, **extra):
        self.count += 1
        name = f"r{self.count}"
        self.write(compact(dict(id=name, op=op, body=body) | extra) + b"\n")
        return self.answer(name)

    def answer(self, name):
        marker = f'"id":"{name}"'.encode()
        until = time.monotonic() + 15
        with self.changed:
            while True:
                found = next((text for text in self.lines if marker in text), None)
                if found:
                    self.lines.remove(found)
                    return found
                require(self.changed.wait(until - time.monotonic()), f"no reply to {name}")

    def take(self):
        with self.changed:
            lines, self.lines = self.lines, []
        return lines

    def watched(self):
        """The folders with a kernel watch, by inode."""
        folder = Path(f"/proc/{self.child.pid}/fdinfo")
        for entry in folder.iterdir():
            text = entry.read_text()
            if "inotify wd:" in text:
                return sorted(re.findall(r"ino:(\S+) sdev:(\S+)", text))
        return []


def merged(lines):
    """One deadline can split a step into two reports, so compare their union."""
    result = {}
    for text in lines:
        message = json.loads(text)
        require(text == compact(dict(sorted(message.items()))) + b"\n", f"event encoding {text!r}")
        paths = result.setdefault((message["subscriptionId"], message["scope"]), set())
        paths.update(message["paths"] or ["<full>"])
    return {key: sorted(paths) for key, paths in sorted(result.items())}


def make(path):
    """Create one level at a time, so both arms watch a folder before it is used."""
    for folder in reversed([path, *path.parents]):
        if not folder.exists():
            folder.mkdir()
            time.sleep(0.03)


def settle(arms):
    """Wait until neither arm has reported anything for longer than its debounce."""
    start = time.monotonic()
    while time.monotonic() - max(start, *(arm.last for arm in arms)) < QUIET:
        time.sleep(0.02)
        require(time.monotonic() - start < 20, "watchers never became quiet")


@contextlib.contextmanager
def watchers(pair, root, env):
    with running([pair.rust, "--watch-v1"], root, env) as left, running([pair.blood, "--watch-v1"], root, env) as right:
        arms = (Watcher(left), Watcher(right))
        identical("watch hello", *(arm.hello for arm in arms))
        yield arms


def end(arms, status=0):
    """Both arms finish the same way after their input closes."""
    results = []
    for arm in arms:
        if status:
            # The loss itself must end it, not the end of the input.
            arm.child.wait(timeout=10)
        with contextlib.suppress(BrokenPipeError):
            arm.child.stdin.close()
        arm.child.stdin = None
        code = arm.child.wait(timeout=10)
        arm.reader.join(timeout=5)
        results.append((code, arm.child.stderr.read(), merged(arm.take())))
    identical("watch exit", *results)
    require(results[0][0] == status, f"unexpected exit {results[0]}")


def observe(pair, label, arms, action=None):
    if action:
        action()
    settle(arms)
    require(all(arm.child.poll() is None for arm in arms), f"a watcher ended after {label}")
    identical(f"watch reports: {label}", *(merged(arm.take()) for arm in arms))
    identical(f"watched folders: {label}", *(arm.watched() for arm in arms))
    pair.record("watch.steps", 2)


def ask(pair, arms, op, body, label="request", **extra):
    replies = [arm.ask(op, body, **extra) for arm in arms]
    identical(f"watch {label} {op} {str(body)[:300]} {extra}", *replies)
    pair.record("watch.replies")
    return json.loads(replies[0])


def subscribe(pair, arms, name, root, paths=(("", "worktree"),), **extra):
    entries = [{"path": os.path.join(str(root), path), "scope": scope} for path, scope in paths]
    reply = ask(pair, arms, "/v1/watch/subscribe", {"subscriptionId": name, "projectRoot": str(root), "paths": entries} | extra)
    observe(pair, f"subscribe {name}", arms)
    return reply


def git(folder, env, *args):
    sp.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args], cwd=folder, env=env, check=True, capture_output=True)


def validation(pair, root, env):
    project = root / "project"
    (project / "a/b").mkdir(parents=True)
    (project / "file").write_text("x")
    (root / "outside").mkdir()
    (project / "out").symlink_to(root / "outside")
    (project / "in").symlink_to(project / "a")
    (project / "loop").symlink_to(project / "loop")
    good = {"subscriptionId": "s", "projectRoot": str(project), "paths": [{"path": str(project), "scope": "worktree"}]}
    values = [None, 0, 1.5, True, "", "x", [], {}, "a\0b", "x" * 256, "x" * 257, "é" * 128, "é" * 129]
    bodies = [None, 5, "x", [], {}] + [good | {"subscriptionId": value} for value in values if value not in ("x", "a\0b") and value != "x" * 256 and value != "é" * 128]
    p = str(project)
    for value in [*values, "/", "/missing", "relative", p + "/file", p + "/loop", p + "/..", "/..", "/../x", p + "/a/../../project", p + "//./", "/" + "x" * 300, "/x" * 3000]:
        if value != p + "/a/../../project" and value != p + "//./":
            bodies.append(good | {"projectRoot": value})
        bodies.append(good | {"paths": [{"path": value, "scope": "git"}, 5]})
        bodies.append(good | {"paths": [{"path": p, "scope": value}]})
        bodies.append(good | {"paths": value})
    bodies += [good | {"paths": [{"path": p + path, "scope": "git"}, 5]} for path in ("/a", "/out", "/in", "/a/b/../../..", "/a/b/../..", "/missing", "/file/x", "ile")]
    bodies += [good | {"paths": [good["paths"][0]] * 17}, good | {"paths": [good["paths"][0], {}]}, good | {"paths": [{"path": p}]}, good | {"paths": [[p, "git"]]}]
    with watchers(pair, root, env) as arms:
        for body in bodies:
            ask(pair, arms, "/v1/watch/subscribe", body)
            ask(pair, arms, "/v1/watch/unsubscribe", body)
        observe(pair, "folders above the project", arms)
        for op in (None, 5, "", "/v1/watch", "/v1/watch/subscribe/"):
            ask(pair, arms, op, good)
        for count, ignore in enumerate((None, 5, "x", [], [1, "", "x" * 257, "keep"], {}, ["n"] * 600)):
            require(subscribe(pair, arms, f"i{count}", project, ignore=ignore)["ok"], "ignore value refused")
        ask(pair, arms, "/v1/watch/subscribe", good | {"subscriptionId": "i0"})
        # Sixteen entries, each folder in both scopes, and links resolved.
        many = [{"path": p + path, "scope": scope} for path in ("", "/a", "/in", "/a/b", "/a/./b/", "/a/b/..") for scope in ("git", "worktree")]
        require(ask(pair, arms, "/v1/watch/subscribe", good | {"paths": many + many[:4]})["ok"], "sixteen paths refused")
        observe(pair, "many paths", arms)
        observe(pair, "shared folder", arms, lambda: (project / "a/b/new").write_text("x"))
        for name in ("s", "s", "i0", "i1", "i2", "i3", "i4", "i5", "i6"):
            ask(pair, arms, "/v1/watch/unsubscribe", {"subscriptionId": name})
        observe(pair, "nothing watched", arms, lambda: (project / "a/late").write_text("x"))
        require(not arms[1].watched(), "watches outlived their subscriptions")
        end(arms)


def framing(pair, root, env):
    frames = [b"", b"\r", b"5", b"[]", b"null", b"{}", b"{", b'{"id":1}', b'{"id":"x"}', b'{"id":"x","op":"nope"} x', b"\xff", b'{"a":"\xff"}',
              b'{"id":"a","id":"b"}', b'{"id":"q\\u0000\\"","op":"x"}', b'{"id":"\\ud800"}', b"[" * 200, b"1e999", b"x" * 65536, b"x" * 65537, b"x" * 200000,
              b'{"id":"' + b"y" * 65527 + b'"}', b'{"id":"' + b"y" * 65528 + b'"}', b'{"id":"z"}\r', b" " * 65530 + b"{}\r"]
    for tail in (b"", b"partial", b"x" * 70000, b"{}", b"\n"):
        results = []
        for binary in (pair.rust, pair.blood):
            done = sp.run([binary, "--watch-v1"], input=b"".join(frame + b"\n" for frame in frames) + tail, cwd=root, env=env, capture_output=True, timeout=20)
            results.append((done.returncode, done.stdout, done.stderr))
        for index, (left, right) in enumerate(zip(results[0][1].splitlines(), results[1][1].splitlines())):
            identical(f"watch frame {index} {frames[index - 1][:60] if 0 < index <= len(frames) else tail[:20]!r}", left, right)
        identical("watch framing", *results)
        pair.record("watch.framing", len(frames) + 1)
    # A closed output ends the service at its next line.
    for close_early in (True, False):
        results = []
        for binary in (pair.rust, pair.blood):
            with running([binary, "--watch-v1"], root, env) as child:
                if not close_early:
                    line(child.stdout)
                child.stdout.close()
                if not close_early:
                    child.stdin.write(b"{}\n")
                    child.stdin.flush()
                    results.append((child.wait(timeout=10), child.stderr.read()))
                else:
                    child.stdin.close()
                    child.stdin = None
                    child.wait(timeout=10)
        if results:
            identical("watch with a closed output", *results)
            pair.record("watch.framing")


def worktree_steps(root, env):
    """Named changes to a repository, from single files to whole folders."""
    def write(name, text="x"):
        def run():
            path = root / name
            make(path.parent)
            path.write_text(text)
        return run

    def folders(*names):
        return lambda: [make(root / name) for name in names]

    def rename(old, new):
        return lambda: (root / old).rename(root / new)

    def remove(name):
        return lambda: shutil.rmtree(root / name)

    raw = os.fsencode(root)
    return [
        ("new file", write("a.txt")), ("edit", write("a.txt", "y")), ("mode", lambda: (root / "a.txt").chmod(0o600)),
        ("rename file", rename("a.txt", "b.txt")), ("delete file", lambda: (root / "b.txt").unlink()),
        ("new folder", folders("src")), ("file in it", write("src/main.rs")), ("deep tree", folders("src/x/y/z", "src/x/w")),
        ("deep file", write("src/x/y/z/f")), ("rename folder", rename("src/x", "src/moved")), ("file after rename", write("src/moved/y/z/g")),
        ("replace folder", lambda: (shutil.rmtree(root / "src/moved"), make(root / "src/moved/y"))), ("file after replace", write("src/moved/y/h")),
        ("six files", lambda: [(root / "src" / f"n{i}").write_text("x") for i in range(6)]), ("five files", lambda: [(root / "src" / f"m{i}").write_text("x") for i in range(5)]),
        ("ignored folder", folders("node_modules/pkg/lib")), ("ignored file", write("node_modules/pkg/lib/x.js")), ("ignored root edit", lambda: (root / "node_modules").chmod(0o700)),
        ("nested ignored", folders("src/node_modules/deep", "target/x86-linux/debug/deps", "dist/a", "src/dist/a")), ("ignored build", write("target/x86-linux/debug/deps/o")),
        ("kept build", write("target/notes")), ("nested dist", write("src/dist/a/x")), ("configured ignore", folders("generated/x")), ("configured file", write("generated/x/y")),
        ("move out of ignored", rename("node_modules/pkg", "pkg")), ("file moved out", write("pkg/lib/y.js")), ("move into ignored", rename("pkg", "node_modules/pkg2")),
        ("file moved in", write("node_modules/pkg2/lib/z")), ("link", lambda: (root / "link").symlink_to(root / "src")), ("dangling link", lambda: (root / "gone").symlink_to("nowhere")),
        ("through link", write("link/via")), ("unlink", lambda: (root / "link").unlink()), ("hard link", lambda: os.link(root / "src/main.rs", root / "hard")),
        ("backslash", folders("back\\slash")), ("in backslash", write("back\\slash/f\\g")), ("odd names", folders("sp ace", "uni-é-日本", "\U0010ff80\U0010ffff", "quote\"'")),
        ("in odd names", lambda: [(root / name / "f").write_text("x") for name in ("sp ace", "uni-é-日本", "\U0010ff80\U0010ffff", "quote\"'")]),
        ("raw names", lambda: [os.makedirs(raw + b"/" + name) for name in (b"raw\xff\x80", b"half\xf4\x8f\xbe", b"\xc3")]),
        ("in raw names", lambda: [open(raw + b"/" + name + b"/f", "wb").close() for name in (b"raw\xff\x80", b"half\xf4\x8f\xbe", b"\xc3")]),
        ("remove raw names", lambda: [shutil.rmtree(raw + b"/" + name) for name in (b"raw\xff\x80", b"half\xf4\x8f\xbe", b"\xc3")]),
        ("unreadable folder", lambda: (make(root / "locked/in"), (root / "locked").chmod(0))), ("readable again", lambda: (root / "locked").chmod(0o700)),
        ("special file", lambda: os.mkfifo(root / "pipe")), ("remove tree", remove("src")), ("swap", folders("s1/a", "s2/b")),
        ("swap folders", lambda: ((root / "s1").rename(root / "t"), (root / "s2").rename(root / "s1"), (root / "t").rename(root / "s2"))), ("after swap", write("s1/b/f")),
        # Git fills new folders at once, and a watcher sees only what follows its own watch on them.
        ("git folders", folders(*(".git/" + name for name in ("refs/heads", "refs/tags", "objects/info", "objects/pack", "info", "hooks", "branches", "logs/refs/heads")))),
        ("git init", lambda: git(root, env, "init", "-q")), ("commit", lambda: (git(root, env, "add", "hard"), git(root, env, "commit", "-qm", "one"))),
        ("git file", write(".git/custom")), ("git noise", write(".git/index.lock")), ("git logs", write(".git/logs/x")), ("git objects", write(".git/objects/zz")),
        ("ref", lambda: git(root, env, "branch", "topic")), ("gate", write(".git/poracode-heavy-gate/slot-0/heartbeat")),
        ("worktree folders", folders(".poracode/worktrees/one", ".git/worktrees")),
        ("worktree", lambda: git(root, env, "worktree", "add", "-q", str(root / ".poracode/worktrees/one"), "topic")), ("worktree file", write(".poracode/worktrees/one/f")),
        ("worktree metadata", write(".git/worktrees/one/custom")), ("worktree removal", lambda: git(root, env, "worktree", "remove", "--force", str(root / ".poracode/worktrees/one"))),
    ]


def changes(pair, root, env):
    project = root / "project"
    (project / "existing/deep").mkdir(parents=True)
    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "tree", project, ignore=["generated", "sub/x"])
        subscribe(pair, arms, "part", project, (("existing", "worktree"), ("existing/deep", "git")))
        for label, action in worktree_steps(project, env):
            observe(pair, label, arms, action)
        ask(pair, arms, "/v1/watch/unsubscribe", {"subscriptionId": "tree"})
        observe(pair, "half left", arms, lambda: (project / "existing/deep/f").write_text("x"))
        # The discovered Git directory is a watched root of this subscription.
        subscribe(pair, arms, "again", project)
        shutil.rmtree(project / ".git")
        end(arms, 2)


def late_git(pair, root, env):
    """A project that becomes a repository while it is watched."""
    project = root / "project"
    (project / "src").mkdir(parents=True)
    outside = root / "outside"
    git(root, env, "init", "-q", str(outside))
    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "s", project, ignore=[".git", "src"])
        steps = (("linked git folder", lambda: (project / ".git").symlink_to(outside / ".git")), ("through the link", lambda: (outside / ".git/custom").touch()),
                 ("link removed", lambda: (project / ".git").unlink()), ("init", lambda: git(project, env, "init", "-q")), ("custom", lambda: (project / ".git/custom").touch()),
                 ("head", lambda: (project / ".git/HEAD").write_text("ref: refs/heads/other\n")), ("ignored", lambda: (project / "src/x").touch()))
        for label, action in steps:
            observe(pair, label, arms, action)
        (project / ".git").rename(project / "old")
        end(arms, 2)


def linked(pair, root, env):
    main, checkout = root / "main", root / "checkout"
    main.mkdir()
    git(main, env, "init", "-q")
    git(main, env, "commit", "-q", "--allow-empty", "-m", "one")
    git(main, env, "worktree", "add", "-q", str(checkout))
    metadata = main / ".git/worktrees/checkout"
    pointer = (checkout / ".git").read_text()
    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "linked", checkout)
        steps = [("linked index", lambda: (metadata / "index").touch()), ("common ref", lambda: git(main, env, "branch", "side")),
                 ("other worktree", lambda: git(main, env, "worktree", "add", "-q", str(root / "other"))), ("other index", lambda: (main / ".git/worktrees/other/index").touch()),
                 ("linked commit", lambda: git(checkout, env, "commit", "-q", "--allow-empty", "-m", "two")),
                 ("pointer elsewhere", lambda: (checkout / ".git").write_text(f"gitdir: {main}/.git/worktrees/other\n")), ("pointer back", lambda: (checkout / ".git").write_text(pointer)),
                 ("relative pointer", lambda: (checkout / ".git").write_text("gitdir:  ../main/.git/worktrees/checkout  \n")), ("large pointer", lambda: (checkout / ".git").write_text(pointer + " " * 4096)),
                 ("no pointer", lambda: (checkout / ".git").unlink()), ("linked pointer file", lambda: (checkout / ".git").symlink_to(metadata / "gitdir")),
                 ("folder pointer", lambda: ((checkout / ".git").unlink(), (checkout / ".git").mkdir()))]
        for label, action in steps:
            observe(pair, label, arms, action)
        # The empty folder is now the watched Git directory.
        (checkout / ".git").rmdir()
        end(arms, 2)
    (checkout / ".git").write_text(pointer)
    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "linked", checkout)
        steps = [
                 ("commondir rewritten", lambda: (metadata / "commondir").write_text("../..\n")), ("commondir broken", lambda: (metadata / "commondir").write_text("/nowhere\n")),
                 ("commondir restored", lambda: ((metadata / "commondir").write_text("../..\n"), (checkout / ".git").write_text(pointer))),
                 ("wrong backlink", lambda: ((metadata / "gitdir").write_text("/another/.git\n"), (checkout / ".git").write_text(pointer))),
                 ("relative backlink", lambda: ((metadata / "gitdir").write_text(".git\n"), (checkout / ".git").write_text(pointer)))]
        for label, action in steps:
            observe(pair, label, arms, action)
        subscribe(pair, arms, "main", main)
        observe(pair, "both", arms, lambda: git(main, env, "branch", "third"))
        end(arms)


def losses(pair, root, env):
    def removed(folder):
        shutil.rmtree(folder)

    for index, (label, action) in enumerate((("removed", removed), ("renamed", lambda folder: folder.rename(folder.with_name("away"))), ("parent renamed", lambda folder: folder.parent.rename(root / f"away{index}")))):
        project = root / f"case{index}/project"
        (project / "a").mkdir(parents=True)
        with watchers(pair, root, env) as arms:
            subscribe(pair, arms, "s", project, (("", "worktree"), ("a", "git")))
            action(project)
            if label == "parent renamed":
                observe(pair, label, arms)
                end(arms)
            else:
                end(arms, 2)
        pair.record("watch.losses")


def overflow(pair, root, env):
    """A stopped arm misses events. It must register every folder again."""
    project = root / "project"
    (project / "a").mkdir(parents=True)
    limit = int(Path("/proc/sys/fs/inotify/max_queued_events").read_text())
    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "s", project)
        subscribe(pair, arms, "g", project, (("a", "git"),))
        for arm in arms:
            os.kill(arm.child.pid, signal.SIGSTOP)
        names = [str(project / name) for name in ("one", "two")]
        for name in names:
            Path(name).touch()
        # Equal neighbours are merged by the kernel, so alternate the files.
        for index in range(limit // 2 + 100):
            os.utime(names[index % 2])
            os.utime(names[(index + 1) % 2])
            os.utime(names[index % 2], (index, index))
        (project / "a/late/deep").mkdir(parents=True)
        for arm in arms:
            os.kill(arm.child.pid, signal.SIGCONT)
        observe(pair, "lost events", arms)
        observe(pair, "folder found after the loss", arms, lambda: (project / "a/late/deep/f").write_text("x"))
        end(arms)


def exhausted(pair, root, env):
    """A user namespace can lower its own watch limit."""
    prefix = next((command for command in (["unshare", "-Ur"], ["sudo", "-n", "unshare", "-Ur"])
                   if sp.run([*command, "sh", "-c", "echo 3 > /proc/sys/user/max_inotify_watches"], capture_output=True).returncode == 0), None)
    require(prefix, "no namespace with its own watch limit")
    project = root / "project"
    (project / "a").mkdir(parents=True)
    (project / "wide/b").mkdir(parents=True)
    for name in ("one", "two", "three"):
        (project / "wide" / name).mkdir()
    body = {"subscriptionId": "s", "projectRoot": str(project), "paths": [{"path": str(project), "scope": "worktree"}]}
    script = "echo 3 > /proc/sys/user/max_inotify_watches; exec \"$0\" --watch-v1"
    results = []
    # That namespace has no privilege over folders of the outer user.
    os.chmod(root, 0o755)
    for binary in (pair.rust, pair.blood):
        shutil.copy2(binary, root / "helper")
        with running([*prefix, "sh", "-c", script, str(root / "helper")], root, env) as child:
            arm = Watcher(child)
            replies = [json.loads(arm.ask("/v1/watch/subscribe", body)) for body in
                       (body, body | {"projectRoot": str(project / "a"), "paths": [{"path": str(project / "a"), "scope": "git"}]})]
            # Which folder failed depends on the order of a directory listing.
            replies[0]["message"] = re.sub(r"project/[\w/]+", "project/*", replies[0]["message"])
            time.sleep(QUIET)
            first = merged(arm.take())
            for name in ("n1", "n2", "n3"):
                (project / "a" / name).mkdir()
                time.sleep(0.05)
            child.wait(timeout=10)
            results.append((replies, first, child.returncode, child.stderr.read()))
        for name in ("n1", "n2", "n3"):
            (project / "a" / name).rmdir()
    identical("watch limit", *results)
    require(not results[0][0][0]["ok"] and results[0][0][1]["ok"] and results[0][2] == 2, f"limit not reached {results[0]}")
    pair.record("watch.limit", 4)


def wandering(pair, root, env, seed, steps):
    """Random folder changes, compared by reports and by watched folders."""
    rng = random.Random(seed)
    project = root / "project"
    project.mkdir()
    names = ("a", "b", "src", "node_modules", "dist", ".git", "target", "x-y", "debug", "worktrees", "refs", "objects", "HEAD", "generated")

    def folder():
        return Path(project, *rng.choices(names, k=rng.randint(0, 3)))

    def act():
        kind, one, two = rng.randrange(6), folder(), folder()
        with contextlib.suppress(OSError):
            if kind < 3:
                make(one / rng.choice(names))
            elif kind == 3:
                (one / "file").write_text(str(rng.random()))
            elif kind == 4 and one != project and two != project:
                one.rename(two / one.name)
            elif one != project:
                shutil.rmtree(one)

    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "s", project, ignore=["generated"])
        for step in range(steps):
            observe(pair, f"random {seed}/{step}", arms, act)
        end(arms)


def bursts(pair, root, env, seed):
    """Whole trees at once. Only the outcome is fixed, not what each arm saw on the way."""
    rng = random.Random(seed)
    project = root / "project"
    project.mkdir()
    with watchers(pair, root, env) as arms:
        subscribe(pair, arms, "s", project)
        for step in range(12):
            made = [project / f"t{step % 3}" / "/".join(rng.choices(("a", "b", "node_modules", "c"), k=rng.randint(1, 6))) for _ in range(150)]
            for folder in made:
                folder.mkdir(parents=True, exist_ok=True)
            if step % 3 == 2:
                (project / "t0").rename(project / f"moved{step}")
                shutil.rmtree(project / "t1")
            settle(arms)
            for arm in arms:
                require(merged(arm.take()), "burst went unreported")
            identical(f"burst {seed}/{step}", *(arm.watched() for arm in arms))
            pair.record("watch.bursts")
            probe = next(folder for folder in (project / f"moved{step}", project / "t0") if folder.exists())
            observe(pair, f"after burst {seed}/{step}", arms, lambda: (probe / "probe").touch())
        end(arms)


def run(pair):
    cases = [validation, framing, changes, late_git, linked, losses, overflow, exhausted, *((bursts, seed) for seed in range(2)), *((wandering, seed, 40) for seed in range(6))]

    def one(case):
        function, *args = case if isinstance(case, tuple) else (case,)
        with git_sandbox() as (root, env):
            function(pair, root, env, *args)

    # The cases mostly wait for a debounce, and each has its own tree.
    with futures.ThreadPoolExecutor(6) as pool:
        for done in [pool.submit(one, case) for case in cases]:
            done.result()
