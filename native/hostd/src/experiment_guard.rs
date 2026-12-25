//! Refuses changes to threads and checkouts that a running experiment owns.
//! Only the experiment controls may move, end or delete a candidate. When
//! ownership cannot be read, every guarded change is refused.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::command::{CommandError, Outcome};
use crate::db::EmbeddedDb;
use crate::http_v3::workspace::normalize_posix_path;
use crate::removals::Claim;
use crate::worktree_location::thread_location;
use poracode_hostdb_writer::writer::OpError;

#[cfg(test)]
mod tests;

/// Writes to files or Git state inside one checkout.
const CHECKOUT_MUTATIONS: &[&str] = &[
    "writeProjectFile",
    "createProjectEntry",
    "renameProjectEntry",
    "moveProjectEntry",
    "deleteProjectEntry",
    "gitStage",
    "gitStagePaths",
    "gitUnstage",
    "gitRevert",
    "gitStageAll",
    "gitUnstageAll",
    "gitRevertAll",
    "gitCommit",
    "gitPull",
    "gitPullRebase",
    "gitPush",
    "gitSync",
    "gitSyncRebase",
    "gitPullFromSource",
    "gitAbortMerge",
    "gitFinishMerge",
    "restoreFileCheckpoint",
];

const THREAD_MUTATIONS: &[&str] = &["rollbackThreadConversation", "restoreFileCheckpoint"];

const LIFECYCLE_MUTATIONS: &[&str] = &[
    "gitSwitchBranch",
    "gitDeleteBranch",
    "gitRemoveWorktree",
    "gitMergeToSource",
    "gitPruneWorktrees",
];

pub struct Experiments {
    revision: Value,
    /// The group of the thread that the read was asked about.
    group: Option<String>,
    records: Vec<Value>,
}

impl Experiments {
    pub fn read(db: &EmbeddedDb, thread_id: Option<&str>) -> Outcome<Self> {
        let (authority, records) = authority(db, json!({ "threadId": thread_id }))?;
        Ok(Self {
            revision: authority["revision"].clone(),
            group: authority["groupId"].as_str().map(str::to_owned),
            records,
        })
    }

    pub fn refuse_candidates<'i>(&self, ids: impl IntoIterator<Item = &'i str>) -> Outcome<()> {
        let owned: HashSet<&str> = self
            .records
            .iter()
            .flat_map(candidates)
            .filter_map(|candidate| candidate["threadId"].as_str())
            .collect();
        if ids.into_iter().any(|id| owned.contains(id)) {
            return Err(owned_error());
        }
        Ok(())
    }

    /// Checks both ends of a group change and returns the revision that the
    /// database compares again when it writes.
    pub fn check_group_change(&self, next: Option<&str>) -> Outcome<Value> {
        let previous = self.group.as_deref();
        let owned = |group: Option<&str>| {
            group.is_some_and(|id| self.records.iter().any(|record| record["id"] == id))
        };
        if previous != next && (owned(previous) || owned(next)) {
            return Err(owned_error());
        }
        Ok(self.revision.clone())
    }

    pub fn group(&self) -> Option<&str> {
        self.group.as_deref()
    }
}

pub fn refuse_candidates<'i>(
    db: &EmbeddedDb,
    ids: impl IntoIterator<Item = &'i str>,
) -> Outcome<()> {
    Experiments::read(db, None)?.refuse_candidates(ids)
}

