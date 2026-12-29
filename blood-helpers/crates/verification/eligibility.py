"""OS selection from the Rust file, module and function guards.

A portable Blood fixture can exercise a decision on another OS. Preserve
that evidence separately from running the original OS-specific contract.
"""

from __future__ import annotations

ALL = frozenset({"darwin", "linux", "win32"})
UNIX = ALL - {"win32"}
WINDOWS = frozenset({"win32"})
LINUX = frozenset({"linux"})
STAGED = "poracode-hello/src/backend/tests.rs::staged_bundle_matches_host_contract"
WINDOWS_PROBE = "poracode-hello/src/lib.rs::windows_probe_is_hidden_and_bounds_output_and_exit"

UNIX_TESTS = {
    "poracode-hello/src/backend/tests.rs::all_or_nothing_preflight_has_no_sibling_or_raw_error_leaks",
    "poracode-hello/src/backend/tests.rs::the_rust_inventory_starts_only_what_the_host_starts_itself",
    "poracode-hello/src/backend/tests.rs::preflight_uses_one_deadline_and_rust_does_not_run_blood",
    "poracode-hello/src/lib.rs::hello_drains_output_and_rejects_oversized_output",
    "poracode-hello/src/lib.rs::hello_timeout_includes_stdout_held_by_a_descendant",
    "poracode-supervisor/src/provider_transport.rs::opt_in_transport_eof_closes_stdin_before_killing_child",
    "poracode-supervisor/src/provider_transport.rs::acp_parse_error_round_trips_before_normalized_stdio_messages",
    "poracode-supervisor/src/skills_scanner.rs::skips_symlinked_directories_and_files",
}


def platforms(key):
    source, test = key.split("::")
    if source in {"poracode-paths/tests/containment.rs", "poracode-winres/tests/windows_resource.rs"}:
        return WINDOWS
    if key == WINDOWS_PROBE:
        return WINDOWS
    if source == "poracode-paths/tests/linux_mutations.rs" or key in UNIX_TESTS:
        return UNIX
    if source == "poracode-terminal/src/linux_session.rs":
        return LINUX
    if source == "poracode-watch/src/tests.rs":
        if test == "root_spelling_ignores_ascii_case_but_the_rules_do_not":
            return WINDOWS
        if test not in {
            "drops_only_what_every_containing_root_ignores",
            "a_linked_checkout_counts_only_when_it_comes_or_goes",
        }:
            return LINUX
    return ALL


def applicable(key, platform_name, staged):
    return platform_name in platforms(key) and (staged or key != STAGED)


def portable(key, platform_name):
    if platform_name in platforms(key):
        return False
    source = key.split("::")[0]
    return (
        source in {"poracode-terminal/src/linux_session.rs", "poracode-watch/src/tests.rs"}
        or source == "poracode-paths/tests/containment.rs"
        and platform_name in UNIX
    )


def selection(links, platform_name, staged):
    if platform_name not in ALL:
        raise ValueError(f"unsupported qualification platform {platform_name}")
    native, analogues, excluded = {}, {}, {}
    for key, link in links.items():
        if applicable(key, platform_name, staged):
            native[key] = link["test"]
        elif portable(key, platform_name):
            analogues[key] = link["test"]
        else:
            excluded[key] = "requires staged helpers" if key == STAGED else "target OS"
    return {"verified": native, "portable": analogues, "excluded": excluded}


def selected_plan(links, plan, platform_name, staged):
    excluded = selection(links, platform_name, staged)["excluded"]
    unavailable = {links[k]["test"] for k in excluded}
    selected = []
    for label, item, tests in plan:
        names = [name for name in tests if name not in unavailable]
        if names:
            selected.append((label, item, names))
    return selected
