//! Project Notes tools. A save carries the full replacement and the revision
//! it was made against, so a partial or stale call cannot erase saved notes.

use serde_json::{Value, json};

use super::{AppControlsMcpServer, ToolSpec, now_iso_utc, req_str, tool};
use crate::db::ProjectNotesSave;

impl AppControlsMcpServer {
    /// `None` when the operation is not a notes tool.
    pub(super) fn notes_tool(&self, name: &str, args: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "get_project_notes" => self.get_project_notes(args),
            "update_project_notes" => self.update_project_notes(args),
            _ => return None,
        })
    }

    fn get_project_notes(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "projectId")?;
        let notes = self
            .db
            .project_notes(id)?
            .ok_or_else(|| "Project not found.".to_owned())?;
        Ok(json!({ "projectId": id, "notes": notes }))
    }

    fn update_project_notes(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "projectId")?;
        let saved = self.db.compare_and_set_project_notes(
            id,
            Some(args["baseRevision"].clone()),
            &args["replacement"],
            &now_iso_utc(),
            &self.events,
        )?;
        match saved {
            ProjectNotesSave::Saved(notes) => Ok(json!({ "status": "saved", "notes": notes })),
            ProjectNotesSave::ProjectMissing => Err("Project not found.".to_owned()),
            ProjectNotesSave::Conflict => {
                let notes = self.db.stored_project_notes(id)?;
                Ok(json!({ "status": "conflict", "notes": notes }))
            }
        }
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let project_id = json!({ "type": "string", "minLength": 1 });
    let todo = json!({
        "type": "object",
        "required": ["id", "text", "done", "createdAt"],
        "properties": {
            "id": { "type": "string", "minLength": 1 },
            "text": { "type": "string" },
            "done": { "type": "boolean" },
            "createdAt": { "type": "string", "minLength": 1 },
        },
    });
    vec![
        tool(
            "get_project_notes",
            "projects",
            "Read the owning project's Notes document and to-do list. Keep its revision for update_project_notes.",
            true,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["projectId"],
                "properties": { "projectId": project_id },
            }),
        ),
        tool(
            "update_project_notes",
            "projects",
            "Save the project's Notes document and ordered to-do list using the revision from get_project_notes. Pass baseRevision:null only when the project had no notes. Replacement contains the full TipTap document, or null for an empty document, and the full to-do list. Preserve unrelated notes and to-dos. A conflict returns the latest notes without applying the edit. Reconcile the user's changes before submitting again.",
            false,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["projectId", "baseRevision", "replacement"],
                "properties": {
                    "projectId": project_id,
                    "baseRevision": { "type": ["string", "null"], "minLength": 1, "maxLength": 128 },
                    "replacement": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["doc", "todos"],
                        "properties": {
                            "doc": {},
                            "todos": { "type": "array", "items": todo },
                        },
                    },
                },
            }),
        ),
    ]
}

#[cfg(test)]
mod tests;
