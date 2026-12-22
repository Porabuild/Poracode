//! Where a thread's files really are.

use serde_json::{Value, json};

/// The worktree a thread runs in, or the project root when it has none.
/// Mirrors `resolveProjectLocation` in `src/shared/worktree.ts`.
pub(crate) fn thread_location(project: &Value, thread: &Value) -> Value {
    let Some(path) = thread["worktreePath"].as_str().filter(|p| !p.is_empty()) else {
        return project.clone();
    };
    let mut location = json!({ "kind": project["kind"] });
    if project["kind"] == "wsl" {
        let distro = project["distro"].as_str().unwrap_or_default();
        location["distro"] = json!(distro);
        location["linuxPath"] = json!(path);
        location["uncPath"] = json!(format!(
            "\\\\wsl.localhost\\{distro}\\{}",
            path.trim_start_matches('/').replace('/', "\\")
        ));
    } else {
        location["path"] = json!(path);
    }
    if let Some(server) = project.get("remoteServerId").filter(|v| !v.is_null()) {
        location["remoteServerId"] = server.clone();
    }
    location
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_worktree_replaces_the_project_path_and_keeps_its_environment() {
        let root = json!({"kind":"posix","path":"/repo","remoteServerId":"s"});
        assert_eq!(thread_location(&root, &json!({})), root);
        assert_eq!(thread_location(&root, &json!({"worktreePath":null})), root);
        assert_eq!(
            thread_location(&root, &json!({"worktreePath":"/trees/a"})),
            json!({"kind":"posix","path":"/trees/a","remoteServerId":"s"})
        );
        assert_eq!(
            thread_location(
                &json!({"kind":"windows","path":"C:\\repo"}),
                &json!({"worktreePath":"C:\\trees\\a"})
            ),
            json!({"kind":"windows","path":"C:\\trees\\a"})
        );
        assert_eq!(
            thread_location(
                &json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/repo",
                    "uncPath":"\\\\wsl.localhost\\Ubuntu\\repo"}),
                &json!({"worktreePath":"/home/me/a"})
            ),
            json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/home/me/a",
                "uncPath":"\\\\wsl.localhost\\Ubuntu\\home\\me\\a"})
        );
    }
}
