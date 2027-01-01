"""Arguments and launch of the responsive and motion checkers.

Both run the built Blood Web client against a disposable mock host, so they need
`build.py web` and `build.py desktop` first. Reports and evidence are written
under tmp/pr-shots/blood/. Exit 0 passes, 2 reports violations, 1 is a harness
error.
"""
import json
import os
import subprocess

RESPONSIVE_SCENES = ("workspace", "thread", "settings", "git", "editor", "dialog")
MOTION_SCENES = ("sidebar", "settings", "dialog", "popover", "tabs")
SCENES = tuple(dict.fromkeys(RESPONSIVE_SCENES + MOTION_SCENES))
# Sizes only the responsive sweep knows, beyond the screenshot comparison ones.
SIZES = ("375x667", "1280x480", "1920x1080")

# Options of the screenshot comparison that have no meaning for the live checkers.
OTHER_MODES = ("session", "kit", "surface", "backend", "variant", "guard_kit", "deep",
               "verify_browser", "verify_fork", "verify_live_chrome", "update_budget")


def add_arguments(parser):
    parser.add_argument("--verify-responsive", action="store_true",
                        help="check layout invariants across viewports and live resizes")
    parser.add_argument("--verify-motion", action="store_true",
                        help="check transitions, reduced motion and idle repaints at 60 Hz")
    parser.add_argument("--compare-reference", action="store_true",
                        help="with --verify-motion, also capture the React PWA transitions")
    parser.add_argument("--strict-teleports", action="store_true",
                        help="with --verify-motion, fail on every teleport uidiff reports")


def selected(args):
    return args.verify_responsive or args.verify_motion


def validate(parser, args, sizes):
    """Reject combinations that would be silently ignored.

    `sizes` are the ones the screenshot comparison accepts.
    """
    scenes = args.scene or []
    if (args.compare_reference or args.strict_teleports) and not args.verify_motion:
        parser.error("--compare-reference and --strict-teleports require --verify-motion")
    if not selected(args):
        unknown = [name for name in args.size or [] if name not in sizes]
        if unknown:
            parser.error(f"--size {' '.join(unknown)} requires --verify-responsive")
        return
    used = [name for name in OTHER_MODES if getattr(args, name)]
    if used:
        flags = ", ".join("--" + name.replace("_", "-") for name in used)
        parser.error(f"Live checkers do not take {flags}")
    if args.verify_responsive and args.verify_motion and (scenes or args.size):
        parser.error("Run one live checker at a time to filter scenes or sizes")
    if args.size and not args.verify_responsive:
        parser.error("--verify-motion uses one fixed viewport")
    known = RESPONSIVE_SCENES if args.verify_responsive else MOTION_SCENES
    unknown = [name for name in scenes if name not in known]
    if unknown:
        parser.error(f"Unknown scene {' '.join(unknown)}. Choose from {', '.join(known)}")


def commands(args, themes):
    """One node command per selected checker. `themes` is None when not given."""
    result = []
    if args.verify_responsive:
        request = dict(scenes=args.scene or [], themes=themes or [], sizes=list(args.size or []))
        result.append(["node", "blood/tests/responsive-run.mjs", json.dumps(request)])
    if args.verify_motion:
        request = dict(scenes=args.scene or [], themes=themes or [],
                       compareReference=args.compare_reference,
                       strictTeleports=args.strict_teleports)
        result.append(["node", "blood/tests/motion-run.mjs", json.dumps(request)])
    return result


def exit_code(codes):
    if any(code not in (0, 2) for code in codes):
        return 1
    return 2 if 2 in codes else 0


def run(args, themes, *, repo, prepare_reference):
    env = dict(os.environ, PORACODE_TELEMETRY_ENABLED="0", DO_NOT_TRACK="1",
               PORACODE_DISABLE_USAGE_COLLECTION="1")
    if args.compare_reference:
        (repo / "tmp/blood").mkdir(parents=True, exist_ok=True)
        prepare_reference(env)
    return exit_code([subprocess.run(command, cwd=repo, env=env).returncode
                      for command in commands(args, themes)])
