"""Seed a disposable mock profile before launching the sole managed writer."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import os
import shutil
import sys
import sqlite3
import subprocess
import time

REPO = Path(__file__).resolve().parents[2]
SCRIPTS = REPO / ".agents/skills/interactive-testing/scripts"
FIXTURES = REPO / "protocol/remote/v3/fixtures"


def discovery_source() -> str:
    return (REPO / "native/hostd/src/native_supervisor/mcp/discovery.rs").read_text()


def seed_discovery(home: Path):
    # Use one of the owner's own JSON source declarations. The session owns
    # a fresh mock HOME, with no external service credentials or executable.
    declarations = discovery_source().split("const USER_SOURCES_FIRST:", 1)[1]
    source = re.search(r'json_source\("[^"]+", "[^"]+", &\["(\.[a-z0-9-]+\.json)"\]\)', declarations)
    if not source:
        raise ValueError("No compatible managed discovery fixture source")
    with (home / source[1]).open("x", encoding="utf-8") as file:
        json.dump({"mcpServers": {
            name: {"command": "fixture-only", "args": [], "disabled": True}
            for name in ("Workspace", "Reports")
        }}, file)


def discovery_environment(env: dict[str, str]):
    # Drop every ambient user-source override recognized by the owner.
    # Otherwise a provider-specific config path could escape mock HOME.
    keys = set(re.findall(r'(?:moved_by: Some\(\(|set\(env, )"([A-Z_0-9]+)"', discovery_source()))
    if not keys:
        raise ValueError("Missing discovery override declarations")
    return {k: v for k, v in env.items() if k not in keys}


def seed(root: Path, env: dict[str, str], rich: bool, workflow=False, servers=False, archived=False, prompts=False):
    # This function only operates on a fresh directory made by this run.
    root.mkdir(exist_ok=False)
    for name in ("project", "home", "local-app-data", "roaming-app-data", "artifacts"):
        (root / name).mkdir()
    if servers:
        seed_discovery(root / "home")
    project = root / "project"
    data = root / "data"
    (project / "hello.txt").write_text("fixture data\n", encoding="utf-8")
    (project / "README.md").write_text("# Workspace\n\nUse the selected worktree.\n", encoding="utf-8")

    def git(*args):
        subprocess.run(["git", *args], env=env, cwd=project, check=True, capture_output=True)

    # Fixture transcripts belong to the initial tree. Otherwise merely
    # capturing a workflow changes Git counts on every other surface.
    payload = workflow_transcripts(project) if workflow else None
    git("init", "--quiet", "-b", "master")
    git("add", "hello.txt", "README.md")
    if payload is not None:
        git("add", "--", ".test-runtime")
    git("-c", "user.name=Example", "-c", "user.email=example@invalid.test", "commit", "-qm", "Initial project")
    subprocess.run(["node", "--no-warnings", str(SCRIPTS / "seed-poracode-smoke-db.mjs"),
                    "--baseDir", str(data), "--projectDir", str(project), "--fork-fixture", "--reset"],
                   env=env, cwd=REPO, check=True, capture_output=True)
    db = sqlite3.connect(data / "state.sqlite")
    try:
        with db:
            date = "2026-10-20T10:02:02.000Z"
            db.execute("UPDATE threads SET created_at=?, updated_at=?", (date, date))
            db.execute("UPDATE projects SET created_at=?", (date,))
            if servers:
                # The smoke seeder intentionally creates a legacy database.
                # Match migration 24 before writing the isolated project rows.
                if "mcp_servers" not in {row[1] for row in db.execute("PRAGMA table_info(projects)")}:
                    db.execute("ALTER TABLE projects ADD COLUMN mcp_servers TEXT")
                bindings=[{
                    "id": "sample-"+name.lower(), "name": name, "description": "",
                    "enabled": enabled, "timeoutMs": 30000,
                    "transport": {"type":"stdio","command":"fixture-only","args":[],"env":{}},
                } for name,enabled in (("Documents",True),("Issues",False))]
                changed=db.execute("UPDATE projects SET mcp_servers=? WHERE id='smoke-project'",
                                   (json.dumps(bindings),)).rowcount
                if changed!=1:
                    raise ValueError("Missing server fixture project")
            if archived:
                seed_archive(db)
            if rich:
                seed_tools(db, date)
            if prompts:
                seed_prompts(db, date)
            if payload is not None:
                seed_workflow(db, payload, date)
    finally:
        db.close()


def seed_context(fixture: Path):
    """Populate only the seeded tools history, before starting its isolated owner."""
    usage = {"usedTokens": 71000, "maxTokens": 200000,
             "breakdown": [{"id": "input", "label": "Input", "tokens": 71000}]}
    db = sqlite3.connect(fixture / "data/state.sqlite")
    try:
        with db:
            if db.execute("SELECT COUNT(*) FROM threads WHERE id='sample-tools'").fetchone()[0] != 1:
                raise ValueError("Missing context fixture thread")
            db.execute("CREATE TABLE IF NOT EXISTS thread_context_usage ("
                       "thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, "
                       "usage TEXT NOT NULL)")
            db.execute("INSERT INTO thread_context_usage(thread_id, usage) VALUES (?,?) "
                       "ON CONFLICT(thread_id) DO UPDATE SET usage=excluded.usage",
                       ("sample-tools", json.dumps(usage)))
    finally:
        db.close()


def seed_usage_cache(data: Path):
    """Provide one deterministic reading to a new mock owner's cache."""
    source = (REPO / "native/hostd/src/native_supervisor/usage/mod.rs").read_text()
    if not re.search(r"pub const USAGE_CACHE_VERSION: u32 = 24;", source):
        raise ValueError("Check the fixture against the host usage cache version")
    agent = json.loads((FIXTURES / "thread-history.json").read_text())["thread"]["agentKind"]
    record = {
        "providerId": agent, "status": "ok", "fetchedAt": 1792490520000,
        "windows": [{"id": "daily", "label": "Daily", "usedPercent": 37.5}],
    }
    folder = data / "cache"
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / "usage-cache.json").open("x", encoding="utf-8") as file:
        json.dump({"version": 24, "snapshots": [record]}, file)


