"""Compare every private mode of the WSL execution service."""
import concurrent.futures as futures
import time

import wsl_bridge
import wsl_commands
import wsl_daemon
import wsl_watch
from lab import require


def benchmark(binary, root, env):
    """Run short programs with captured output through one command service."""
    programs = 150
    body = dict(command="/bin/sh", cwd="/", args=["-c", "cat; echo done >&2"], input="x" * 65536)
    with wsl_commands.service(binary, root, env) as peer:
        start = time.perf_counter_ns()
        for _ in range(programs):
            reply = peer.ask("/v1/process/exec", body)
            require(len(str(reply)) > 65536, f"incomplete result: {str(reply)[:200]}")
        elapsed = (time.perf_counter_ns() - start) / 1e9
    return "programs_per_s", programs / elapsed


def run(pair):
    # Mostly waits, and each mode has its own processes and directories.
    with futures.ThreadPoolExecutor(2) as pool:
        for job in [pool.submit(mode.run, pair) for mode in (wsl_commands, wsl_watch, wsl_daemon, wsl_bridge)]:
            job.result()
