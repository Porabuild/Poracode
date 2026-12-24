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

/// Whether project watchers ignore a change at `name`, relative to the root.
///
/// With a trailing slash the answer holds for everything below that folder, so
/// a watcher can leave the whole folder out.
pub fn project_noise(name: &str) -> bool {
    // Creating or replacing `.git` itself changes which repository this is.
    name.strip_prefix(".git/")
        .map_or_else(|| name != ".git" && ignored_tree(name), git_noise)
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
    use super::{git_noise, ignored_tree, project_noise};

    #[test]
    fn an_ignored_folder_ignores_everything_below_it() {
        let parts = [
            "",
            ".git",
            "objects",
            "logs",
            "worktrees",
            "topic",
            "refs",
            "index",
            "index.lock",
            "fsmonitor--daemon",
            ".watchman-cookie-1",
            "node_modules",
            "dist",
            "build",
            "target",
            "x86_64-linux",
            "debug",
            ".poracode",
            ".cache",
            "src",
        ];
        let mut ignored = 0;
        for a in parts {
            for b in parts {
                for c in parts {
                    let folder = [a, b, c]
                        .iter()
                        .filter(|part| !part.is_empty())
                        .fold(String::new(), |path, part| path + part + "/");
                    for noise in [project_noise, git_noise, ignored_tree] {
                        if !noise(&folder) {
                            continue;
                        }
                        ignored += 1;
                        for child in parts.iter().filter(|part| !part.is_empty()) {
                            assert!(noise(&format!("{folder}{child}")), "{folder}{child}");
                            assert!(noise(&format!("{folder}{child}/x")), "{folder}{child}/x");
                        }
                    }
                }
            }
        }
        assert!(ignored > 1000);
    }

    #[test]
    fn project_noise_keeps_git_changes_that_matter() {
        for name in [
            ".git",
            ".git/",
            ".git/HEAD",
            ".git/index",
            ".git/refs/heads/dist/x",
        ] {
            assert!(!project_noise(name), "{name}");
        }
        for name in [
            ".git/worktrees/topic/",
            ".git/worktrees/topic/HEAD",
            "node_modules",
            "src/",
        ] {
            assert!(!project_noise(name), "{name}");
        }
        for name in [
            ".git/objects/",
            ".git/index.lock",
            ".git/worktrees/topic/logs/",
            "vendor/lib/.git/HEAD",
            "node_modules/",
            ".poracode/worktrees/",
            "app/node_modules/pkg/index.js",
        ] {
            assert!(project_noise(name), "{name}");
        }
    }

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