/// Checks one supervisor procedure that can detach or overwrite a candidate.
/// The app's own window has the experiment controls, so it skips this check.
pub fn check_procedure(db: &EmbeddedDb, procedure: &str, payload: &Value) -> Outcome<()> {
    let edits_checkout = CHECKOUT_MUTATIONS.contains(&procedure);
    let edits_thread = THREAD_MUTATIONS.contains(&procedure);
    if !edits_checkout && !edits_thread && !LIFECYCLE_MUTATIONS.contains(&procedure) {
        return Ok(());
    }
    let checkouts = read_checkouts(db)?;
    let thread_id = payload["threadId"].as_str();
    if edits_thread
        && checkouts
            .iter()
            .any(|c| Some(c.thread_id.as_str()) == thread_id)
    {
        return Err(owned_error());
    }

    let project = &payload["projectLocation"];
    let edited = match &payload["worktreeLocation"] {
        Value::Null => project,
        location => location,
    };
    let branch = payload["branch"].as_str();
    let owned = checkouts.iter().any(|checkout| {
        // A candidate whose project or folder is unknown could be anywhere.
        let Some(root) = &checkout.project else {
            return true;
        };
        let same_project = same_place(root, project);
        let unplaced = checkout.path.is_none();
        match procedure {
            "gitPruneWorktrees" => same_place(root, edited),
            "gitSwitchBranch" => {
                unplaced
                    || checkout.is_at(project)
                    || (branch == Some(&checkout.branch)
                        && (same_project || takes_held_branch(procedure, payload)))
            }
            "gitDeleteBranch" => same_project && branch == Some(&checkout.branch),
            "gitRemoveWorktree" => {
                same_project
                    && (unplaced
                        || checkout.is_at(&thread_location(
                            project,
                            &json!({ "worktreePath": payload["path"] }),
                        )))
            }
            "gitMergeToSource" => {
                same_project
                    && (payload["worktreeBranch"] == checkout.branch.as_str()
                        || checkout.is_at(&payload["worktreeLocation"]))
            }
            _ => edits_checkout && (unplaced || checkout.is_at(edited)),
        }
    });
    if owned { Err(owned_error()) } else { Ok(()) }
}

/// Whether a branch switch may detach another worktree. The request can come
/// from any checkout of the repository, and no experiment control sends it, so
/// the app's own window is checked too.
pub fn takes_held_branch(procedure: &str, payload: &Value) -> bool {
    procedure == "gitSwitchBranch" && payload["detachOtherWorktree"] == true
}

/// The project whose removal an experiment intent has to stay out of. `None`
/// for the removal's own cleanup (`remove-project`) and for a command whose
/// record is unknown, which the writer refuses itself.
pub(crate) fn intent_project(db: &EmbeddedDb, input: &Value) -> Result<Option<String>, OpError> {
    let command = &input["command"];
    let project = match command["kind"].as_str() {
        Some("create" | "replace") => command["record"]["projectId"].clone(),
        Some("remove") => match command["experimentId"].as_str() {
            Some(id) => db.execute_op("experiment_snapshot", &json!({ "ids": [id] }))?["records"]
                [id]["projectId"]
                .clone(),
            None => Value::Null,
        },
        _ => Value::Null,
    };
    Ok(project.as_str().map(str::to_owned))
}

/// Refuses to create worktrees for an experiment that was removed while its
/// request was on the way. Nothing would ever clean those worktrees up. The
/// claim holds off the project's removal while they are created.
pub(crate) fn check_preparation<'a>(db: &'a EmbeddedDb, payload: &Value) -> Outcome<Claim<'a>> {
    let project = preparation_owner(db, payload)?;
    let Some(claim) = db.removals().prepare_in_project(&project) else {
        return Err(preparation_refused());
    };
    // A removal that ended before the claim took the experiment with it.
    preparation_owner(db, payload)?;
    Ok(claim)
}

