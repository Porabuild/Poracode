"""What no command of the CLI shows: its service modules and the unit tests of both programs."""
from __future__ import annotations

import json
import os
import subprocess as sp
import tempfile

from cli_lab import difference, tree, write
from lab import NATIVE, ROOT, SYSTEM, WINDOWS, identical, require


def domains():
    """Random names from characters of every class, as text and as their encoded labels."""
    import itertools
    import random
    import unicodedata
    picks = random.Random(5)
    groups = {}
    for code in [*range(0x21, 0x3400), *range(0xa800, 0xac10), *range(0xf900, 0x11000), *range(0x1d400, 0x1d420), *range(0x1e900, 0x1f200), 0xe0001]:
        if 0xd800 <= code < 0xe000 or chr(code) in "/?#\\@:[]":
            continue
        kind = (unicodedata.bidirectional(chr(code)), unicodedata.category(chr(code)), unicodedata.combining(chr(code)), bool(unicodedata.decomposition(chr(code))))
        groups.setdefault(kind, []).append(chr(code))
    kinds = list(groups.values())
    common = ["a", "1", "-", ".", "\u05d0", "\u0627", "\u0628", "\u064e", "\u0661", "\u200c", "\u200d", "\u094d", "\u0301", "\u0323", "\u1100", "\u1161", "\u11a8", "xn--", "%"]
    names = ["xn--", "XN--Bcher-Kva", "xn--bcher-kva-", "xn--a", "a" * 70, "\u00fc" * 70, "\u00fc" * 1001, "xn--" + "a" * 2001, "a..b.", "xn--1ug", "1a.\u05d0", "%C3%BC", "%ff", "a%2Eb"]
    # Joiners and directions depend on their neighbors, so take every short sequence of them.
    joining = ["\u0628", "\u0627", "\u064e", "\u200c", "\u200d", "\u0915", "\u094d", "1"]
    names += ["".join(text) for size in range(1, 5) for text in itertools.product(joining, repeat=size)]
    for _ in range(12000):
        text = "".join(picks.choice(common if picks.random() < 0.5 else picks.choice(kinds)) for _ in range(picks.randrange(1, 7)))
        names.append(text)
        label = text.replace(".", "")
        if any(ord(c) > 127 for c in label):
            names.append("xn--" + label.encode("punycode").decode())
    return [names[i:i + 200] for i in range(0, len(names), 200)]