def seed_archive(db: sqlite3.Connection):
    """Two independent, inert fixture rows on different local days."""
    # The real startup sweep purges threads after 30 days. Anchor both
    # rows to this run's UTC day and keep the clock and interval fixed.
    today = datetime.now(timezone.utc).date()
    for position, (key, title, stamp) in enumerate((
        ("archive-latest", "Organize project notes", f"{today - timedelta(days=2)}T13:42:00.000Z"),
        ("archive-old", "Review the garden plan", f"{today - timedelta(days=5)}T09:18:00.000Z"),
    ), 10):
        count = db.execute("""INSERT INTO threads (id, project_id, title, agent_kind, config, status,
            attention, can_resume_with_config, presentation_mode, created_at, updated_at, sort_order,
            archived, archived_at)
            SELECT ?, project_id, ?, agent_kind, config, 'inactive', 'none', 1, 'gui', ?, ?, ?, 1, ?
            FROM threads WHERE id='smoke-fork-source'""",
            (key, title, stamp, stamp, position, stamp)).rowcount
        if count != 1:
            raise RuntimeError("The archived thread source row must exist")


def seed_tools(db: sqlite3.Connection, date: str):
    sample = json.loads((FIXTURES / "client-transient-tool-presentations.json").read_text())
    events = sample["events"]
    command = {**events[0]["payload"], **events[2]["payload"]}
    db.execute("""INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                can_resume_with_config, presentation_mode, created_at, updated_at, sort_order)
                SELECT 'sample-tools', project_id, 'Workspace review', agent_kind, config,
                'inactive', 'none', 1, 'gui', ?, ?, 1 FROM threads WHERE id='smoke-fork-source'""",
               (date, date))
    rows = [
        ("request", "user_message", {"content": [{"kind": "text", "text": "Check the draft handling."}]}, {}),
        ("read", "command_execution", command, {"command_output": events[1]["delta"]}),
        ("search", "mcp_tool_call", events[3]["payload"], {}),
        ("edit", "file_change", {"path": "hello.txt", "changeKind": "edit", "status": "success",
                                 "diffSummary": {"added": 2, "removed": 0}},
         {"file_change_output": "diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1,3 @@\n fixture data\n+\n+Use the worktree selected in the draft.\n"}),
        ("reply", "assistant_message", None,
         {"assistant_text": "The **draft** stays with its worktree.\n\n- Preserve the selection\n- Keep the message\n\n```ts\nconst draft = drafts.get(threadId)\n```"}),
    ]
    for pos, (key, kind, payload, streams) in enumerate(rows):
        db.execute("""INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
                     VALUES ('sample-tools', ?, ?, ?, 'completed', ?, ?)""",
                   (key, pos, kind, None if payload is None else json.dumps(payload), json.dumps(streams)))
    db.execute("""INSERT INTO thread_completed_turns VALUES ('sample-tools',0,'2026-10-20T10:02:00.000Z',?,'reply')""",
               (date,))


