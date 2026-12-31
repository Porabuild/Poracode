"""Match every recorded obligation to fresh differential evidence, failing closed."""
from __future__ import annotations

import argparse
import json
import re
import subprocess as sp
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
from lab import (
    BIN,
    HELPERS,
    NATIVE,
    RUST,
    STACK,
    SYSTEM,
    TARGETS,
    TMP,
    VERSIONED,
    crate,
    digest,
    executable,
    sandbox,
    sources,
)
from original_cases import executable_case

TEST = re.compile(r"#\[(?:tokio::)?test\]\s*(?:#\[[^\n]*\]\s*)*(?:pub )?(?:async )?fn (\w+)")
FLAGS = re.compile(r'"(--[a-z][a-z0-9-]+)"')
LEDGER = HERE / "ledger.json"
PLATFORMS = ("darwin", "linux", "windows")
# Workspace crates that a leaf helper is made of. Their tests describe its
# behavior as much as its own do.
SHARED = {
    "wslfs": ("poracode-paths/src/lib.rs", "poracode-paths/tests"),
    "wslexec": ("poracode-watch", "poracode-paths/src/watch.rs", "poracode-hook-contract"),
}
# Do not let a removed wire command disappear just because another command
# shares its black-box scenario. These names represent requests and replies.
WIRE = {
    "credstore": "seal unseal delete status write_generic_password",
    "usage-scanner": "scan previousSignature cachePath fieldSpec",
    "relay-server": ("register registered req res req-cancel req-error res-open res-chunk res-end "
                     "ws-open ws-data ws-close /healthz /host /s/<id>"),
    "git-helper": ("exec cancel ping statusBatch listTree browseHostDirectory searchTree searchFiles "
                   "invalidateSearch checkpoint watch unwatch ready changed unwatched error"),
    "mcp-relay": ("initialize notifications/initialized notifications/cancelled notifications/tools/list_changed "
                  "tools/list tools/call ping server/discover"),
    "execd": ("inventory inventory-stale collect-final orphan-retired retire-orphan reconcile-scope reconcile-unresolved provision service-ready server-challenge "
              "connect connect-accept connect-reject inventory-begin inventory-next inventory-page inventory-end "
              "start started readopt readopted renew renewed stderr-take stderr output output-ack input resize "
              "pause resume clear close terminal-osc terminal-status terminal-auto-response exited retired shutdown "
              "shutdown-complete error"),
    "hook": "protocolVersion agentKind pluginVersion sessionId threadId ts intent extra",
    "chrome-native-host": "getBridges bridges version port token pid",
    "hostdb-writer": ("acknowledge_runtime_gap acknowledge_thread_fork_initial_instructions add_project_repository admit_schedule_execution advance_checkpoint_revert "
                      "analyze_memory_observations append_thread_completed_turn append_thread_terminal_output_v2 append_usage_events apply_runtime_event_batches "
                      "apply_thread_runtime_events archive_done_threads begin_checkpoint_revert begin_thread_workspace_grant_operation capture_delegated_runs capture_memory "
                      "catalog_archive_threads catalog_intent_v2 catalog_save_thread catalog_thread_edit catalog_thread_patch change_review_watch change_schedule_timer "
                      "claim_checkpoint_revert_operation claim_remote_checkpoint_revert claim_remote_command claim_remote_command_v2 clear_thread_runtime_items "
                      "clear_thread_terminal_scrollback_v2 close_runtime_epoch commit_thread_workspace_grants compare_and_set_project_notes complete_remote_command "
                      "consolidate_memory create_thread_fork_context cross_host_grants delete_checkpoint_repositories delete_memory_entry delete_memory_spool "
                      "delete_memory_suggestion delete_pr_watch delete_project delete_project_reviewed delete_schedule delete_schedule_runs delete_thread "
                      "delete_thread_reviewed delete_worktree_repositories edit_memory_catalog ensure_home_project execution_custody_commit execution_custody_open "
                      "execution_custody_read experiment_intent experiment_snapshot fail_remote_command finish_checkpoint_ref_cleanup finish_checkpoint_revert "
                      "fork_thread_snapshot get_state index_pending_conversations insert_memory_candidate insert_memory_dream_run insert_schedule_run inspect_session_import "
                      "inspect_thread_housekeeping integrity_check interrupt_schedule_runs link_thread_pull_request mark_live_threads_inactive mark_memory_dream_undone "
                      "mark_remote_command_uncertain mark_thread_terminal_generation mark_thread_workspace_grant_dispatched migrate normalize_schedule_ids "
                      "patch_pr_watch_runtime patch_project patch_project_repository patch_schedule_runtime persist_thread_state ping plan_thread_fork preclean_memory_dream "
                      "prepare_runtime_epoch profile_snapshot prune_trailing_interrupted_reasoning_items quick_check read_automations_snapshot read_bounded_history_items "
                      "read_bounded_snapshot read_catalog_membership read_catalog_project_page read_catalog_project_phase1 read_catalog_project_summaries read_catalog_shell "
                      "read_catalog_thread_page read_checkpoint_context read_checkpoint_ref_cleanup read_checkpoint_repositories read_checkpoint_revert read_checkpoint_turns "
                      "read_committed_runtime_snapshot read_completed_turn_page read_completed_turns read_context_usage read_conversation_search read_experiment_authority "
                      "read_handoff_transcript read_history_detail read_history_resume read_history_revision read_image_reference read_latest_thread_goal read_launch_memory "
                      "read_legacy_shell_catalog read_legacy_thread_catalog read_location_registry read_memory_capture_hints read_memory_capture_slice "
                      "read_memory_dream_buckets read_memory_dream_context read_memory_dream_schedule read_memory_entries read_memory_project_ids read_memory_spool "
                      "read_memory_status read_memory_suggestions read_memory_thread_mode read_mutation_admission read_notification_info read_presentation_sources "
                      "read_profile_core_stats read_profile_token_stats read_project read_project_by_location read_project_notes read_project_repositories "
                      "read_project_thread_ids read_projects read_prompt_index read_review_watches read_saved_session read_schedule_inbox read_schedule_run "
                      "read_schedule_run_result_items read_schedule_runs read_schedule_timer read_schedules read_state_keys read_terminal_baseline read_terminal_recovery "
                      "read_thread read_thread_context read_thread_conversation_page read_thread_launch read_thread_open_request_items read_thread_runtime_cursor "
                      "read_thread_runtime_item read_thread_runtime_items read_thread_runtime_items_after read_thread_runtime_page read_threads read_threads_page "
                      "read_token_usage read_transfer_source read_tray_snapshot read_workspace_launch read_worktree_repositories read_worktree_threads read_wsl_distros "
                      "reclaim_database_space reconcile_worktree_links record_runtime_gap record_usage_token_sample register_project remove_project_repository "
                      "repair_project_paths replace_thread_completed_turns replace_thread_context_usage replace_thread_runtime_items replace_thread_runtime_snapshot "
                      "reset_remote_command save_checkpoint_repositories save_user_memory save_worktree_repositories select_purge_candidate_thread_ids "
                      "set_checkpoint_repository_phase set_memory_candidate_status set_memory_meta set_memory_thread_state set_project_notes set_project_repository_selection "
                      "set_state set_thread_group set_threads_done settle_delegated_runs settle_session_import settle_thread_workspace_grant_failure spool_memory_capture "
                      "stage_thread_transfer start_memory_capture sync_all sync_changes sync_memory sync_thread_pull_request_snapshots touch_memory_entries "
                      "touch_runtime_threads touch_thread_updated_at transition_schedule_retry truncate_thread_runtime_after undo_memory_dream unlink_thread_pull_request "
                      "update_checkpoint_revert_phases update_schedule_run update_schedule_run_state upsert_memory_entry upsert_memory_suggestion upsert_memory_tombstone "
                      "upsert_pr_watch upsert_pr_watch_reviewed upsert_project upsert_schedule upsert_schedule_reviewed upsert_thread shutdown"),
    "wslfs": "home read write writeNew mkdir rm rename moveNoReplace stat readdir find",
    "wslexec": ("spawn input resize close shutdown attach output-ack readopt collect-final renew output exited retired "
                "retirement-unresolved /v1/git/exec /v1/process/exec /v1/gh/version /v1/git/batch /v1/process/batch "
                "/v1/git/checkpoint-snapshot /v1/forge/environment /v1/watch/subscribe /v1/watch/unsubscribe watch boot event "
                "error /v1/agent-event /mcp"),
    "service-launcher": "PORACODE_PINNED_SERVICE_V2 PORACODE_BASE_DIR service-startup.log",
    "pty-job-owner": ("bind-v1 prepare-v1 assign-v1 cancel-prepared-v1 close-v1 ready-v1 bound-v1 prepared-v1 assigned-v1 "
                      "cancelled-v1 retired-v1 error-v1"),
    "poracode-cli": "version help status logs backup doctor serve relay pair stop up update uninstall upgrade",
}
# The handshake of the storage writer does not say for which system it was built.
UNNAMED_SYSTEM = {"hostdb-writer"}
QUALIFIED = {
    "poracode-cli": {"service status", "service uninstall", "bundled server commands", "launchd job", "systemd unit", "scheduled task"},
    "execd": {"v5 barrier", "v5 open", "v5 opened", "v6 inventory-commit", "v6 inventory-fenced", "v6 open", "v6 opened",
              "bridge started", "bridge data", "bridge input", "bridge resize", "bridge kill", "bridge exit"},
    "relay-server": {"v3 binary", "forwarded authority"},
    "mcp-relay": {"stdio launcher", "httpRelay v1", "filter unversioned", "filter v1", "filter v2", "filter v3",
                  "schema-only v2", "schema-only v3", "HTTP POST", "HTTP DELETE", "legacy SSE GET",
                  "legacy SSE negotiated POST", "streamable SSE", "reverse requests"},
}


