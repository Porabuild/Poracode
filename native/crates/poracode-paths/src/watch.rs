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
    if matches!(name, "FETCH_HEAD" | "index.lock")
        || name.starts_with(".watchman-cookie-")
        || name.starts_with("logs/")
        || name.starts_with("objects/")
    {
        return true;
    }
    let parts: Vec<_> = name.split('/').collect();
    parts.first() == Some(&"worktrees")
        && parts.get(1).is_some_and(|name| !name.is_empty())
        && (parts.len() == 2 || (parts.len() == 3 && matches!(parts[2], "index" | "index.lock")))
}

#[cfg(test)]
mod tests {
    use super::git_noise;

    #[test]
    fn index_changes_are_observable_but_lock_files_are_noise() {
        assert!(!git_noise("index"));
        assert!(git_noise("index.lock"));
        assert!(!git_noise("HEAD"));
    }
}