def seed_prompts(db: sqlite3.Connection, date: str):
    db.execute("""INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                can_resume_with_config, presentation_mode, created_at, updated_at, sort_order)
                SELECT 'sample-prompts', project_id, 'Prompt rail', agent_kind, config,
                'inactive', 'none', 1, 'gui', ?, ?, 3 FROM threads WHERE id='smoke-fork-source'""",
               (date, date))
    turns = [
        ("p1", "a1", "Check the draft state.", "The draft keeps its selected worktree."),
        ("p2", "a2", "Review the sidebar order.", "Pinned threads remain at the top of the list."),
        ("p3", "a3", "Summarize the test plan.", "All layout breakpoints are covered in the capture."),
    ]
    for turn, (user_id, reply_id, prompt, reply) in enumerate(turns):
        pos = turn * 2
        db.execute("""INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
                     VALUES ('sample-prompts', ?, ?, 'user_message', 'completed', ?, '{}')""",
                   (user_id, pos, json.dumps({"content": [{"kind": "text", "text": prompt}]})))
        db.execute("""INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
                     VALUES ('sample-prompts', ?, ?, 'assistant_message', 'completed', NULL, ?)""",
                   (reply_id, pos + 1, json.dumps({"assistant_text": reply})))
        ended = date if turn == len(turns) - 1 else f"2026-10-20T10:0{turn}:30.000Z"
        db.execute("""INSERT INTO thread_completed_turns VALUES ('sample-prompts', ?, ?, ?, ?)""",
                   (turn, f"2026-10-20T10:0{turn}:00.000Z", ended, reply_id))


def launch(root: Path, env: dict[str,str], log: Path):
    with log.open("w") as stream:
        return subprocess.Popen(["node", str(SCRIPTS / "run-poracode-smoke.mjs"), "--launch-only",
                                 "--new", "--mode", "mock", "--root", str(root), "--reuse-fixture"],
                                cwd=REPO, env=discovery_environment(env), stdin=subprocess.DEVNULL,
                                stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)


def ready(owner: subprocess.Popen, session: Path):
    deadline = time.monotonic() + 180
    while owner.poll() is None and time.monotonic() < deadline:
        if session.is_file():
            descriptor = json.loads(session.read_text())
            if descriptor["ownerPid"] != owner.pid:
                raise RuntimeError("The mock owner changed")
            if descriptor["state"] == "ready":
                return
            if descriptor["state"] == "failed":
                break
        time.sleep(0.25)
    raise RuntimeError("The managed mock app did not become ready. See tmp/blood/visual-launch.log")


def workflow_transcripts(project: Path) -> dict:
    """Persist an authorized, already-finished run. Never start a provider."""
    session = project / ".test-runtime"
    run_id = "run-1"
    directory = session / "subagents/workflows" / run_id
    directory.mkdir(parents=True)
    (session / "workflows").mkdir()
    phases = [{"title": "Build"}, {"title": "Verify"}]
    progress = []
    for key, name, phase, prompt, answer in [
        ("a1", "Builder", "Build", "Inspect the draft", "The draft is intact."),
        ("a2", "Reviewer", "Verify", "Check the result", "All checks passed."),
    ]:
        progress.append({"type": "workflow_agent", "agentId": key, "phaseTitle": phase,
                         "state": "done", "label": name})
        lines = [
            {"type": "user", "message": {"content": prompt}},
            {"type": "assistant", "message": {"model": "sample", "content": [{"type": "text", "text": answer}]}},
        ]
        (directory / f"agent-{key}.jsonl").write_text("\n".join(map(json.dumps, lines))+"\n")
    manifest = {"runId": run_id, "status": "completed", "phases": phases, "workflowProgress": progress}
    (session / f"workflows/{run_id}.json").write_text(json.dumps(manifest))
    metadata = {"runId": run_id, "transcriptDir": str(directory), "summary": "Check the draft"}
    return {"name": "Workflow", "status": "success", "isSubAgent": True, "workflow": metadata,
            "args": {"description": "Check the draft"}, "result": "Review finished."}