/// The project of the one experiment that asks for these worktrees.
fn preparation_owner(db: &EmbeddedDb, payload: &Value) -> Outcome<String> {
    let (authority, records) = authority(db, json!({ "checkouts": true }))?;
    let requested = payload["candidates"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let mut owners = records.iter().filter(|record| {
        let has_project = authority["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|project| project["id"] == record["projectId"]);
        has_project
            && requested.iter().all(|request| {
                candidates(record).any(|candidate| {
                    candidate["worktreeState"] != "removed"
                        && candidate["worktreeOwnerToken"] == request["ownerToken"]
                        && candidate["threadId"] == request["threadId"]
                        && candidate["worktreeBranch"] == request["branch"]
                })
            })
    });
    match (owners.next(), owners.next()) {
        (Some(owner), None) if !requested.is_empty() => owner["projectId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(preparation_refused),
        _ => Err(preparation_refused()),
    }
}

fn preparation_refused() -> CommandError {
    CommandError::new(
        409,
        "experiment_changed",
        "The experiment was removed or changed before its worktrees were created.",
    )
}

struct Checkout {
    thread_id: String,
    project: Option<Value>,
    path: Option<String>,
    branch: String,
}

impl Checkout {
    fn is_at(&self, location: &Value) -> bool {
        let (Some(root), Some(path)) = (&self.project, &self.path) else {
            return false;
        };
        let own = thread_location(root, &json!({ "worktreePath": path }));
        same_place(&own, location)
    }
}

/// Every place a candidate occupies. The recorded checkout stays protected
/// after a repair moves the thread to another path or branch.
fn read_checkouts(db: &EmbeddedDb) -> Outcome<Vec<Checkout>> {
    let (authority, records) = authority(db, json!({ "checkouts": true }))?;
    let by_id = |key: &str| -> HashMap<String, &Value> {
        authority[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row)))
            .collect()
    };
    let projects = by_id("projects");
    let threads = by_id("threads");
    let text = |value: &Value| value.as_str().map(str::to_owned);
    let mut checkouts = Vec::new();
    for record in &records {
        let project = record["projectId"]
            .as_str()
            .and_then(|id| projects.get(id))
            .map(|row| row["location"].clone());
        for candidate in candidates(record) {
            if candidate["worktreeState"] == "removed" {
                continue;
            }
            let thread_id = text(&candidate["threadId"]).unwrap_or_default();
            let live = threads
                .get(&thread_id)
                .filter(|row| row["projectId"] == record["projectId"]);
            let live_path = live.and_then(|row| text(&row["worktreePath"]));
            let branch = text(&candidate["worktreeBranch"]).unwrap_or_default();
            let path = text(&candidate["worktreePath"]).or_else(|| live_path.clone());
            let live_branch = live
                .and_then(|row| text(&row["worktreeBranch"]))
                .unwrap_or_else(|| branch.clone());
            if live_path.is_some() && (live_path != path || live_branch != branch) {
                checkouts.push(Checkout {
                    thread_id: thread_id.clone(),
                    project: project.clone(),
                    path: live_path,
                    branch: live_branch,
                });
            }
            checkouts.push(Checkout {
                thread_id,
                project: project.clone(),
                path,
                branch,
            });
        }
    }
    Ok(checkouts)
}

fn candidates(record: &Value) -> impl Iterator<Item = &Value> {
    record["candidates"].as_array().into_iter().flatten()
}

fn authority(db: &EmbeddedDb, input: Value) -> Outcome<(Value, Vec<Value>)> {
    let authority = db
        .execute_op("read_experiment_authority", &input)
        .map_err(|_| unavailable())?;
    let Some(raw) = authority["raw"].as_str() else {
        return Ok((authority, Vec::new()));
    };
    let mut document: Value = serde_json::from_str(raw).map_err(|_| unavailable())?;
    let records = match document.pointer_mut("/state/experiments").map(Value::take) {
        Some(Value::Object(records)) if document["version"] == 1 => records,
        _ => return Err(unavailable()),
    };
    let valid = records.iter().all(|(id, record)| {
        record["id"] == id.as_str()
            && record["projectId"].is_string()
            && record["candidates"].is_array()
            && candidates(record).all(|candidate| {
                candidate["threadId"].is_string() && candidate["worktreeBranch"].is_string()
            })
    });
    if !valid {
        return Err(unavailable());
    }
    Ok((authority, records.into_iter().map(|(_, r)| r).collect()))
}

/// Compares the folders themselves, so an alias such as a symlink, a UNC form
/// or another letter case cannot hide a candidate.
fn same_place(left: &Value, right: &Value) -> bool {
    let left = place_keys(left);
    place_keys(right).iter().any(|key| left.contains(key))
}

fn place_keys(location: &Value) -> Vec<String> {
    let mut keys = Vec::new();
    if let (Some(distro), Some(path)) = (
        location["distro"].as_str(),
        location["linuxPath"].as_str().filter(|p| !p.is_empty()),
    ) {
        let distro = distro.to_lowercase();
        keys.push(format!("wsl:{distro}:{}", normalize_posix_path(path)));
    }
    let native = location["path"].as_str().or(location["uncPath"].as_str());
    if let Some(path) = native.filter(|path| !path.is_empty()) {
        let resolved = std::fs::canonicalize(Path::new(path))
            .map_or_else(|_| path.to_owned(), |p| p.to_string_lossy().into_owned());
        let plain = match resolved.strip_prefix(r"\\?\") {
            Some(rest) => match rest.strip_prefix(r"UNC\") {
                Some(share) => format!(r"\\{share}"),
                None => rest.to_owned(),
            },
            None => resolved,
        };
        let path = normalize_posix_path(&plain.replace('\\', "/"));
        keys.push(format!("path:{}", path.to_lowercase()));
    }
    keys
}

fn owned_error() -> CommandError {
    CommandError::new(
        409,
        "experiment_owned",
        "Experiment candidates can only be changed from the desktop experiment controls.",
    )
}

fn unavailable() -> CommandError {
    CommandError::new(
        503,
        "experiment_state_unavailable",
        "Experiment ownership could not be verified.",
    )
}
