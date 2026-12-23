//! A once-per-process warm-up of the checkouts a remote client is likely to
//! open first, so it finds their state and stale tracking refs repaired.

use super::*;

const MAX_TARGETS: usize = 4;

impl DurableServices {
    /// Queue the most recent threads' checkouts, live turns first. Later calls
    /// do nothing.
    pub fn prewarm_git_read(&self) {
        self.prewarm_git_checkouts(|path| std::path::Path::new(path).is_dir());
    }

    pub(super) fn prewarm_git_checkouts(&self, is_dir: impl Fn(&str) -> bool) {
        {
            let mut state = lock_unpoisoned(&self.git_read.state);
            if std::mem::replace(&mut state.prewarmed, true) {
                return;
            }
        }
        match self.db.threads(None) {
            Ok(threads) => {
                let threads = threads.as_array().map_or(&[][..], Vec::as_slice);
                let interests = recent_targets(threads, |project, worktree| {
                    self.may_have_checkout(project, worktree, &is_dir)
                });
                if !interests.is_empty() {
                    self.observe_git_interests(&interests);
                }
            }
            Err(error) => {
                eprintln!("poracode-hostd: could not read threads to warm up git: {error}");
            }
        }
    }

    /// A folder that is gone has nothing to warm, and reading it would tell
    /// every client about an empty checkout at each start. The folders of a
    /// distribution are not probed from here.
    fn may_have_checkout(
        &self,
        project: &str,
        worktree: Option<&str>,
        is_dir: &impl Fn(&str) -> bool,
    ) -> bool {
        let location = self
            .db
            .execute_op("read_project", &json!({ "id": project }))
            .map_or(Value::Null, |mut row| row["location"].take());
        !matches!(location["kind"].as_str(), Some("windows" | "posix"))
            || worktree
                .or_else(|| location["path"].as_str())
                .is_none_or(is_dir)
    }
}

fn recent_targets(
    threads: &[Value],
    present_checkout: impl Fn(&str, Option<&str>) -> bool,
) -> Vec<Value> {
    let present = |value: &Value| value.as_str().is_some_and(|text| !text.is_empty());
    let mut local: Vec<&Value> = threads
        .iter()
        .filter(|thread| {
            thread["archived"] != true
                && thread["archived"] != 1
                && thread["projectId"] != crate::db::HOME_PROJECT_ID
                && !present(&thread["remoteServerId"])
                && !present(&thread["remoteId"])
        })
        .collect();
    let active = |thread: &Value| thread["status"].as_str().is_some_and(is_turn_status);
    local.sort_by(|a, b| {
        (active(b), b["updatedAt"].as_str()).cmp(&(active(a), a["updatedAt"].as_str()))
    });
    let mut seen = BTreeSet::new();
    local
        .into_iter()
        .filter_map(|thread| {
            let project = thread["projectId"].as_str()?;
            let path = thread["worktreePath"]
                .as_str()
                .filter(|path| !path.is_empty());
            (seen.insert((project, path)) && present_checkout(project, path)).then(|| {
                let mut interest =
                    json!({ "kind": "target", "projectId": project, "includePrDetails": true });
                if let Some(path) = path {
                    interest["worktreePath"] = json!(path);
                }
                interest
            })
        })
        .take(MAX_TARGETS)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_turns_come_first_then_the_newest_up_to_four_checkouts() {
        let thread = |path: &str, at: &str, status: &str| {
            json!({ "projectId": "p", "worktreePath": path, "status": status,
                "archived": false, "updatedAt": at })
        };
        let mut threads = vec![
            thread("/a", "2026-01-05", "idle"),
            thread("/a", "2026-01-04", "idle"),
            thread("/b", "2026-01-03", "idle"),
            thread("/c", "2026-01-02", "idle"),
            thread("/d", "2026-01-01", "working"),
            thread("/e", "2025-01-01", "idle"),
        ];
        threads.push(json!({ "projectId": "p", "archived": true, "updatedAt": "2027-01-01" }));
        let paths = |present: fn(&str, Option<&str>) -> bool| -> Vec<Value> {
            recent_targets(&threads, present)
                .iter()
                .map(|interest| interest["worktreePath"].clone())
                .collect()
        };
        assert_eq!(paths(|_, _| true), ["/d", "/a", "/b", "/c"]);
        // A checkout that is gone does not take one of the four places.
        assert_eq!(
            paths(|_, path| path != Some("/a")),
            ["/d", "/b", "/c", "/e"]
        );
    }
}