def seed_workflow(db: sqlite3.Connection, payload: dict, date: str):
    db.execute("""INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                can_resume_with_config, presentation_mode, created_at, updated_at, sort_order)
                SELECT 'sample-workflow', project_id, 'Draft workflow', agent_kind, config,
                'inactive', 'none', 1, 'gui', ?, ?, 2 FROM threads WHERE id='smoke-fork-source'""",
               (date, date))
    db.execute("""INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
                  VALUES ('sample-workflow','workflow-call',0,'tool_call','completed',?,'{}')""",
               (json.dumps(payload),))


def seed_catalog(root: Path):
    """Place a real manual-order tail beyond the bounded shell page before launch."""
    db = sqlite3.connect(root / "data/state.sqlite")
    try:
        with db:
            for index in range(107):
                db.execute("""
                    INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention,
                        can_resume_with_config, presentation_mode, created_at, updated_at, sort_order)
                    SELECT ?,project_id,?,agent_kind,config,'inactive','none',1,'gui',created_at,updated_at,?
                    FROM threads WHERE id='smoke-fork-source'""",
                    (f"ordered-{index}", f"Manual {index}", index + 10))
            if db.execute("SELECT COUNT(*) FROM threads WHERE id LIKE 'ordered-%'").fetchone()[0] != 107:
                raise RuntimeError("The isolated source thread is missing")
    finally:
        db.close()