def read_json(path):
    def unique(entries):
        result = dict(entries)
        if len(result) != len(entries):
            raise ValueError(f"duplicate key in {path.name}")
        return result

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)


def inventory(helper):
    folder = crate(helper)
    tests, flags = {}, set()
    for base in (folder, *(NATIVE / "crates" / name for name in SHARED.get(helper, ()))):
        paths = [base] if base.is_file() else sorted(base.rglob("*.rs"))
        if not paths:
            raise ValueError(f"no Rust source in {base}")
        for path in paths:
            text = path.read_text(encoding="utf-8")
            if "windows" not in TARGETS[helper]:
                # A shared crate also has tests for systems without this helper.
                if "#![cfg(windows)]" in text:
                    continue
                text = re.sub(r"#\[cfg\(windows\)\]\s*#\[test\]\s*fn \w+", "", text)
            found = TEST.findall(text)
            if len(found) != text.count("#[test]") + text.count("#[tokio::test"):
                raise ValueError(f"unrecognized Rust test attribute in {path}")
            name = path.relative_to(folder if base == folder else NATIVE).as_posix()
            for test in found:
                key = name + "::" + test
                if key in tests:
                    raise ValueError("ambiguous test " + key)
                tests[key] = []
            if "test" not in name:
                flags.update(FLAGS.findall(text))
    return tests, flags


