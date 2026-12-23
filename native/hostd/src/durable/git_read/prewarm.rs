//! A once-per-process warm-up of the checkouts a remote client is likely to
//! open first, so it finds their state and stale tracking refs repaired.

use super::*;

const MAX_TARGETS: usize = 4;

/// Where the once-per-process warm-up stands.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum Prewarm {
    #[default]
    Idle,
    Due,
    Done,
}

impl DurableServices {
    /// Have a git worker read the most recent threads' checkouts, live turns
    /// first. Later calls do nothing. The caller is opening its listener, and
    /// a large catalog or a slow drive must not delay that.
    pub fn prewarm_git_read(&self) {
        self.git_read.change(|state| {
            if state.prewarm == Prewarm::Idle {
                state.prewarm = Prewarm::Due;
            }
        });
    }

    /// `false` when no warm-up is due.
    pub(super) fn run_due_prewarm(&self) -> bool {
        {
            let mut state = lock_unpoisoned(&self.git_read.state);
            if state.prewarm != Prewarm::Due {
                return false;
            }
            state.prewarm = Prewarm::Done;
        }
        self.prewarm_git_checkouts(|path| {
            !self.shutdown.is_triggered() && std::path::Path::new(path).is_dir()
        });
        true
    }

    pub(super) fn prewarm_git_checkouts(&self, is_dir: impl Fn(&str) -> bool) {
        match self.recent_checkouts(is_dir) {
            Ok(interests) if interests.is_empty() => {}
            Ok(interests) => self.observe_git_interests(&interests),
            Err(error) => {
                eprintln!("poracode-hostd: could not read threads to warm up git: {error}");
            }
        }
    }

    fn recent_checkouts(&self, is_dir: impl Fn(&str) -> bool) -> Result<Vec<Value>, String> {
        let threads = self.db.threads(None)?;
        let threads = threads.as_array().map_or(&[][..], Vec::as_slice);
        // One read for all projects: a lookup of its own for each would parse
        // the icons of every project again.
        let registry = self
            .db
            .execute_op("read_location_registry", &json!({}))
            .map_err(|error| error.message)?;
        let locations: HashMap<&str, &Value> = registry["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|project| Some((project["id"].as_str()?, &project["location"])))
            .collect();
        Ok(recent_targets(threads, |project, worktree| {
            may_have_checkout(locations.get(project).copied(), worktree, &is_dir)
        }))
    }
}

/// A folder that is gone has nothing to warm, and reading it would tell every
/// client about an empty checkout at each start. The folders of a distribution
/// are not probed from here.
fn may_have_checkout(
    location: Option<&Value>,
    worktree: Option<&str>,
    is_dir: &impl Fn(&str) -> bool,
) -> bool {
    let kind = location.and_then(|location| location["kind"].as_str());
    !matches!(kind, Some("windows" | "posix"))
        || worktree
            .or_else(|| location?["path"].as_str())
            .is_none_or(is_dir)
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