def seed_review(home: Path, project: Path, env: dict[str, str]) -> dict[str, str]:
    """Install a read-only forge inside a fresh, session-owned home."""
    if home.is_symlink() or project.is_symlink() or not (project / ".git").is_dir():
        raise ValueError("A disposable project and home are required")
    root = home.resolve()
    repo = project.resolve()
    if "tmp" not in root.parts or not (root.is_relative_to(repo.parent) or repo.is_relative_to(root)):
        raise ValueError("Only a shared disposable root can host the CLI fixture")
    # Keep both the service's launch environment and its login shell inside
    # the fixture. Refuse an existing profile and verify the actual command
    # before configuring a remote, even on developer machines with a CLI.
    tools = root / "review-tools"
    tools.mkdir(mode=0o700)
    cli = tools / ("gh.cmd" if os.name == "nt" else "gh")
    source = REPO / "blood/tests/forge-read.py"
    if os.name == "nt":
        shutil.copyfile(source, tools / "forge-read.py")
        cli.write_text(f'@"{sys.executable}" "%~dp0forge-read.py" %*\n')
    else:
        shutil.copyfile(source, cli)
        cli.chmod(0o700)
        with (root / ".bash_profile").open("x", encoding="utf-8") as shell:
            shell.write('export PATH="$HOME/review-tools:/usr/bin:/bin:/usr/sbin:/sbin"\n')
    local = dict(PATH=str(tools)+os.pathsep+env.get("PATH",""),
                 GH_CONFIG_DIR=str(tools/"config"), DIRENV_DISABLE="1",
                 GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0", NO_PROXY="localhost,127.0.0.1,::1")
    if os.name != "nt":
        local["SHELL"] = "/bin/bash"
    test = {**env, **local, "HOME": str(root), "USERPROFILE": str(root)}
    if os.name != "nt":
        located = subprocess.run(["/bin/bash", "-lic", "command -v gh"], cwd=root,
                                 env=test, capture_output=True, check=True, text=True)
        if Path(located.stdout.strip()).resolve() != cli:
            raise RuntimeError("The mock owner's shell must use the fixture CLI")
    elif not shutil.which("gh", path=local["PATH"]) == str(cli):
        raise RuntimeError("The mock user's PATH must resolve the fixture CLI")
    # The fixture has no network operations. Block Git transports other
    # than local files and direct external HTTP(S) to a closed local port.
    for field in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        local[field] = "http://127.0.0.1:1"
    subprocess.run(["git","remote","add","origin","https://github.com/example/garden.git"],
                   cwd=repo,env={**test,**local},check=True,capture_output=True)
    return local


def seed_automation(root):
    """Match migration 21 in this legacy seed. Never schedule a live execution."""
    from contextlib import closing
    with closing(sqlite3.connect(root / "data/state.sqlite")) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS scheduled_tasks (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, agent_kind TEXT NOT NULL,
            config TEXT NOT NULL, recurrence TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
            next_run_at TEXT, last_run_at TEXT, last_completed_at TEXT, last_status TEXT NOT NULL DEFAULT 'never',
            last_result TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)""")
        db.execute("""INSERT INTO scheduled_tasks
            (id,name,prompt,agent_kind,config,recurrence,enabled,created_at,updated_at)
            SELECT 'be6592ea-7242-4c57-b285-148dc9043317','Garden notes','Review notes',agent_kind,config,?,0,created_at,updated_at
            FROM threads WHERE id='smoke-fork-source'""",
            (json.dumps(dict(kind="weekly", days=[1], time="09:00", timeZone="UTC")),))


def ensure_deep():
    """Stage a test-only dispatcher next to the stock private-pipe capture binary."""
    import hashlib
    import inspect
    import tempfile
    import kit_build
    import build
    source = REPO / "blood/tests/deep_scenes.blood"
    key = hashlib.sha256(source.read_bytes() + inspect.getsource(ensure_deep).encode() +
                         kit_build.fingerprint().encode()).hexdigest()
    dest = kit_build.DEST / "deep"
    stamp = dest.with_suffix(".sha256")
    if dest.exists() and stamp.exists() and stamp.read_text() == key:
        return
    with tempfile.TemporaryDirectory(prefix="poracode-deep-") as work:
        root = Path(work) / "fixture"
        root.mkdir()
        kit_build.fixture(root)
        shell = root / "packages/shell_desktop"
        shutil.copyfile(source, shell / source.name)
        # Select a real conversation after the private client's first catalog.
        # The production window, event loop and paint paths stay in control.
        worker = shell / "worker.blood"
        content = build.replace(worker.read_text(), "    let ready_sent = false",
            '''    let ready_sent = false
    let chrome_case=std.sys.Env.var("VISUAL_CHROME") ?? ""
    let chrome_ready=false''')
        worker.write_text(build.replace(content, "            model.reconcile()", '''            model.reconcile()
            if !chrome_ready && !chrome_case.is_empty() && model.connection.phase==.Live &&
                model.connection.workspace.threads.find_index({ row => row.id=="smoke-fork-source" }) is .Some(index) {
                model.conversation(index)
                if model.sidebar==(chrome_case=="collapsed") {
                    let cmds=ui.Cmds.new<ui_app.Msg>()
                    ui.App.on(mut model,.Sidebar,mut cmds)
                }
                chrome_ready=true
                scene.invalidate()
                std.sys.Stdio.eprintln("visual-chrome-ready")
            }'''))
        session = shell / "session.blood"
        session.write_text(build.replace(session.read_text(), "return capture_set(model, bytes.to_str()?)?",
            '''let .Some(deep)=std.sys.Env.var("VISUAL_DEEP") else {fail .Install}
            prepare_deep(mut model,deep)?
            return capture_set(model, bytes.to_str()?)?'''))
        env = dict(os.environ, BLOOD_DB=str(Path(work) / "db"), BLOOD_JOBS="3", BLOOD_THREADS="3",
                   BLOOD_CC=str(REPO / "blood/scripts/blood-cc"))
        for args in (["pkg","fetch","--offline","--frozen"], ["load",".","--all-errors"],
                     ["build","shell_desktop.main","-o",str(dest)]):
            subprocess.run(["blood", *args], cwd=root, env=env, check=True)
        stamp.write_text(key)