def units(suite):
    """The systemd service and the launchd definition, on every POSIX system."""
    if WINDOWS:
        return
    import shutil

    from cli_lab import service_drivers

    def scripted(drivers, name, lines):
        rust, blood = drivers
        base = rust.parent / "machine"

        def exercise(driver):
            shutil.rmtree(base, ignore_errors=True)
            for folder in ("script", "profile", "prefix"):
                (base / folder).mkdir(parents=True)
            text = "".join("\t".join(map(str, line)) + "\n" for line in lines(base))
            shown = []
            # A step can also be a change of the files between two parts of the script.
            for part in text.split("change\t"):
                change, _, rest = part.partition("\n") if shown else ("", "", part)
                if change:
                    eval(compile(change, "change", "eval"), {"base": base, "write": write, "json": json})
                done = sp.run([driver], input=rest.encode(), capture_output=True, env={**os.environ, "CLI_SCRIPT": str(base / "script")}, timeout=30)
                require(done.returncode == 0, f"driver failed: {done.stderr.decode()[-2000:]}")
                shown.append(done.stdout.decode())
            return shown, tree(base / "profile"), tree(base / "units"), tree(base / "prefix")
        left, right = exercise(rust), exercise(blood)
        if left != right:
            raise AssertionError(f"{name} differs at {difference(left, right)}")
        suite.pair.record(name, len(lines(base)))

    with service_drivers() as drivers:
        def unit(base, root="profile", executable="prefix/current/bin/poracode"):
            return ("unit", base / root, base / executable, base / "units")

        def loaded(base, *, additions="", reload="no", fragment=None):
            import hashlib
            name = "poracode-" + hashlib.sha256(str(base / "profile").encode()).hexdigest()[:32]
            return f"FragmentPath={base / 'units' / name if fragment is None else fragment}{'.service' if fragment is None else ''}|DropInPaths={additions}|NeedDaemonReload={reload}|"

        idle, busy = "ActiveState=inactive|MainPID=0", "ActiveState=active|MainPID=77|"

        def lifecycle(base):
            return [unit(base), ("start",), ("install",), ("reply", "loaded", loaded(base)), ("reply", "state", idle), ("install",), ("start",), ("uninstall", "no"), ("reply", "state", busy), ("uninstall", "yes"),
                    ("owner", 5, "yes"), ("owner", 5, "no"), ("restart", 5, "no"), ("restart", 5, "yes"), ("reply", "state", idle), ("owner", 5, "yes"), ("restart", 5, "yes"), ("reply", "disable", "!systemctl failed: x"),
                    ("uninstall", "yes"), ("reply", "disable", ""), ("uninstall", "yes"), ("uninstall", "yes"), ("install",)]

        scripted(drivers, "systemd-lifecycle", lifecycle)

        def answers(base):
            own = loaded(base)
            lines = [unit(base), ("reply", "loaded", own), ("reply", "state", idle), ("install",)]
            for reply in ("", "x", own + "FragmentPath=/x", own.replace("DropInPaths=|", ""), loaded(base, reload="maybe"), loaded(base, reload="yes"), loaded(base, additions="/etc/x.conf"), loaded(base, fragment=""),
                          loaded(base, fragment="", reload="yes"), loaded(base, fragment="/other"), "!systemctl timed out", own + "|"):
                lines += [("reply", "loaded", reply), ("start",), ("install",), ("uninstall", "yes")] if reply != "" else [("reply", "loaded", "x"), ("start",)]
            lines += [("reply", "loaded", own)]
            for state in ("x", "ActiveState=active", "MainPID=3", "ActiveState=|MainPID=0", "ActiveState=active|MainPID=x", "ActiveState=active|MainPID=-1", "ActiveState=active|MainPID=0", "ActiveState=failed|MainPID=9",
                          "ActiveState=active|MainPID=3|ActiveState=active", "MainPID=3|ActiveState=active", "ActiveState=active|MainPID=3|Other=1"):
                lines += [("reply", "state", state), ("owner", 3, "yes"), ("uninstall", "yes")]
            return [*lines, ("reply", "loaded", loaded(base, reload="yes"), own), ("reply", "state", idle), ("install",), ("reply", "enable", "!denied"), ("install",)]

        scripted(drivers, "systemd-answers", answers)

        def custody(base):
            record, first = base / "profile/.native-service-v1.json", [unit(base), ("reply", "loaded", loaded(base)), ("reply", "state", idle)]
            lines = [*first, ("install",)]
            for change in ("write(base / 'profile/.native-service-v1.json', '{}')", "next((base / 'units').iterdir()).write_text('foreign')", "(base / 'profile/.native-service-v1.json').unlink()",
                           "next((base / 'units').iterdir()).unlink()"):
                lines += [("change", change), *first, ("start",), ("install",), ("uninstall", "yes")]
            require(record.parent.is_dir(), "missing profile")
            return lines

        scripted(drivers, "systemd-custody", custody)

        def names(base):
            lines = []
            for root, executable in (("profile", 'a "quoted" $HOME 100% \\ path'), ("missing", "x"), ("pro\u0001file", "x"), ("profile", "tab\u007f"), ("profile/../profile", "x"), ("\u00fc \u4e2d", "x")):
                lines += [("unit", base / root, base / executable, base / "units"), ("install",)]
            return [*lines, ("unit", "relative", "/x", base / "units"), ("install",), ("unit", base / "profile", "relative", base / "units"), ("install",)]

        scripted(drivers, "systemd-names", names)

        def roots(base):
            marker = "write(base / 'prefix/.native-service-profile-v1.json', json.dumps(str(base / 'profile')), 0o600)"
            return [unit(base), ("root", base / "prefix"), ("install",), ("change", marker), unit(base), ("root", base / "prefix"), ("root", base),
                    ("change", marker.replace("'prefix/", "'other/")), ("root", base / "other"), ("change", "(base / 'prefix/.native-service-profile-v1.json').chmod(0o666)"), ("root", base / "prefix")]

        scripted(drivers, "systemd-roots", roots)

        def jobs(base):
            nonce, exe, home = "a" * 48, "/Users/alice/prefix/current/bin/poracode", "/Users/alice"
            rows = [("/Users/alice/profile.host-v1", exe, home, 501, nonce), ("/Users/alice/profile", exe, home, 501, nonce), ("/Users/a&b/<p>.host-v1", "/Users/a&b/x/current/bin/poracode", "/Users/a&b", 4294967295, "0123456789abcdef" * 3),
                    ("/Users/\u00fc \"q\"/p\\x.host-v1", exe, home, 501, nonce), *((root, exe, home, 501, nonce) for root in ("/", "/.host-v1", "/a/", "/a/..", "/a/.", "relative", "/a/b.host-v1/")),
                    ("/a/b", "/x", home, 501, nonce), ("/a/b", "/x/y/z", home, 501, nonce), ("/a/b", exe, "/h\u0001", 501, nonce), ("/a/b\ufffe", exe, home, 501, nonce), ("/a/b", exe, home, 0, nonce),
                    ("/a/b", exe, home, 501, "A" * 48), ("/a/b", exe, home, 501, "a" * 47)]
            lines = [("job", *row) for row in rows]
            job = {"label": "poracode-f60ac81a27ac84321bb1ae079c25c974", "program": "/usr/bin/env", "arguments": ["/usr/bin/env", "-i", "-C", "/Users/alice/prefix", "HOME=/Users/alice",
                   "PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin", "PORACODE_BASE_DIR=/Users/alice/profile", "PORACODE_SERVICE_REGISTRATION_NONCE=" + nonce, exe, "serve", "--root",
                   "/Users/alice/profile.host-v1"], "pid": 0, "lastExitStatus": 0, "onDemand": True, "session": "Aqua"}
            answers = [{"version": 1, "job": None}, {"version": 2, "job": None}, {"version": 1}, {"job": None}, {"version": 1, "job": None, "x": 1}, [1, None], {"version": 1.0, "job": None}, {"version": -1, "job": None}, 5, None]
            answers += [{"version": 1, "job": {**job, **change}} for change in ({}, {"pid": 77}, {"pid": 4294967295}, {"pid": 4294967296}, {"pid": -1}, {"pid": "7"}, {"label": "x"}, {"program": "/bin/sh"}, {"arguments": []},
                        {"arguments": [*job["arguments"], "x"]}, {"arguments": [1]}, {"arguments": "x"}, {"onDemand": False}, {"onDemand": None}, {"session": "Background"}, {"session": None}, {"lastExitStatus": -9}, {"lastExitStatus": "0"},
                        {"lastExitStatus": 1.5}, {"extra": 1})]
            answers += [{"version": 1, "job": {k: v for k, v in job.items() if k != key}} for key in job] + [{"version": 2, "job": job}, {"version": 1, "job": list(job.values())}, {"version": 1, "job": {}}]
            return [*lines, lines[0], *(("loaded", json.dumps(answer)) for answer in answers)]

        scripted(drivers, "launchd-jobs", jobs)

        # A new version of the Unicode crates needs new tables.
        import idna_tables
        identical("the domain name tables", idna_tables.generate(), idna_tables.OUT.read_text(encoding="utf-8"))
        suite.pair.record("domain-tables")
        for before, after in (("", ""), ("a", "b"), ("\u05d0", "\u05d0"), ("\u0915\u094d", "\u0937"), ("e", "\u0301"), ("1.x\u0323", ".\u0627")):
            scripted(drivers, "domain-characters", lambda _base: [("characters", before, after)])
        scripted(drivers, "domain-names", lambda _base: [("domain", *names) for names in domains()])


