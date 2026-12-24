//! Lexical containment of agent-reported paths. Links are not resolved.

use serde_json::Value;

use crate::native_supervisor::wsl::parse_wsl_unc_path;

/// A project's root: its path, and whether that path is a Windows one.
fn root(location: &Value) -> Option<(&str, bool)> {
    match location["kind"].as_str()? {
        "windows" => Some((location["path"].as_str()?, true)),
        "posix" => Some((location["path"].as_str()?, false)),
        "wsl" => Some((location["linuxPath"].as_str()?, false)),
        _ => None,
    }
}

fn has_drive(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// The segments of `path`, resolved against `base` when it is relative.
fn resolve(base: &[String], path: &str, windows: bool) -> Option<Vec<String>> {
    let separator = |c: char| c == '/' || (windows && c == '\\');
    let mut leading = path.chars().take_while(|c| separator(*c)).count();
    let mut parts = if windows && has_drive(path) {
        // `C:file` is relative to a directory this process does not know.
        path[2..].chars().next().filter(|c| separator(*c))?;
        Vec::new()
    } else if windows && leading >= 2 {
        vec![r"\\".to_owned()]
    } else if windows && leading == 1 {
        base.first().cloned().into_iter().collect()
    } else if leading > 0 {
        leading = 0;
        Vec::new()
    } else {
        base.to_vec()
    };
    let anchor = usize::from(windows && (has_drive(path) || leading >= 2));
    for part in path.split(separator) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.len() > anchor {
                    parts.pop();
                }
            }
            part => parts.push(part.to_owned()),
        }
    }
    Some(parts)
}

fn same(a: &[String], b: &[String], windows: bool) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            if windows {
                a.to_lowercase() == b.to_lowercase()
            } else {
                a == b
            }
        })
}

/// `path` as the project's own system spells it, when it names one there.
fn local(location: &Value, path: &str) -> Option<String> {
    let path = path.trim();
    let linux = if location["kind"] == "wsl" && path.starts_with(r"\\") {
        let (distro, linux) = parse_wsl_unc_path(path)?;
        let own = location["distro"].as_str()?;
        distro.eq_ignore_ascii_case(own).then_some(linux)?
    } else {
        path.to_owned()
    };
    let (_, windows) = root(location)?;
    // A Windows drive path never lies inside a POSIX or in-distro root.
    (windows || !has_drive(&linux)).then_some(linux)
}

/// The root of `location` and `path` as segments, with the path's platform.
fn segments(location: &Value, path: &str) -> Option<(Vec<String>, Vec<String>, bool)> {
    let (base, windows) = root(location)?;
    let base = resolve(&[], base, windows)?;
    let target = resolve(&base, &local(location, path)?, windows)?;
    Some((base, target, windows))
}

/// The key of a file inside the project, the same for every spelling of it.
pub(super) fn project_file(location: &Value, path: &str) -> Option<String> {
    let (base, target, windows) = segments(location, path)?;
    (target.len() > base.len() && same(&target[..base.len()], &base, windows))
        .then(|| target.join("/"))
}

/// Whether two projects share files: one is the other or lies inside it.
pub(super) fn overlap(a: &Value, b: &Value) -> bool {
    let within = |outer: &Value, inner: &Value| {
        let same_system = outer["kind"] == inner["kind"]
            && (outer["kind"] != "wsl"
                || outer["distro"].as_str().is_some_and(|distro| {
                    inner["distro"]
                        .as_str()
                        .is_some_and(|other| distro.eq_ignore_ascii_case(other))
                }));
        same_system
            && root(inner)
                .and_then(|(path, _)| segments(outer, path))
                .is_some_and(|(base, target, windows)| {
                    target.len() >= base.len() && same(&target[..base.len()], &base, windows)
                })
    };
    within(a, b) || within(b, a)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_files_inside_the_project_count() {
        let posix = json!({"kind":"posix","path":"/repo"});
        assert_eq!(
            project_file(&posix, "src/a.rs"),
            project_file(&posix, "/repo/./src/b/../a.rs")
        );
        for outside in [
            "/repo",
            "/repository/a",
            "../a",
            "/tmp/plan.md",
            r"C:\repo\a",
        ] {
            assert_eq!(project_file(&posix, outside), None, "{outside}");
        }
        let windows = json!({"kind":"windows","path":r"C:\Work\Repo"});
        for inside in [r"src\a.rs", r"c:\work\repo\a.rs", "C:/Work/Repo/a.rs"] {
            assert!(project_file(&windows, inside).is_some(), "{inside}");
        }
        for outside in [r"D:\Work\Repo\a.rs", r"C:\Work\a.rs", "C:a.rs", r"..\a"] {
            assert_eq!(project_file(&windows, outside), None, "{outside}");
        }
        let wsl = json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/home/me/repo"});
        assert!(project_file(&wsl, r"\\wsl.localhost\ubuntu\home\me\repo\a").is_some());
        assert!(project_file(&wsl, "/home/me/repo/a").is_some());
        assert_eq!(
            project_file(&wsl, r"\\wsl.localhost\Debian\home\me\repo\a"),
            None
        );
    }

    #[test]
    fn projects_overlap_when_one_holds_the_other() {
        let at = |path: &str| json!({"kind":"posix","path":path});
        assert!(overlap(&at("/repo"), &at("/repo")));
        assert!(overlap(&at("/repo/sub"), &at("/repo")));
        assert!(!overlap(&at("/repo"), &at("/repo-two")));
        assert!(!overlap(
            &at("/repo"),
            &json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/repo"})
        ));
    }
}
