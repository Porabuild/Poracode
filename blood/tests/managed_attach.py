"""Real client-only startup, broker, delegated lifecycle and idle regression checks."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time

from managed import APP, HOST, TMP, children, isolated, read_record


def wait_for(predicate, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError("Desktop condition did not settle")


@contextmanager
def process(args, folder, env, **options):
    child = subprocess.Popen(args, cwd=folder, env=env, **options)
    try:
        yield child
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def pair(folder, root, env):
    result = subprocess.run([HOST, "--ssh-pair", "--root", root], cwd=folder, env=env,
                            capture_output=True, timeout=10)
    assert result.returncode == 0
    return json.loads(result.stdout)["pairingUrl"]


def run(folder, env, args, success=True, data=None, *, stdin=None):
    child = subprocess.run([APP, *args], input=data, stdin=stdin, capture_output=True,
                           cwd=folder, env=env, timeout=40)
    for marker in (b"#token=", b"pairingUrl", b"refreshToken", b"accessToken", b"fwt="):
        assert marker not in child.stderr + child.stdout
    assert (child.returncode == 0) == success, (child.returncode, child.stderr[:200])
    return child.stdout


def brokers(folder, env):
    for url in ("file:///tmp/file", "javascript:void(0)", "http://localhost:3000",
                "custom:run", "https://a@b", "mailto:a@b?attach=file:///a"):
        run(folder, env, ["--open-external", url], False)
    for unsafe in ("relative", "file:///tmp", "/tmp/../tmp", "--help"):
        run(folder, env, ["--reveal", unsafe], False)
    if os.name == "posix":
        # No OS handler is invoked. A private executable records literal arguments.
        output = folder / "result"
        program = folder / "test tool"
        program.write_text('#!/bin/sh\ntest -z "$PORACODE_ATTACH_URL" || exit 1\nprintf "%s\\n" "$#" "$1" "$PWD" > "$HOME/result"\n')
        program.chmod(0o700)
        picked = folder / "Ω $(touch injected)"
        picked.touch()
        run(folder, dict(env, PORACODE_EDITOR=str(program), PORACODE_ATTACH_URL="private"), ["--open-editor", picked])
        wait_for(lambda: output.exists() and output.stat().st_size)
        assert output.read_text().splitlines()[:2] == ["1", str(picked)]
        assert not (folder / "injected").exists()
        output.unlink()
        entry = folder / "linked tool"
        entry.symlink_to(program)
        linked_target = folder / "linked target"
        linked_target.symlink_to(picked)
        run(folder, dict(env, PORACODE_EDITOR=str(entry)), ["--open-editor", linked_target], False)
        run(folder, dict(env, PORACODE_EDITOR=str(entry)), ["--open-editor", picked])
        wait_for(lambda: output.exists() and output.stat().st_size)
        assert output.read_text().splitlines()[:2] == ["1", str(picked)]
        output.unlink()
        run(folder, dict(env, PORACODE_TERMINAL=str(entry)), ["--open-terminal", folder])
        wait_for(lambda: output.exists() and output.stat().st_size)
        assert output.read_text().splitlines() == ["0", "", str(folder)]
        run(folder, dict(env, PORACODE_EDITOR="relative"), ["--open-editor", picked], False)
    print("PASS  local brokers, literal arguments and scheme refusals")


def cpu(pid):
    row = subprocess.check_output(["ps", "-p", str(pid), "-o", "time=,rss="], text=True)
    stamp, rss = row.split()
    seconds = 0.0
    for part in stamp.split(":"):
        seconds = seconds * 60 + float(part)
    return seconds, int(rss)


def idle(child, log):
    wait_for(lambda: b"ui metal trace:" in log.read_bytes())
    time.sleep(3)
    before, initial = cpu(child.pid)
    assert b"Poracode frame submit" in log.read_bytes()
    baseline = log.stat().st_size
    start = time.monotonic()
    time.sleep(10)
    after, resident = cpu(child.pid)
    elapsed = time.monotonic() - start
    interval = log.read_bytes()[baseline:]
    frames = interval.count(b"Poracode frame submit")
    batches = interval.count(b"ui metal trace:")
    percent = 100 * (after - before) / elapsed
    print(f"{Path(child.args[0]).name} idle {elapsed:.2f}s CPU {percent:.2f}% RSS {initial} -> {resident} KiB submits {frames} Metal batches {batches}")
    assert child.poll() is None and frames == batches == 0 and percent < 1.0


def attached_idle(folder, env):
    log = folder / "standalone-trace"
    with log.open("wb") as stream, process([APP, "--attach"], folder,
            dict(env, BLOOD_UI_METAL_TRACE="2", PORACODE_BLOOD_TRACE_FRAMES="1"), stdout=subprocess.DEVNULL, stderr=stream) as child:
        idle(child, log)
        assert not children(child.pid)


def bootstrap_eof(folder, env, root, args):
    assert not run(folder, env, args, False, b"")
    # Both pipe EOF and redirected file EOF terminate a final JSON record.
    for source in ("pipe", "disk"):
        boot = json.dumps(dict(type="bootstrap", protocolVersion=1, pairingUrl=pair(folder, root, env))).encode()
        if source == "pipe":
            run(folder, env, args, data=boot)
        else:
            with tempfile.TemporaryFile(dir=folder) as stream:
                stream.write(boot)
                stream.seek(0)
                run(folder, env, args, stdin=stream)
    print("PASS  bootstrap at pipe and file EOF without a newline")


def delegated(folder, env, root):
    env = dict(env, PORACODE_HOST_OWNER_LEASE="delegated-client", BLOOD_UI_METAL_TRACE="2", PORACODE_BLOOD_TRACE_FRAMES="1")
    args = ["--managed-desktop", "--protocol-version", "1", "--parent-pid", str(os.getpid()),
            "--start-hidden", "--profile-namespace", str(folder / "client")]
    bootstrap_eof(folder, env, root, args)
    if os.name != "posix":
        return
    assert not run(folder, env, args, False, b'{"type":"focus"}\n')
    with process([APP, *args], folder, env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                 stderr=subprocess.DEVNULL) as rejected:
        rejected.stdin.write(b'{"type":"bootstrap","protocolVersion":1,'
                             b'"pairingUrl":"http://127.0.0.1:1/#token=invalid"}\n')
        rejected.stdin.flush()
        assert rejected.wait(timeout=8) == 1 and not rejected.stdout.read()
    link = pair(folder, root, env)
    boot = json.dumps(dict(type="bootstrap", protocolVersion=1, pairingUrl=link)).encode()
    log = folder / "trace"
    # Exercise the staged binary name and sibling asset search as Electron does.
    frontend = folder / "darwin-arm64" / "poracode-blood-frontend"
    frontend.parent.mkdir()
    os.link(APP, frontend)
    (folder / "assets").symlink_to(APP.parent, target_is_directory=True)
    with log.open("wb") as stream, process([frontend, *args], folder, env, stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=stream) as child:
        child.stdin.write(boot[:14])
        child.stdin.flush()
        child.stdin.write(boot[14:] + b'\r\n{"type":"focus"}\n')
        child.stdin.flush()
        assert select.select([child.stdout], [], [], 10)[0]
        ready = json.loads(child.stdout.readline())
        assert ready == dict(type="ready", protocolVersion=1, pid=child.pid)
        assert not children(child.pid)
        if sys.platform == "darwin":
            idle(child, log)
        child.stdin.write(b"x" * 17000 + b'\n{"type":"focus"}\n')
        child.stdin.close()
        assert child.wait(timeout=8) == 0
        assert not child.stdout.read()
        assert link.encode() not in log.read_bytes()
    print("PASS  delegated bootstrap, focus, idle and clean EOF")

    # The writer stays open here when the launcher exits. EOF cannot rescue a
    # missing watchdog. Only the private child of this test may be terminated.
    launcher = """import os, subprocess, sys