# Behavior that no command shows: a failure between two writes, a race for a
# lock, a scheduler that loses its answer. The unmodified Rust unit test and the
# Blood test of the same scenario must both pass on this system.
PAIRS = {
    "the end of a process is observed and its lock is taken over": {
        "": ["install_lock_recovers_after_holder_exit", "the_parent_of_a_child_process_is_this_process"],
        "darwin": ["waits_for_owned_process_exit_and_rejects_timeout"],
        "linux": ["retirement_requires_process_exit"],
        "windows": ["retirement_requires_process_exit", "windows_pid_probe_observes_process_exit"]},
    "a prefix has one lock and only a dead holder loses it": {
        "": ["install_lock_excludes_competitors_and_preserves_a_replacement", "stale_reclamation_restores_a_racing_live_successor"]},
    "a failed write never changes what the journal says": {
        "": ["failed_journal_replace_preserves_the_previous_checkpoint", "interrupted_journal_writes_never_override_the_checkpoint",
             "directory_sync_failure_preserves_the_replaced_checkpoint"]},
    "the journal is replaced at once and only under the lock": {"": ["upgrade_journal_is_atomic_and_compatible_with_shared_schema"]},
    "the current link moves whole and comes back": {"": ["restore_only_repairs_a_missing_link_to_a_verified_previous_release"]},
    "the previous host returns only with unchanged evidence": {
        "": ["pre_swap_recovery_requires_unchanged_stopped_owner_build_journal_and_schema", "recovery_refuses_replaced_journal_or_changed_release"]},
    "the build of a direct launch is its own folder without a digest": {"": ["direct_build_requires_the_verified_helper_directory_and_no_claimed_digest"]},
    "a changed host is refused before it runs": {"": ["recovery_checks_host_digest_before_invoking_staged_binary"]},
    "a new owner is seen when its record appears": {"": ["owner_watch_observes_atomic_publication_and_removal"]},
    "only the image of the selected release counts as its host": {
        "darwin": ["rejects_unrelated_or_invalid_processes", "running_image_must_match_the_selected_release"], "windows": ["running_image_must_match_the_selected_release"]},
    "programs are bounded in time and output": {"linux": ["systemctl_transport_bounds_process_time_and_output"]},
    "the login agent has the identity of the Node installer": {"darwin": ["rejects_invalid_labels", "node_identity_and_plist_arguments", "rejects_invalid_account_nonce_and_paths"]},
    "a loaded job must match in every detail": {"darwin": ["loaded_requires_exact_identity"]},
    "a login agent is installed, started and removed with full custody": {
        "darwin": ["install_is_separate_from_start_and_uninstall_refuses_a_live_job", "foreign_loaded_job_modified_plist_and_lost_lock_prevent_effects"]},
    "a restart waits for the process of the service": {
        "linux": ["service_retirement_waits_for_process_exit_before_rechecking_systemd", "restart_requires_matching_owner_and_waits_for_retirement"]},
    "a staged launcher is an executable file inside its release": {
        "darwin": ["staged_launcher_must_be_executable_and_inside_release"], "linux": ["staged_launcher_must_be_executable_and_inside_release"]},
    "pairing after up is optional and needs a reachable server": {"": ["up_no_pair_does_not_read_profile_or_create_a_grant"]},
    "settings are saved where the next server reads them": {"": ["unchanged_settings_do_not_restart"]},
    "Windows paths keep drives, shares and verbatim prefixes": {"": ["strip_windows_verbatim_prefix_handles_drive_and_unc_paths"]},
    "staged programs are held and the launcher is installed once": {"windows": ["staged_images_are_pinned_and_launcher_is_installed_once"]},
    "an installed Blood launcher stays selected and a damaged one never is": {"windows": ["an_installed_blood_launcher_stays_selected_and_a_damaged_one_never_is"]},
    "an interrupted installation recovers only with matching ownership": {"windows": ["interrupted_service_files_recover_only_with_matching_ownership"]},
    "an upgrade rebinds only the exact inactive task": {"windows": ["scheduled_upgrade_only_rebinds_the_exact_inactive_task_and_recovers_partial_replacement"]},
    "an upgrade continues after each failure without a second replacement": {"windows": ["scheduled_upgrade_retries_controller_failures_without_duplicate_replacement"]},
    "records are bounded and have one name": {"windows": ["records_are_bounded_and_reject_hardlinks"]},
    "PowerShell answers through UTF-8 with a byte order mark": {"windows": ["static_transport_fixture_accepts_utf8_and_bom"]},
    "an interrupted junction switch is repaired from its journal": {"windows": ["interrupted_junction_requires_both_verified_links_before_repair"]},
    "a junction switch keeps releases under any name": {"windows": ["junction_switch_preserves_releases_and_literal_paths"]},
    "a retired prefix loses its dangling junction only": {"windows": ["remove_retired_junctions_clears_dangling_current_junction_without_touching_releases"]},
    "a background program gets no console": {"windows": ["background_host_command_does_not_create_a_console", "background_host_console_child"]},
}