def update(ledger):
    for helper in HELPERS:
        tests, flags = inventory(helper)
        spec = ledger["helpers"].setdefault(helper, {})
        for key in ("modes", "commands", "errors", "edges", "platforms", "internalFlags"):
            spec.setdefault(key, {})
        for flag in sorted(flags - set(spec["internalFlags"])):
            spec["modes"].setdefault(flag, [])
        spec["rustTests"] = {name: spec.get("rustTests", {}).get(name, []) for name in tests}
    LEDGER.write_text(json.dumps(ledger, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def matches_wire(helper, receipt):
    # The fixture recovers a fresh, isolated HOME. Check the exact release
    # bytes in addition to the structured capability checks in the ledger.
    modes = [("--version" if helper in VERSIONED else "--hello", "hello")]
    if helper == "execd":
        modes.append(("--hello-v6", "inventoryHello"))
    with sandbox("wire") as (root, env):
        for flag, key in modes:
            frames = []
            for folder in (RUST, BIN):
                run = sp.run([executable(folder, helper), flag], env=env, cwd=root,
                             capture_output=True, input=b"", timeout=10, check=False)
                if run.returncode or run.stderr or not run.stdout.endswith(b"\n") or run.stdout.count(b"\n") != 1:
                    return False
                frames.append(run.stdout)
            if frames[0] != frames[1]:
                return False
            if helper in VERSIONED:
                known = receipt.get(key) or {}
                if frames[0].decode() != f"{known.get('helper')} {known.get('helperVersion')}\n":
                    return False
            elif json.loads(frames[0]) != receipt.get(key):
                return False
    return True


def matches_stack(receipt, platform, evidence):
    """A fresh executor result cannot certify a different set of sibling images."""
    stack = receipt.get("stack")
    if not isinstance(stack, dict) or set(stack) != {"rust", "blood"}:
        return False
    if any(not isinstance(arm, dict) or set(arm) != set(STACK) for arm in stack.values()):
        return False
    for name in STACK:
        path = evidence / platform / (name + ".json")
        if not path.is_file():
            return False
        sibling = read_json(path)
        if any(sibling.get(k) != receipt.get(k) for k in ("arch", "kernel", "platform", "hostd")):
            return False
        if any(stack[arm][name] != sibling.get(arm) for arm in stack):
            return False
    return True


def check(helper, spec, platforms, evidence, *, live=True):
    missing = []
    # Some helpers exist on some systems only.
    own = TARGETS[helper]
    platforms = [platform for platform in platforms if platform in own]
    tests, flags = inventory(helper)
    minimum = spec.get("minimumComparisons", {})
    if not minimum or any(type(n) is not int or n < 2 for n in minimum.values()):
        missing.append("missing or invalid repeated-case counts")
    version = spec.get("protocol")
    if version is not None and version != spec["contract"]["hello"].get("protocolVersion"):
        missing.append("conflicting protocol versions")
    required = set(WIRE[helper].split()) | QUALIFIED.get(helper, set())
    if not required <= spec["commands"].keys():
        missing.append(f"missing wire commands: {sorted(required - spec['commands'].keys())}")
    if set(tests) != set(spec["rustTests"]):
        missing.append("stale Rust test list")
    for name in tests:
        required = executable_case(helper, name)
        if required and required not in spec["rustTests"].get(name, ()):
            missing.append(f"{name} must exercise its original executable contract")
    if set(spec["modes"]) | set(spec["internalFlags"]) != flags:
        missing.append("stale CLI inventory")
    if any(not reason for reason in spec["internalFlags"].values()):
        missing.append("unclassified internal flag")
    receipts = {}
    source = sources(helper)
    reference = sources(helper, True)
    for platform in platforms:
        path = evidence / platform / (helper + ".json")
        if not path.is_file():
            missing.append(f"{platform} lacks a differential run")
            continue
        receipt = read_json(path)
        if (receipt.get("helper") != helper or receipt.get("platform") != platform or
                receipt.get("rust") == receipt.get("blood") or
                any(not re.fullmatch("[0-9a-f]{64}", receipt.get(key, "")) for key in ("rust", "blood", "hostd")) or
                receipt.get("source") != source or receipt.get("reference") != reference or
                not receipt.get("cases") or any(type(n) is not int or n <= 0 for n in receipt["cases"].values())):
            missing.append(f"stale or invalid {platform} evidence")
            continue
        contract = spec.get("contract", {})
        hello = {**contract.get("hello", {}), **contract.get("platformHello", {}).get(platform, {})}
        if helper not in UNNAMED_SYSTEM:
            hello |= {"platform": "win32" if platform == "windows" else platform, "arch": receipt.get("arch")}
        if receipt.get("hello") != hello:
            missing.append(f"{platform} identity or capabilities differ from the ledger")
        if helper == "execd":
            if not matches_stack(receipt, platform, evidence):
                missing.append(f"{platform} lacks matching complete stack image evidence")
            inventory_spec = contract["inventoryHello"]
            expected = {**hello, "protocolVersion": inventory_spec["protocolVersion"],
                        "capabilities": [*hello["capabilities"], *inventory_spec["additionalCapabilities"]]}
            if receipt.get("inventoryHello") != expected:
                missing.append(f"{platform} inventory identity or capabilities differ from the ledger")
        if platform == SYSTEM and live:
            for name, folder in (("rust", RUST), ("blood", BIN), ("hostd", RUST)):
                binary = executable(folder, "hostd" if name == "hostd" else helper)
                if not binary.is_file() or binary.is_symlink() or digest(binary) != receipt[name]:
                    missing.append(f"missing or stale {name} binary")
            if not missing and not matches_wire(helper, receipt):
                missing.append(f"{platform} live hello bytes or framing differ")
        if platform == "windows" and receipt.get("arch") != "x64":
            missing.append("Windows run did not use x86-64 artifacts")
        if platform == "linux":
            elf = receipt.get("elf")
            if receipt.get("arch") not in {"arm64", "x64"} or not isinstance(elf, dict) or elf.get("arch") != receipt.get("arch"):
                missing.append("Linux receipt has an unexpected target")
            elif type(elf.get("static")) is not bool or (helper != "execd" and not elf["static"]):
                missing.append("Linux portable release requires static linkage")
            elif live and SYSTEM == "linux" and not missing:
                from linux_release import linkage
                if elf != linkage(executable(BIN, helper)):
                    missing.append("Linux ELF linkage differs from the receipt")
        if platform == "darwin" and receipt.get("arch") != "arm64":
            missing.append("macOS run did not use arm64 artifacts")
        if receipt.get("unavailable"):
            missing.append(f"{platform} has unverified scenarios")
        receipts[platform] = receipt["cases"]

    total = wired = verified = 0
    elsewhere = {}
    used = set()
    for group in ("modes", "commands", "errors", "edges", "rustTests"):
        # Two small programs have no test of their own upstream.
        if not spec[group] and (group != "rustTests" or tests):
            missing.append(f"empty {group}")
        for label, cases in spec[group].items():
            if not isinstance(cases, list) or not cases:
                total += 1
                missing.append(f"{group}.{label} is unwired")
                continue
            if len(set(cases)) != len(cases) or not all(isinstance(c, str) and c for c in cases):
                missing.append(f"{group}.{label} has invalid scenario names")
            used.update(cases)
            targets = [(p, c) for c in cases for p in platforms
                       if p in spec["platforms"].get(c, own)]
            if not targets:
                if group in ("modes", "commands"):
                    elsewhere.setdefault(group, []).append(label)
                continue
            total += 1
            wired += 1
            absent = [(p, c) for p, c in targets if receipts.get(p, {}).get(c, 0) < minimum.get(c, 1)]
            if absent:
                p, c = absent[0]
                actual = receipts.get(p, {}).get(c, 0)
                missing.append(f"{label} lacks {p}/{c} comparisons ({actual}/{minimum.get(c, 1)})")
            else:
                verified += 1
    if set(minimum) - used:
        missing.append("unmapped repeated cases")
    for case, targets in spec["platforms"].items():
        if not targets or len(set(targets)) != len(targets) or not set(targets) <= set(own) or case not in used:
            missing.append(f"bad platform binding for {case}")
    for p, cases in receipts.items():
        unused = set(cases) - used
        if unused:
            missing.append(f"{p} has untracked cases {unused}")
        wrong = [c for c in cases if p not in spec["platforms"].get(c, own)]
        if wrong:
            missing.append(f"{p} has cases excluded by the ledger {wrong}")
    print(f"{helper}: {len(tests)} Rust tests, {wired}/{total} wired, "
          f"{verified}/{total} differentially verified on applicable targets")
    for group, labels in elsewhere.items():
        print(f"  not compared on {', '.join(platforms)}, {group}: {' '.join(labels) if group == 'modes' else ', '.join(labels)}")
    for problem in missing[:8]:
        print("  " + problem)
    return not missing and total == wired == verified


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inventory", action="store_true", help="refresh discovery without claiming parity")
    parser.add_argument("--supervisor-crates", type=Path, metavar="RECEIPT",
                        help="check the source-bound Wave 3B runtime and build-resource evidence")
    parser.add_argument("--platform", choices=PLATFORMS, action="append")
    parser.add_argument("--evidence", type=Path, help="directory with per-platform run receipts")
    parser.add_argument("--recorded", action="store_true", help="check the archived source-bound receipts without local binaries")
    parser.add_argument("helpers", nargs="*")
    args = parser.parse_args()
    # This desktop helper has an ambient permission handshake, a pair of
    # native Linux profiles, and a mutation-verified ledger. Keep those
    # checks next to its source and leave the Rust host selection unchanged.
    desktop = HERE.parent / "computer-use-helper/tests/parity.py"
    if args.inventory and args.helpers == ["computer-use"]:
        sp.run([sys.executable, desktop, "--inventory"], check=True)
        return
    ledger = read_json(LEDGER) if LEDGER.exists() else {"version": 1, "helpers": {}}
    if args.supervisor_crates:
        if args.platform or args.helpers or args.evidence or args.inventory:
            parser.error("--supervisor-crates takes one complete runtime receipt")
        verifier = HERE.parent / "scripts" / "verify_supervisor_crates.py"
        sp.run([sys.executable, "-B", verifier, "--recorded", args.supervisor_crates], check=True)
        return
    if args.inventory:
        update(ledger)
        return
    if ledger["version"] != 1 or set(ledger["helpers"]) != set(HELPERS):
        raise SystemExit("ledger schema or helper set mismatch")
    recorded = args.recorded or (not args.evidence and not (TMP / "evidence").exists())
    evidence = args.evidence or (HERE / "evidence" if recorded else TMP / "evidence")
    print("Checking archived receipts against source" if recorded else "Checking run receipts and local binaries")
    platforms = args.platform or PLATFORMS
    if not args.helpers or "computer-use" in args.helpers:
        # The macOS receipt and its benchmarks live with the mutation ledger.
        # Linux (both architectures) and Windows come from the packaging jobs.
        nested = evidence / "computer-use"
        flat = args.evidence is not None and (
            any(evidence.glob("computer-use-*.json")) or (evidence / "darwin.json").is_file()
        )
        for system in platforms:
            command = [sys.executable, desktop, "--platform", system]
            if args.evidence is not None:
                # Never substitute checked-in results for a missing caller-supplied run.
                use_nested = system != "darwin" and not flat and nested.is_dir()
                command.extend(["--evidence", nested if use_nested else args.evidence])
            elif system != "darwin":
                command.extend(["--evidence", nested if nested.is_dir() else HERE / "evidence/computer-use"])
            if not recorded and SYSTEM == system:
                command.extend(["--live", executable(RUST, "computer-use"), executable(BIN, "computer-use")])
            sp.run(command, check=True)
        if args.helpers and set(args.helpers) == {"computer-use"}:
            return
    results = [check(h, ledger["helpers"][h], platforms, evidence, live=not recorded)
               for h in args.helpers or HELPERS if h != "computer-use" and set(platforms) & set(TARGETS[h])]
    if not all(results):
        raise SystemExit("parity incomplete")
    print("100% of mapped obligations wired, tested and differentially verified on " + ", ".join(platforms))


if __name__ == "__main__":
    main()
