"""Verify cleanup failure isolation in a separate, fault-injected build."""
import contextlib
from pathlib import Path
import shutil
import sqlite3

from build import blood, compiler_env, copy_workspace
from executor import PROOF, encoded, service
from lab import ROOT, TMP, WINDOWS, disposable, identical, require, sandbox
from verify_execd import launch, stream


def windows_drain():
    require(WINDOWS, "the completion-port fault applies only to Windows")
    TMP.mkdir(exist_ok=True)
    with disposable(None, "bh-") as work, sandbox("stalled-job") as (root, env):
        stage = Path(work).resolve() / "workspace"
        copy_workspace(stage)
        program = stage / "execd/child_windows.c"
        program.rename(program.with_name("original_child_windows.h"))
        shutil.copyfile(ROOT / "scripts/fixtures/stalled_job.c", program)
        binary = stage.parent / "stalled.exe"
        blood(compiler_env(stage.parent / "build"), "build", "execd.main", "--release", "-o", binary, cwd=stage)
        # Blood marks cached objects read-only, and Windows does not delete such files.
        for path in (stage.parent / "build").rglob("*"):
            path.chmod(0o700)
        directory = root / "store"
        with service(binary, directory, env, version=6, framing="flag") as owner:
            peer = owner.connect()
            peer.open()
            live, _ = launch(peer, root, env, "echo")
            stream(peer, live, 6, ack=True)
            stuck, _ = launch(peer, root, env, "once", "7461696c", seq=2, key="stalled")
            identical("unacknowledged bytes", b"tail", stream(peer, stuck, 4))
            identical("successful child exit", 0, peer.read("exited")["exitCode"])
            error = peer.read("error")
            identical("unconfirmed retirement", ("retirement", "retirement unconfirmed"),
                      (error["code"], error["detail"]))
            peer.send("renew", live)
            peer.read("renewed")
            peer.send("input", live, inputSeq=1, data=encoded(b"ok"))
            identical("second terminal still usable", b"ok", stream(peer, live, 2, 6, ack=True))
            peer.send("input", live, inputSeq=2, data=encoded(b"FINISH"))
            identical("unrelated child retirement", PROOF, peer.until("retired")[-1]["proof"])
            peer.close()
            peer = owner.connect(incarnation=2)
            records = peer.open()
            last = records[1]
            identical("saved tail", ("unresolved", "pending", 0, 4),
                      (last["state"], last["outputDisposition"], last["finalFromByte"], last["finalToByte"]))
            peer.send("collect-final", stuck, committedHighWaterByte=0)
            identical("nonfatal deadline replay", b"tail", stream(peer, stuck, 4))
            peer.send("output-ack", stuck, committedHighWaterByte=4)
            peer.send("shutdown")
            with contextlib.suppress(EOFError, ConnectionResetError, BrokenPipeError):
                raise AssertionError(f"unjoined worker acknowledged shutdown: {peer.read()['type']}")
            owner.wait(1)
        with contextlib.closing(sqlite3.connect(directory / "custody.sqlite3")) as db:
            identical("unjoined instance must remain unconfirmed", [(0,)], db.execute("SELECT closed FROM instances").fetchall())
            identical("unverified child cannot claim proof", ("unresolved", 0),
                      db.execute("SELECT state,proof FROM executions WHERE operation_seq=2").fetchone())