def internals(suite):
    import re
    from pathlib import Path

    from build import compiler, compiler_env
    from cli_lab import disposable
    from lab import RUST, SYSTEM

    source = (ROOT / "poracode-cli/windows_task.blood").read_text(encoding="utf-8")
    copy = source.split('r##"', 1)[1].rsplit('"##', 1)[0]
    identical("the task script", (NATIVE / "poracode-cli/src/windows_task.ps1").read_text(encoding="utf-8"), copy)
    suite.pair.record("task-script")
    triple = RUST.parent.name if RUST.parent.name.count("-") > 1 else None
    # A build of this crate alone has dependencies with fewer features. Keep them away from the reference.
    env = {**os.environ, "CARGO_TARGET_DIR": str((RUST.parents[1] if triple else RUST.parent) / "cli-unit-tests")}
    env.pop("CARGO_BUILD_BUILD_DIR", None)
    rust = sp.run(["cargo", "test", "--locked", "--profile", RUST.name, *(["--target", triple] if triple else []), "-p", "poracode-cli", "--lib"], cwd=NATIVE, env=env, capture_output=True, text=True, encoding="utf-8")
    require(rust.returncode == 0, "Rust unit tests failed: " + (rust.stdout + rust.stderr)[-3000:])
    # The store has files that are write-protected, which Windows removes only with this class.
    with tempfile.TemporaryDirectory(prefix="bh-tests-") as folder:
        blood = sp.run([compiler(), "test", "--guard", "poracode-cli"], cwd=ROOT, env=compiler_env(Path(folder).resolve(), fresh=False), capture_output=True, text=True, encoding="utf-8")
    require(blood.returncode == 0, "Blood unit tests failed: " + (blood.stdout + blood.stderr)[-3000:])
    passed = {name.rsplit("::", 1)[-1] for name in re.findall(r"^test (\S+) \.\.\. ok$", rust.stdout, re.M)}
    # Every test that ran passed. Only the ones for other systems are named as skipped.
    skipped = set(re.findall(r"^skipped poracode_cli\.(.*): target os mismatch", blood.stdout, re.M))
    declared = {name for path in (ROOT / "poracode-cli").glob("*_tests.blood") for name in re.findall(r'^test "(.*)"', path.read_text(encoding="utf-8"), re.M)}
    count = re.search(r"picked=(\d+) executed=(\d+) passed=(\d+) failed=0 skipped=(\d+)", blood.stdout)
    require(count and count[1] == count[2] == count[3] and int(count[3]) == len(declared - skipped) and int(count[4]) == len(skipped), "unexpected set of Blood tests")
    if SYSTEM == "linux":
        with disposable("/tmp", "bh-signal-") as folder:
            probe = Path(folder) / "signals"
            sp.run([os.environ.get("BLOOD_CC") or "cc", ROOT / "scripts/fixtures/cli_signals.c", ROOT / "poracode-cli/native_posix.c", "-lpthread", "-o", probe], check=True)
            require(sp.run([probe], timeout=30).returncode == 0 and "retirement_wait_survives_an_unrelated_signal" in passed, "a signal ended the wait for a process")
        suite.pair.record("unit.retirement_wait_survives_an_unrelated_signal")
    for title, systems in PAIRS.items():
        for name in (*systems.get("", ()), *systems.get(SYSTEM, ())):
            require(name in passed and title in declared - skipped, f"{name} has no counterpart that passed")
            suite.pair.record("unit." + name)