p = subprocess.Popen([sys.argv[1], '--managed-desktop', '--protocol-version', '1',
                      '--parent-pid', str(os.getpid()), '--start-hidden'], stdout=subprocess.PIPE)
print(p.pid, flush=True)
print('ready' if p.stdout.readline() else 'failed', flush=True)
"""
    boot = json.dumps(dict(type="bootstrap", protocolVersion=1, pairingUrl=pair(folder, root, env)))
    with process([sys.executable, "-c", launcher, APP], folder, env, stdin=subprocess.PIPE,
                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0) as parent:
        parent.stdin.write((boot + "\n").encode())
        parent.stdin.flush()
        pid = int(parent.stdout.readline())
        try:
            assert select.select([parent.stdout], [], [], 12)[0]
            assert parent.stdout.readline() == b"ready\n"
            assert parent.wait(timeout=3) == 0
            wait_for(lambda: subprocess.run(["ps", "-p", str(pid)], capture_output=True).returncode != 0, 8)
        finally:
            parent.stdin.close()
            name = subprocess.run(["ps", "-p", str(pid), "-o", "comm="], capture_output=True, text=True)
            if Path(name.stdout.strip()).name == APP.name:
                os.kill(pid, signal.SIGTERM)
    print("PASS  parent exit with inherited writer")


@contextmanager
def serving(folder, env, base):
    root = Path(str(base) + ".host-v1")
    cli = HOST.with_name("poracode-cli")
    command = [cli, "serve", "--no-open", "--host-mode", "cli"] if cli.exists() else [
        HOST, "--serve", "--root", root, "--profile-namespace", base, "--host-mode", "cli", "--host-control"]
    command += ["--host", "127.0.0.1", "--port", "0"]
    with process(command, folder, dict(env, PORACODE_HOSTD_BIN=str(HOST)),
                 stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as owner:
        def ready():
            if owner.poll() is not None:
                raise RuntimeError("Standalone owner exited during startup")
            if not (root / "host-control.json").exists():
                return False
            status = subprocess.run([HOST, "--ssh-owner-status", "--root", root], capture_output=True,
                                    cwd=folder, env=env, timeout=6)
            return status.returncode == 0 and status.stdout.split(b"port=")[-1].strip().isdigit()

        wait_for(ready)
        yield owner


def exercise(folder):
    base = folder / "Serve Ω"
    root = Path(str(base) + ".host-v1")
    env = isolated(folder, base)
    brokers(folder, env)
    for args, url in [(["--attach"], None), (["--attach="], None),
                      ([], "javascript:alert(1)"), ([], "http://remote.test/#token=bad")]:
        run(folder, env if url is None else dict(env, PORACODE_ATTACH_URL=url), args, False)
    assert not base.exists() and not root.exists() and not list(folder.glob("*.host-owner*"))
    # The news ticker intentionally rotates every five seconds. Select a
    # static workspace while the fixture owner is stopped for the idle test.
    with serving(folder, env, base):
        pass
    settings = root / "settings.json"
    values = read_record(settings) if settings.exists() else {}
    values["newsLineEnabled"] = False
    settings.write_text(json.dumps(values))
    with serving(folder, env, base) as owner:
        control = root / "host-control.json"
        if os.name == "posix":
            control.chmod(0o644)
            try:
                run(folder, env, ["--attach", "--snap", folder / "refused.png"], False)
            finally:
                control.chmod(0o600)
        files = [control, root / "host-root.json", root / ".host-owner.json", Path(str(base)+".host-owner.json")]
        snapshot = [(f.stat().st_mtime_ns, f.read_bytes()) for f in files]
        generation = read_record(control)["ownerGeneration"]
        launches = {
            "discovery": env,
            "suffixed": dict(env, PORACODE_BASE_DIR=str(root)),
            "trailing": dict(env, PORACODE_BASE_DIR=f" {root}{os.sep} "),
            "argument": env,
            "environment": env,
        }
        if os.name == "posix":
            alias = folder / "alias"
            alias.symlink_to(folder, target_is_directory=True)
            launches["ancestor"] = dict(env, PORACODE_BASE_DIR=str(alias / base.name) + "/")
            redirected = folder / "redirected"
            Path(str(redirected) + ".host-v1").symlink_to(root, target_is_directory=True)
            Path(str(redirected) + ".host-owner.json").write_bytes(files[-1].read_bytes())
            run(folder, dict(env, PORACODE_BASE_DIR=str(redirected)),
                ["--attach", "--snap", folder / "refused.png"], False)
        for source, launch in launches.items():
            args = ["--attach"]
            if source == "argument":
                args.append(pair(folder, root, env))
            if source == "environment":
                launch = dict(env, PORACODE_ATTACH_URL=pair(folder, root, env))
                args = []
            target = folder / (source + ".png")
            assert b"Protocol 17" in run(folder, launch, [*args, "--snap", target])
            assert target.read_bytes().startswith(b"\x89PNG")
            assert owner.poll() is None and read_record(control)["ownerGeneration"] == generation
        print("PASS  standalone attach, pairing URL, environment and reattach")
        if sys.platform == "darwin":
            attached_idle(folder, env)
        delegated(folder, env, root)
        assert snapshot == [(f.stat().st_mtime_ns, f.read_bytes()) for f in files]
        assert owner.poll() is None
        print("PASS  unchanged live owner generation, discovery and manifests")


if __name__ == "__main__":
    TMP.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="shell-", dir=TMP) as area:
        exercise(Path(area))
