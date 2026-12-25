//! The calling agent's own request for one more repository.

use serde_json::{Value, json};

use super::host::{object, text};
use super::*;

#[cfg(test)]
#[path = "repositories/tests.rs"]
mod tests;

const MAX_REASON: usize = 300;

impl AppControlsMcpServer {
    pub(super) fn repository_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "add_repository").then(|| self.add_repository(args, identity))
    }

    fn add_repository(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        // The thread decides whether the user is asked, so a caller that only
        // claims to be one gets nothing.
        let thread = match identity.thread_id.as_deref() {
            Some(id) if identity.verified => self.require_thread(id)?,
            _ => return Err("Only the agent of a Poracode thread can use this tool.".to_owned()),
        };
        let repository = args["repositoryId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("repositoryId is required. Call list_repositories for the ids.")?;
        let words: Vec<&str> = args["reason"]
            .as_str()
            .unwrap_or_default()
            .split_whitespace()
            .collect();
        let reason = words.join(" ");
        if reason.is_empty() {
            return Err("reason is required. The user reads it before deciding.".to_owned());
        }
        if reason.chars().count() > MAX_REASON {
            return Err(format!("Keep reason under {MAX_REASON} characters."));
        }
        let native = self
            .native_supervisor
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or("Supervisor is not available.")?;
        native.add_repository_for_agent(&thread, repository, args["baseBranch"].as_str(), &reason)
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![tool(
        "add_repository",
        "git",
        "Add one more repository of this project to your own thread's folder, on the thread's branch. The user is asked first unless the thread has full access; wait for the answer. Only repositories the project already has can be added: a project's repositories are listed by list_repositories with the project's main checkout, and the launch instructions name those not in the thread. Returns the new folder. Never work in a repository's main checkout instead.",
        false,
        false,
        object(
            &["repositoryId", "reason"],
            json!({
                "repositoryId": text(),
                "reason": { "type": "string", "minLength": 1, "maxLength": MAX_REASON, "description": "Why the task needs it, in one sentence for the user." },
                "baseBranch": { "type": "string", "minLength": 1, "description": "Branch to start from. Defaults to the repository's saved base branch." },
            }),
        ),
    )]
}
