//! Noise filters shared by local and WSL project watchers. Input uses slash-separated relative paths.

// Mirrored in src/supervisor/projectWatcherFilters.ts.
pub fn ignored_tree(name: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "node_modules/",
        ".poracode/worktrees/",
        ".next/",
        "dist/",
        "build/",
        ".turbo/",
        "__pycache__/",
        ".venv/",
        "target/debug/",
        "target/release/",
        ".vite/",
        ".cache/",
        ".swc/",
        ".parcel-cache/",
        ".tmp/",
    ];
    const SEGMENTS: &[&str] = &[
        "/node_modules/",
        "/.next/",
        "/.turbo/",
        "/__pycache__/",
        "/.venv/",
        "/target/debug/",
        "/target/release/",
        "/.vite/",
        "/.cache/",
        "/.swc/",
        "/.parcel-cache/",
        "/.tmp/",
    ];
    name == ".git"
        || name.starts_with(".git/")
        || name.contains("/.git/")
        || PREFIXES.iter().any(|prefix| name.starts_with(prefix))
        || SEGMENTS.iter().any(|segment| name.contains(segment))
        || name.split('/').enumerate().any(|(index, segment)| {
            if segment != "target" {
                return false;
            }
            let mut tail = name.split('/').skip(index + 1);
            tail.next().is_some_and(|target| {
                target
                    .split_once('-')
                    .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
            }) && matches!(tail.next(), Some("debug" | "release"))
                && tail.next().is_some()
        })
}

pub fn git_noise(name: &str) -> bool {
    // The build gate writes heartbeats in the common Git directory every five
    // seconds. They must not trigger status scans of every linked checkout.
    if name == "poracode-heavy-gate" || name.starts_with("poracode-heavy-gate/") {
        return true;
    }
    // A read-only Git command can create and unlink fsmonitor cookies. The
    // main checkout also sees each linked checkout's private Git directory.
    let relative = match name.strip_prefix("worktrees/") {
        Some(path) if !path.is_empty() => match path.split_once('/') {
            None | Some((_, "index")) => return true,
            Some((_, rest)) => rest,
        },
        _ => name,
    };
    matches!(
        relative,
        "FETCH_HEAD"
            | "FETCH_HEAD.lock"
            | "index.lock"
            | "fsmonitor--daemon"
            | "fsmonitor--daemon.ipc"
    ) || relative.starts_with("fsmonitor--daemon/")
        || relative.starts_with(".watchman-cookie-")
        || relative.starts_with("logs/")
        || relative.starts_with("objects/")
}

#[cfg(test)]
mod tests {
    use super::git_noise;

    #[test]
    fn build_gate_writes_are_quiet_but_similarly_named_refs_are_not() {
        assert!(git_noise("poracode-heavy-gate"));
        assert!(git_noise("poracode-heavy-gate/slot-0/heartbeat"));
        assert!(git_noise("poracode-heavy-gate/fast/slot-1/owner.json"));
        assert!(!git_noise("refs/heads/poracode-heavy-gate"));
        assert!(!git_noise("poracode-heavy-gate-other/heartbeat"));
    }

    #[test]
    fn read_only_git_activity_is_quiet_in_both_git_directories() {
        for prefix in ["", "worktrees/topic/"] {
            for name in [
                "fsmonitor--daemon/cookies/123-4",
                "fsmonitor--daemon.ipc",
                "FETCH_HEAD.lock",
                "FETCH_HEAD",
                "logs/HEAD",
                "index.lock",
            ] {
                assert!(git_noise(&format!("{prefix}{name}")), "{prefix}{name}");
            }
            for name in [
                "refs/heads/fsmonitor--daemon",
                "HEAD",
                "config",
                "packed-refs",
                "refs/remotes/origin/main",
            ] {
                assert!(!git_noise(&format!("{prefix}{name}")), "{prefix}{name}");
            }
        }
    }

    #[test]
    fn index_changes_are_observable_but_lock_files_are_noise() {
        assert!(!git_noise("index"));
        assert!(git_noise("index.lock"));
        assert!(!git_noise("HEAD"));
    }
}
