"""Signed startup and export regressions, with optional private-host latency comparison."""
import argparse
import json
import os
from pathlib import Path
import signal
import statistics
import subprocess as sp
import sys
import tempfile
import threading
import time

from admin_host import Host, compact


class Starting(Host):
    """Report starting for exactly two describes. Refuse any early admin request."""
    probes = 0

    def send(self, request, status, body, proof):
        reply = json.loads(body)
        result = reply["result"]
        if "state" in result and self.probes < 2:
            self.probes += 1
            result["state"] = "starting"
            body = compact(reply).encode()
            proof = self.sign("response", [request.headers["authorization"], 200], body)
        elif "state" in result:
            self.probes += 1
        elif self.probes < 3:
            self.problems.append("early admin request")
        super().send(request, status, body, proof)


def environment(folder):
    return dict(HOME=str(folder), TMPDIR=str(folder), PATH="/usr/bin:/bin", PORACODE_BASE_DIR=str(folder / "p"),
                PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1")


def regression(cli, folder):
    env = environment(folder)
    reply = dict(formatVersion=1, scope="persisted-profile", projects=[], nextCursor=None)
    with Starting(folder / "p", {"projects-list": reply}) as host:
        out = sp.check_output([cli, "--data-dir", (folder / "p").resolve(), "projects", "list", "--json"],
                              env=env, timeout=5)
        assert json.loads(out) == reply and not host.problems and host.probes == 3 and len(host.commands) == 1
    meta = dict(formatVersion=1, scope="persisted-thread", threadId="test",
                exportId="11111111-1111-4111-8111-111111111111")
    for mode in ("old", "interrupt"):
        allocated = threading.Event()
        resume = threading.Event()

        def start(_):
            allocated.set()
            assert resume.wait(3)
            return dict(meta, format="poracode-session-json", chunkBytes=65536,
                        expiresAt="2027-01-01T00:00:00Z" if mode == "old" else 123)

        replies = {"sessions-export-start": start, "sessions-export-cancel": dict(meta, closed=True)}
        with Host(folder / "p", replies) as host:
            with sp.Popen([cli, "sessions", "export", "test"], env=env, stdout=sp.PIPE, stderr=sp.PIPE) as proc:
                assert allocated.wait(3)
                if mode == "interrupt":
                    proc.send_signal(signal.SIGINT)
                    time.sleep(.05)
                resume.set()
                out, err = proc.communicate(timeout=5)
                assert proc.returncode == 1 and not out and b"cleanup could not" not in err, err
            assert not host.problems and len(host.commands) == 2, host.commands
            assert host.commands[-1] == (13, dict(action="sessions-export-cancel", threadId="test",
                                                 exportId=meta["exportId"]))
    print("readiness and export cleanup passed")


def serve():
    profile = Path(os.environ["PORACODE_BASE_DIR"])

    def options(_):
        (profile.parent / "asked").write_text(str(time.monotonic_ns()))
        return dict(formatVersion=1, scope="controlled-run-options", projectId="p", agentKind="test",
                    models=[], approvalPolicies=[], sandboxModes=[])

    with Host(profile, {"run-options": options}):
        (profile.parent / "ready").write_text(str(time.monotonic_ns()))
        sys.stdin.read()


def measure(cli, root):
    with tempfile.TemporaryDirectory(dir=root) as name:
        folder = Path(name).resolve()
        helper = folder / "poracode-hostd"
        helper.write_text(f'#!{sys.executable}\nimport runpy\nimport sys\nsys.path.insert(0, {str(Path(__file__).resolve().parent)!r})\n'
                          f'runpy.run_path({str(Path(__file__).resolve())!r})["serve"]()\n')
        helper.chmod(0o700)
        env = dict(environment(folder), PORACODE_HOSTD_BIN=str(helper), PYTHONDONTWRITEBYTECODE="1")
        start = time.monotonic_ns()
        sp.run([cli, "run", "--standalone", "--options", "--project", "p", "--provider", "test"],
               env=env, check=True, stdout=sp.DEVNULL, timeout=10)
        asked = int((folder / "asked").read_text())
        return (asked - start) / 1e6, (asked - int((folder / "ready").read_text())) / 1e6


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    parser.add_argument("--before", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="poracode-ready-", dir="/tmp") as name:
        regression(args.cli.resolve(), Path(name))
        if args.before:
            values = {"before": [], "after": []}
            for i in range(11):
                order = [("before", args.before), ("after", args.cli)]
                for label, binary in order[::(-1 if i % 2 else 1)]:
                    values[label].append(measure(binary.resolve(), name))
            for label, samples in values.items():
                print(label, "median start→admin, ready→admin (ms)", [round(statistics.median(col), 2)
                                                                    for col in zip(*samples)])
