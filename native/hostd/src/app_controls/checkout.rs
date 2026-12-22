//! Which project checkout a Git or file tool acts on.

use serde_json::{Value, json};

use super::*;

/// A project checkout a tool acts on: the main one, or a registered worktree.
pub(super) struct Checkout {
    pub(super) project_id: String,
    pub(super) worktree_path: Option<String>,
    pub(super) location: Value,
}

impl Checkout {
    /// `{projectLocation}` plus `extra`, the shape of most supervisor requests.
    pub(super) fn request(&self, extra: Value) -> Value {
        let mut payload = json!({ "projectLocation": self.location });
        if let (Some(payload), Value::Object(extra)) = (payload.as_object_mut(), extra) {
            payload.extend(extra);
        }
        payload
    }

    /// `result` with the ids naming this checkout in front of it.
    pub(super) fn answer(&self, result: Value) -> Value {
        let mut answer = json!({ "projectId": self.project_id });
        if let Some(path) = &self.worktree_path {
            answer["worktreePath"] = json!(path);
        }
        if let (Some(answer), Value::Object(result)) = (answer.as_object_mut(), result) {
            answer.extend(result);
        }
        answer
    }
}

impl AppControlsMcpServer {
    /// Without `projectId` a checkout tool targets the calling thread's checkout.
    pub(super) fn checkout(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Checkout, String> {
        let requested_path = args["worktreePath"].as_str().map(str::to_owned);
        if let Some(project_id) = args["projectId"].as_str() {
            return self.checkout_at(project_id, requested_path);
        }
        let Some(thread) = self.caller_thread(identity)? else {
            return Err("Supply projectId when calling outside a Poracode thread.".to_owned());
        };
        let project_id = thread["projectId"].as_str().unwrap_or_default();
        let path = requested_path.or_else(|| {
            thread["worktreePath"]
                .as_str()
                .filter(|path| !path.is_empty())
                .map(str::to_owned)
        });
        self.checkout_at(project_id, path)
    }

    /// A requested worktree must be one Git has registered for the project.
    pub(super) fn checkout_at(
        &self,
        project_id: &str,
        worktree_path: Option<String>,
    ) -> Result<Checkout, String> {
        let project = self.require_project(project_id)?;
        let mut location = project["location"].clone();
        if let Some(path) = &worktree_path {
            let worktree = self.registered_worktree(&location, path)?;
            if worktree["isMain"] != true {
                location = crate::worktree_location::thread_location(
                    &location,
                    &json!({ "worktreePath": path }),
                );
            }
        }
        Ok(Checkout {
            project_id: project_id.to_owned(),
            worktree_path,
            location,
        })
    }
}
