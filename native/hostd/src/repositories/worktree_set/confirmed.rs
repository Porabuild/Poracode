//! The work a user agreed to lose with a thread folder.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::command::{CommandError, Outcome};
use crate::native_supervisor::git_workspace::WorkAtRisk;

const FIELD: &str = "confirmedRepositoryWork";
/// Mirrors `confirmedRepositoryWorkSchema` in `src/shared/contracts`.
const MAX_ENTRIES: usize = 500;
const MAX_ID_BYTES: usize = 4096;

/// The entries of `inspectWorktreeRemoval` that the user confirmed.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ConfirmedWork(BTreeMap<String, WorkAtRisk>);

impl ConfirmedWork {
    /// Reads the field of a request. Without it, nothing is confirmed.
    pub(crate) fn read(request: &Value) -> Outcome<Self> {
        let Some(value) = request.get(FIELD) else {
            return Ok(Self::default());
        };
        let list = value
            .as_array()
            .filter(|list| list.len() <= MAX_ENTRIES)
            .ok_or_else(|| malformed("must be a list of at most 500 repositories"))?;
        let mut entries = BTreeMap::new();
        for entry in list {
            let id = entry["repositoryId"]
                .as_str()
                .filter(|id| id.len() <= MAX_ID_BYTES)
                .ok_or_else(|| malformed("needs the id of every repository"))?;
            let count = |key: &str| {
                entry[key]
                    .as_u64()
                    .and_then(|count| usize::try_from(count).ok())
                    .ok_or_else(|| malformed(&format!("needs {key} as a whole number")))
            };
            let work = WorkAtRisk {
                uncommitted: count("uncommitted")?,
                unpushed: count("unpushed")?,
            };
            if entries.insert(id.to_owned(), work).is_some() {
                return Err(malformed("names a repository twice"));
            }
        }
        Ok(Self(entries))
    }

    /// Whether the request says what was confirmed, even if that is nothing.
    pub(super) fn is_stated(request: &Value) -> bool {
        request.get(FIELD).is_some()
    }

    /// Adds the confirmation to a request that [`Self::read`] will read.
    pub(crate) fn add_to(&self, request: &mut Value) {
        if !self.is_empty() {
            self.state_in(request);
        }
    }

    /// Like [`Self::add_to`], but also says so when nothing is confirmed.
    pub(crate) fn state_in(&self, request: &mut Value) {
        request[FIELD] = self
            .0
            .iter()
            .map(|(id, work)| {
                json!({ "repositoryId": id,
                    "uncommitted": work.uncommitted, "unpushed": work.unpushed })
            })
            .collect();
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether the user has seen at least this much work in the repository.
    pub(crate) fn covers(&self, repository_id: &str, work: WorkAtRisk) -> bool {
        let seen = self.0.get(repository_id).copied().unwrap_or_default();
        work.uncommitted <= seen.uncommitted && work.unpushed <= seen.unpushed
    }
}

fn malformed(problem: &str) -> CommandError {
    CommandError::new(400, "invalid_request", format!("{FIELD} {problem}."))
}
