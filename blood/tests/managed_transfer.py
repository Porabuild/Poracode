"""Run native transfer code on a seeded, disposable standalone host."""
import base64
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from managed import REPO, TMP, isolated
from managed_attach import serving

sys.path.insert(0, str(REPO / "blood/scripts"))
from visual_fixture import seed

# Inject only into the disposable test package. The production binary has no
# chooser bypass or environment-controlled path for reading or writing files.
CASE = r'''
namespace shell_desktop

test "native package crosses chunk boundaries, cleans rejected staging and imports" {
    provide {std.sys.Host,Installation,transport_native.Network} {
        assert std.sys.Env.var("PORACODE_MOCK_AGENTS")==.Some("1")
        let m=ui_app.new(.Desktop,true)
        m.remote_session=true
        assert m.connection.install_contract(std.sys.Fs.read_text("contracts/v3.schema")?)
        m.connection.nonce="native-bundle"
        start_attached(mut m.connection,attach_pairing("")?)?
        let socket=synchronize(mut m,"","")?
        defer {transport_native.Socket.close(move socket)}
        let path="../thread.pctxfr"
        assert export_bundle(mut m.connection,"export-01","sample-tools",path)
        assert std.sys.Fs.lstat(path)?.len>protocol.THREAD_TRANSFER_CHUNK_MAX_BYTES
        for i in 0..4 {
            assert !import_bundle(mut m.connection,"rejected-$i","missing",path)?
        }
        assert import_bundle(mut m.connection,"import-01","smoke-project",path)?
    }
}
'''


def exercise(folder, database):
    base = folder / "transfer"
    owner_env = isolated(folder, base)
    fixture = folder / "seed"
    seed(fixture, owner_env, True)
    project = fixture / "project"
    # Avoid git transfer side effects. An ordinary project carries only the chat.
    shutil.rmtree(project / ".git")
    # Keep Git discovery inside this fixture, including in host subprocesses.
    (project / ".git").write_text("gitdir: ./missing-fixture-directory\n")
    owner_env["GIT_CEILING_DIRECTORIES"] = str(fixture)
    assert subprocess.run(["git", "rev-parse", "--is-inside-work-tree"],
                          cwd=project, env=owner_env, capture_output=True).returncode != 0
    root = Path(str(base) + ".host-v1")
    with serving(folder, owner_env, base):
        pass
    with sqlite3.connect(fixture / "data/state.sqlite") as db:
        # Keep each stream below the per-item cap while crossing 4 MiB
        # even after gzip compression of the archived message tape.
        expected = [base64.b64encode(os.urandom(655360)).decode() for _ in range(8)]
        db.execute("UPDATE thread_runtime_items SET position=12 WHERE thread_id='sample-tools' AND item_id='reply'")
        for index, text in enumerate(expected):
            db.execute("""INSERT INTO thread_runtime_items
                          (thread_id, item_id, position, type, state, payload, streams)
                          VALUES ('sample-tools', ?, ?, 'assistant_message', 'completed', NULL, ?)""",
                       (f"chunk-{index}", 4 + index, json.dumps({"assistant_text": text})))
        db.commit()
        with sqlite3.connect(root / "state.sqlite") as dest:
            db.backup(dest)
    work = folder / "blood"
    source = REPO / "blood"
    work.mkdir()
    for name in ("contracts", "libs", "packages", "tests/live"):
        shutil.copytree(source / name, work / name)
    for name in ("workspace.blood", "package.lock"):
        shutil.copyfile(source / name, work / name)
    fixtures = Path("protocol/remote/v3/fixtures")
    shutil.copytree(REPO / fixtures, folder / fixtures)
    test = Path("packages/shell_desktop/bundle_live_tests.blood")
    (work / test).write_text(CASE)
    quick = test.with_name("quick_native_tests.blood")
    shutil.copyfile(source / "tests/quick_window_native.blood", work / quick)
    env = dict(os.environ, PORACODE_BASE_DIR=str(base), PORACODE_MOCK_AGENTS="1",
               PORACODE_TELEMETRY_ENABLED="0", BLOOD_DB=str(database),
               BLOOD_NO_VERDICT_CACHE="1", BLOOD_CC=str(source / "scripts/blood-cc"))
    command = [shutil.which("blood"), "--db", str(database)]
    subprocess.run([*command, "load", "."], cwd=work, env=env, check=True)
    with serving(folder, owner_env, base):
        subprocess.run([*command, "test", "--guard", test, quick], cwd=work, env=env, check=True)
    with sqlite3.connect(root / "state.sqlite") as db:
        # Imported streams live in UTF-16 head blocks followed by text
        # chunks. The original seed column is deliberately empty on import.
        for index, original in enumerate(expected):
            identity = ("thread-import-01", f"chunk-{index}")
            blocks = db.execute("""SELECT b.data FROM thread_runtime_item_stream_head_blocks b
                JOIN thread_runtime_item_stream_heads h USING (head_id)
                WHERE h.thread_id=? AND h.item_id=? ORDER BY b.seq""", identity)
            head = b"".join(row[0] for row in blocks).decode("utf-16-le")
            chunks = db.execute("""SELECT text FROM thread_runtime_item_stream_chunks
                WHERE thread_id=? AND item_id=? AND stream='assistant_text' ORDER BY seq""", identity)
            tail = "".join(row[0] for row in chunks)
            assert head + tail == original, (index, len(head), len(tail))
    print("PASS  multi-chunk thread transfer, abort and readback")


if __name__ == "__main__":
    TMP.mkdir(parents=True, exist_ok=True)
    db_root = REPO / "tmp/blood-db"
    db_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="transfer-", dir=TMP) as area, \
            tempfile.TemporaryDirectory(prefix="transfer-", dir=db_root) as db:
        exercise(Path(area), Path(db))
