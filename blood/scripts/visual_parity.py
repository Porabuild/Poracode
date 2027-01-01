#!/usr/bin/env python3
"""Compare the active renderer, native Blood and Wasm against one test host.

Run after build.py. An existing managed mock session may be supplied for
interactive iteration. The default owns its one mock session through teardown.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

import live_checks
import visual_fixture
import visual_ports

REPO = Path(__file__).resolve().parents[2]
CDP = REPO / ".agents/skills/interactive-testing/scripts/poracode-cdp.mjs"
OUT = REPO / "tmp/pr-shots/blood"
TMP = REPO / "tmp/blood"
BROWSER_PAIR = ("pair-browser", "pair-manual", "pair-camera-blocked")
SCENES = (*BROWSER_PAIR, "request-approval", "request-questions", "request-form", "request-plan", "request-review", "ports", "ports-actions", "quick-composer", "notification-prompt", "project-add", "project-new", "project-clone", "draft", "news-line", "settings-general", "settings-experimental", "settings-plugins", "model-picker", "effort", "permissions", "project-picker", "thread", "thread-open", "tools", "workflow", "git", "diff", "diff-comment", "editor", "editor-inline", "editor-git", "settings", "settings-appearance", "settings-profile", "settings-profile-costs", "settings-profile-share", "settings-memory", "project-memory", "settings-skills", "project-skills", "settings-ai", "settings-worktrees", "settings-archived", "settings-search", "settings-usage", "settings-notifications", "settings-crews", "settings-terminal", "settings-git", "settings-threads", "settings-mcp", "settings-mcp-import", "tools-add", "tools-servers", "draft-servers", "gh-actions", "project-settings", "project-search", "project-mcp", "automations", "pull-requests", "pr-summary", "pr-timeline", "pr-changes", "terminal-panel", "prompt-rail", "thread-docks")
DEEP = ("sidebar-expanded", "sidebar-collapsed", "sidebar-options-hover", "model-picker-hover",
        "effort-hover", "thread-context-menu-hover", "cmdk", "cmdk-query", "pr-review-submit",
        "mcp-editor-narrow", "mcp-editor-scope", "mcp-editor-env", "delete-automation", "remove-project", "delete-mcp")
KIT_REGISTRY = json.loads((REPO / "blood/tests/kit/registry.json").read_text())
KIT_SCENES = tuple(KIT_REGISTRY)
KIT_SURFACES = ("electron", "desktop-pwa", "mobile-pwa")
SIZES = ("1440x900", "1280x800", "390x844")
BREAKPOINTS = ("767x844", "768x844", "889x844", "890x844")
SCREENSHOT_SIZES = (*SIZES, *BREAKPOINTS, "540x720")


def run(args, *, env, label):
    path = TMP / f"visual-{label}.log"
    with path.open("w") as log:
        proc = subprocess.run(args, cwd=REPO, env=env, stdout=log, stderr=subprocess.STDOUT)
    if proc.returncode == 2 and label == "capture":
        print(path.read_text().strip())
        raise SystemExit(2)
    if proc.returncode:
        raise RuntimeError(f"{label} exited {proc.returncode}. See {path.relative_to(REPO)}")


def prepare_reference(env):
    # A previous build can outlive a renderer fix in the same worktree.
    # Never use the stale client as the visual reference after a style change.
    TMP.mkdir(exist_ok=True, parents=True)
    index = TMP / "pwa/index.html"
    sources = (REPO / "src/renderer", REPO / "src/shared")
    if not index.is_file() or any(
        item.stat().st_mtime_ns > index.stat().st_mtime_ns
        for tree in sources for item in tree.rglob("*")
        if item.is_file() and item.suffix in {".ts", ".tsx", ".css", ".js", ".svg", ".woff2", ".po"}
    ):
        run(["node", "node_modules/vite/bin/vite.js", "build", "--outDir", str(TMP / "pwa")],
            env={**env, "PORACODE_BUILD_TARGET": "web"}, label="reference-web")


def capture_pairing(args, env, scenes):
    run(["node", "blood/tests/pair-screen-capture.mjs", ",".join(args.size),
         ",".join(args.theme), ",".join(scenes)], env=env, label="capture")
    print((TMP / "visual-capture.log").read_text().strip())


def compare(args, env, session):
    data = json.loads(session.read_text())
    if (data["mode"] != "mock" or data["state"] != "ready" or
            Path(data["repoRoot"]).resolve() != REPO or
            Path(data["root"]).resolve() != session.parent or
            Path(data["baseDir"]).resolve().parent != session.parent or
            "tmp" not in session.parent.parts):
        raise ValueError("A managed, isolated mock session from this worktree is required")
    if args.verify_live_chrome:
        import live_window_chrome
        return live_window_chrome.verify(session, data, env)
    if args.deep:
        run(["node", "blood/tests/visual.mjs", str(session), ",".join(args.scene),
             ",".join(args.size), ",".join(args.theme)], env=env, label="capture")
        print((TMP / "visual-capture.log").read_text().strip())
        return
    # A separate native window retains the same dimensions across parent
    # widths. It is not a desktop PWA or mobile PWA page.
    if any(scene in ("ports","ports-actions") for scene in args.scene):
        visual_ports.require(session.parent)
    quick_failed = False
    if "quick-composer" in args.scene:
        try:
            run(["node","blood/tests/quick-capture.mjs",str(session),",".join(args.theme)],
                env=env,label="capture")
        except SystemExit as error:
            if error.code != 2:
                raise
            quick_failed = True
        path = TMP / "visual-capture.log"
        (TMP / "visual-quick.log").write_text(path.read_text())
        if not quick_failed:
            print(path.read_text().strip())
        if len(args.scene)==1:
            if quick_failed:
                raise SystemExit(2)
            return
    if args.browser_only:
        run(["node","blood/tests/visual.mjs",str(session),"browser-integration","1440x900","dark"],
            env=env,label="mirror")
        print((TMP/"visual-mirror.log").read_text().strip())
        return
    regular=[scene for scene in args.scene if scene!="quick-composer"]
    landing = [scene for scene in regular if scene in BROWSER_PAIR]
    paired = [scene for scene in regular if scene not in BROWSER_PAIR]
    client_error = quick_failed
    if landing or paired:
        prepare_reference(env)
    if landing:
        try:
            capture_pairing(args, env, landing)
        except SystemExit as error:
            if error.code != 2:
                raise
            client_error = True
        (TMP / "visual-pair.log").write_text((TMP / "visual-capture.log").read_text())
    if not paired:
        if client_error:
            raise SystemExit(2)
        return
    run(["node", "blood/tests/visual.mjs", str(session), ",".join(paired),
         ",".join(args.size), ",".join(args.theme)], env=env, label="capture")
    print((TMP / "visual-capture.log").read_text().strip())
    if client_error:
        raise SystemExit(2)


def full_app_groups():
    """Keep independent owner, checkout and navigation state for each flow.

    Each native pane signs in separately. The owner and both browser clients
    also share the host's 20 exchanges per five minutes. Do not mix unrelated
    thread histories in a renderer that can restore its earlier cached thread.
    """
    groups = [
        BROWSER_PAIR, ("quick-composer",),
        ("draft", "news-line", "model-picker", "effort", "permissions", "project-picker",
         "thread", "thread-open", "git", "diff", "diff-comment"),
        ("tools", "tools-add", "tools-servers"), ("workflow",), ("draft-servers",),
        ("settings-general", "settings-experimental", "settings-plugins", "settings", "settings-appearance"),
        ("settings-profile", "settings-profile-costs", "settings-profile-share", "settings-memory", "settings-skills", "settings-ai"),
        ("settings-worktrees", "settings-archived", "settings-search", "settings-usage", "settings-notifications"),
        ("settings-crews", "settings-terminal", "settings-git", "settings-threads", "settings-mcp", "settings-mcp-import"),
        ("request-approval", "request-questions", "request-form", "request-plan", "request-review"),
        ("ports", "ports-actions"), ("notification-prompt", "project-add", "project-new", "project-clone"),
    ]
    grouped = [name for group in groups for name in group]
    if len(grouped) != len(set(grouped)) or not set(grouped) <= set(SCENES):
        raise ValueError("Invalid visual scene grouping")
    return [*groups, *((name,) for name in SCENES if name not in grouped)]


def full_app(args):
    # Preserve all failures and exit codes. A broken scene should not prevent
    # later flows from being inspected. Each invocation owns its teardown.
    import sys
    failures = []
    for group in full_app_groups():
        print("Capturing", *group, flush=True)
        cmd = [sys.executable, "-u", str(Path(__file__).resolve()), "--scene", *group,
               "--theme", *args.theme, "--size", *(args.size or SIZES)]
        if args.update_budget:
            cmd.append("--update-budget")
        path = TMP / "visual-capture.log"
        path.unlink(missing_ok=True)
        code = subprocess.run(cmd, cwd=REPO).returncode
        if code:
            failures.append((group, code))
            if code != 2 and path.is_file():
                print(path.read_text()[-1200:], flush=True)
    for group, code in failures:
        print("Visual group failed", code, *group)
    return 1 if any(code != 2 for _, code in failures) else (2 if failures else 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", type=Path)
    parser.add_argument("--size", choices=(*SCREENSHOT_SIZES, *live_checks.SIZES), nargs="+")
    parser.add_argument("--kit", action="store_true", help="compare every isolated kit fixture")
    parser.add_argument("--surface", choices=KIT_SURFACES, nargs="+")
    parser.add_argument("--backend", choices=("webgpu", "canvas"), nargs="+")
    parser.add_argument("--variant", nargs="+", help="capture only these variants of a single kit scene")
    parser.add_argument("--guard-kit", action="store_true", help="lint and run the fixture guards before capture")
    parser.add_argument("--theme", choices=("dark", "light"), nargs="+")
    parser.add_argument("--scene", choices=tuple(dict.fromkeys((*SCENES, *DEEP, *KIT_SCENES, *live_checks.SCENES))), nargs="+")
    parser.add_argument("--verify-browser", action="store_true", help="verify the browser panel against the disposable Electron owner")
    parser.add_argument("--verify-fork", action="store_true", help="exercise the last tools capture against a disposable owner")
    parser.add_argument("--deep", action="store_true", help="desktop interaction and destructive intent checks")
    parser.add_argument("--update-budget", action="store_true", help="record new contexts and tighten measured limits")
    parser.add_argument("--verify-live-chrome", action="store_true", help="verify real macOS traffic lights")
    live_checks.add_arguments(parser)
    args = parser.parse_args()
    themes, args.theme = args.theme, args.theme or ["dark", "light"]
    live_checks.validate(parser, args, SCREENSHOT_SIZES)
    if live_checks.selected(args):
        raise SystemExit(live_checks.run(args, themes, repo=REPO, prepare_reference=prepare_reference))
    if any(s not in (*SCENES, *DEEP, *KIT_SCENES) for s in args.scene or []):
        parser.error("That scene belongs to --verify-responsive or --verify-motion")
    args.deep = args.deep or any(s in DEEP for s in args.scene or [])
    if args.deep or args.verify_live_chrome:
        if args.session or args.kit or args.verify_browser or args.verify_fork:
            parser.error("Live chrome and deep scenes require a new disposable mock owner")
        if args.verify_live_chrome:
            if args.deep or args.scene or args.size or args.update_budget:
                parser.error("--verify-live-chrome runs its own matrix")
            import sys
            if sys.platform != "darwin":
                print("SKIP live traffic lights require macOS")
                return
            args.scene = ["live-chrome"]
        else:
            args.scene = args.scene or DEEP
            if not set(args.scene) <= set(DEEP):
                parser.error("Run deep desktop scenes separately")
            args.size = args.size or ["1280x800"]
    if args.update_budget and (args.kit or args.session or any(s in KIT_SCENES for s in args.scene or [])):
        parser.error("--update-budget requires disposable full-app captures")
    args.browser_only = args.verify_browser and args.scene is None
    if args.verify_browser and (args.session or args.kit or any(s in KIT_SCENES or s=="quick-composer" for s in (args.scene or []))):
        parser.error("--verify-browser needs its own disposable owner")
    if args.browser_only:
        if args.size or args.verify_fork:
            parser.error("Pass --scene with --size or --verify-fork")
        args.scene = ["browser-integration"]
    full_kit = args.kit and not (args.scene or args.size or args.surface or args.backend or args.variant) and set(args.theme) == {"dark", "light"}
    if not any((args.scene, args.session, args.kit, args.verify_fork, args.surface, args.backend, args.variant, args.guard_kit)):
        raise SystemExit(full_app(args))
    args.scene = args.scene or (KIT_SCENES if args.kit else SCENES)
    if args.kit or any(name in KIT_SCENES for name in args.scene):
        if args.session or args.verify_fork or any(name not in KIT_SCENES for name in args.scene):
            parser.error("Kit scenes run separately without a live host session")
        if args.variant and (len(args.scene)!=1 or len(set(args.variant))!=len(args.variant) or
                             not set(args.variant)<=KIT_REGISTRY[args.scene[0]].keys()):
            parser.error("--variant requires one scene and distinct registered variant names")
        import kit_build
        import kit_gate
        if full_kit and set(KIT_SCENES) != set(kit_gate.SCENES):
            parser.error("Incomplete kit. Select one registered scene for a focused run.")
        kit_build.ensure(target="native" if args.surface == ["electron"] else "all", guard=args.guard_kit or full_kit)
        request = dict(scenes=args.scene, variants=args.variant, themes=args.theme, sizes=args.size,
                       surfaces=args.surface or KIT_SURFACES,
                       backends=args.backend or ["webgpu", "canvas"])
        env = dict(os.environ, PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1")
        proc = subprocess.run(["node", "blood/tests/kit/run.mjs", json.dumps(request)], cwd=REPO, env=env)
        if proc.returncode == 0 and full_kit:
            kit_gate.publish()
        raise SystemExit(proc.returncode)
    if args.surface or args.backend or args.guard_kit or args.variant:
        parser.error("--surface, --backend, --variant and --guard-kit apply to isolated kit scenes")
    args.size = args.size or SIZES
    if args.verify_fork and (args.session or args.scene[-1] != "tools"):
        parser.error("--verify-fork requires a new disposable owner and tools as the final scene")
    TMP.mkdir(exist_ok=True, parents=True)
    OUT.mkdir(exist_ok=True, parents=True)
    if not args.browser_only:
        import kit_build
        kit_build.ensure_pages(deep=args.deep or args.verify_live_chrome)
    env = dict(os.environ, PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1",
               PORACODE_DISABLE_USAGE_COLLECTION="1", PORACODE_DEV_AGENT_STATUS_SEED="")
    env["PORACODE_VISUAL_DEEP"] = "1" if args.deep else "0"
    env["PORACODE_UPDATE_VISUAL_BUDGET"] = "1" if args.update_budget else "0"
    env["PORACODE_BLOOD_VERIFY_BROWSER"] = "1" if args.verify_browser else "0"
    env["PORACODE_BLOOD_VERIFY_FORK"] = "1" if args.verify_fork else "0"
    if all(scene in BROWSER_PAIR for scene in args.scene):
        prepare_reference(env)
        return capture_pairing(args, env, args.scene)
    if args.session:
        session = args.session.resolve(strict=True)
        return compare(args, {**env, "PORACODE_SMOKE_ROOT": str(session.parent.parent)}, session)
    # Managed Electron refuses roots under the repo. Resolve /var vs /private/var
    # before the launcher computes relative build links.
    base = Path(tempfile.mkdtemp(prefix="poracode-blood-visual-", dir="/tmp" if os.name!="nt" else None)).resolve()
    owner = None
    try:
        root = base / "tmp" / "smoke"
        root.mkdir(parents=True)
        profile = root / "desktop"
        session = profile / "session.json"
        seed = base / "agents.json"
        agent = json.loads((REPO / "protocol/remote/v3/fixtures/thread-history.json").read_text())["thread"]["agentKind"]
        seed.write_text(json.dumps({"version": 99, "wsl": [], "windows": [
            {"kind": agent, "installed": True, "version": "1.0.0"}
        ]}))
        env.update(PORACODE_SMOKE_ROOT=str(root), PORACODE_DEV_AGENT_STATUS_SEED=str(seed),
                   PORACODE_BASE_DIR=str(base / "tmp/data"))
        visual_fixture.seed(profile,env,any(scene in args.scene for scene in ("tools","tools-add","tools-servers")),"workflow" in args.scene,any(scene in args.scene for scene in ("draft-servers","settings-mcp","settings-mcp-import","project-mcp","delete-mcp","mcp-editor-narrow","mcp-editor-scope","mcp-editor-env")),archived="settings-archived" in args.scene,prompts="prompt-rail" in args.scene)
        if "delete-automation" in args.scene:
            visual_fixture.seed_automation(profile)
        if "settings-usage" in args.scene:
            visual_fixture.seed_usage_cache(profile / "data")
            env["PORACODE_DISABLE_USAGE_COLLECTION"] = "0"
        if any(scene.startswith("pr-") for scene in args.scene):
            env.update(visual_fixture.seed_review(profile / "home", profile / "project", env))
        if any(scene in ("ports","ports-actions") for scene in args.scene):
            visual_ports.prepare(profile,env)
        owner = visual_fixture.launch(profile, env, TMP / "visual-launch.log")
        visual_fixture.ready(owner, session)
        compare(args, env, session)
    finally:
        try:
            if owner is not None:
                try:
                    if session.exists() and owner.poll() is None:
                        data = json.loads(session.read_text())
                        if data["state"] == "ready" and data["ownerPid"] == owner.pid:
                            run(["node", str(CDP), "stop", "--session", str(session)], env=env, label="stop")
                finally:
                    if owner.poll() is None:
                        owner.terminate()
                    owner.wait(timeout=45)
        finally:
            # Even a failed CDP stop must release this run's frozen runtime.
            if owner is None or owner.poll() is not None:
                shutil.rmtree(base)


if __name__ == "__main__":
    main()
