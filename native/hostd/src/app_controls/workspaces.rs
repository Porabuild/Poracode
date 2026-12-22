//! Listing and editing workspaces, the sidebar groupings of projects.

use serde_json::{Value, json};

use super::host::{arg, object};
use super::*;
use crate::db::HOME_PROJECT_ID;

const ICONS: [&str; 12] = [
    "briefcase",
    "rocket",
    "palette",
    "code",
    "building",
    "graduation",
    "heart",
    "sprout",
    "globe",
    "lightbulb",
    "music",
    "gamepad",
];

impl AppControlsMcpServer {
    pub(super) fn workspace_tool(&self, name: &str, args: &Value) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value) -> Result<Value, String> = match name {
            "list_workspaces" => Self::list_workspaces,
            "create_workspace" => Self::create_workspace,
            "update_workspace" => Self::update_workspace,
            "remove_workspace" => Self::remove_workspace,
            _ => return None,
        };
        Some(self.check_args(name, args).and_then(|()| run(self, args)))
    }

    fn list_workspaces(&self, _: &Value) -> Result<Value, String> {
        let workspaces = self
            .workspaces()?
            .iter()
            .map(|workspace| self.workspace_view(workspace))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({ "count": workspaces.len(), "workspaces": workspaces }))
    }

    fn create_workspace(&self, args: &Value) -> Result<Value, String> {
        let name = workspace_name(args)?.ok_or("name is required.")?;
        let mut created = json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "name": name,
            "createdAt": super::now_iso_utc(),
        });
        self.edit_workspaces(|list| {
            let icon = args["icon"].as_str().unwrap_or_else(|| {
                ICONS
                    .into_iter()
                    .find(|icon| list.iter().all(|workspace| workspace["icon"] != *icon))
                    .unwrap_or(ICONS[0])
            });
            created["icon"] = json!(icon);
            list.push(created.clone());
            Ok(())
        })?;
        Ok(json!({ "created": true, "workspace": self.workspace_view(&created)? }))
    }

    fn update_workspace(&self, args: &Value) -> Result<Value, String> {
        let name = workspace_name(args)?;
        let icon = args["icon"].as_str();
        if name.is_none() && icon.is_none() {
            return Err("Provide at least one field to update (name or icon).".to_owned());
        }
        let id = self.require_workspace(arg(args, "workspaceId"))?;
        let mut updated = Value::Null;
        self.edit_workspaces(|list| {
            let workspace = list
                .iter_mut()
                .find(|workspace| workspace["id"] == id.as_str())
                .ok_or("Workspace was removed.")?;
            if let Some(name) = name {
                workspace["name"] = json!(name);
            }
            if let Some(icon) = icon {
                workspace["icon"] = json!(icon);
            }
            updated = workspace.clone();
            Ok(())
        })?;
        Ok(json!({ "updated": true, "workspace": self.workspace_view(&updated)? }))
    }

    fn remove_workspace(&self, args: &Value) -> Result<Value, String> {
        let id = arg(args, "workspaceId");
        self.edit_workspaces(|list| {
            if list.iter().all(|workspace| workspace["id"] != id) {
                return Err(
                    "Workspace not found. Pass the exact id from list_workspaces.".to_owned(),
                );
            }
            if list.len() <= 1 {
                return Err("Cannot remove the last workspace.".to_owned());
            }
            list.retain(|workspace| workspace["id"] != id);
            Ok(())
        })?;
        Ok(json!({ "removed": true, "workspaceId": id }))
    }

    /// Writes the edited list only if settings are unchanged since it was read,
    /// and applies the edit again when they were not.
    fn edit_workspaces(
        &self,
        mut edit: impl FnMut(&mut Vec<Value>) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut attempt = 0;
        loop {
            let version = self
                .settings
                .authority
                .read_full()
                .map_err(|error| error.to_string())?
                .sequence;
            let mut list = self.workspaces()?;
            edit(&mut list)?;
            let version = i64::try_from(version).map_err(|error| error.to_string())?;
            match self
                .settings
                .update_settings(&json!({ "workspaces": list }), Some(version))
            {
                Ok(_) => return Ok(()),
                Err(SettingsAuthorityError::Conflict { .. }) if attempt < 3 => attempt += 1,
                Err(error) => return Err(error.to_string()),
            }
        }
    }

    fn workspace_view(&self, workspace: &Value) -> Result<Value, String> {
        let count = |op: &str, home: bool| -> Result<usize, String> {
            let rows = self.read_op(op, json!({}))?;
            let key = if op == "read_projects" {
                "id"
            } else {
                "projectId"
            };
            Ok(rows
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| {
                    (row[key] == HOME_PROJECT_ID) == home && row["workspaceId"] == workspace["id"]
                })
                .count())
        };
        Ok(json!({
            "id": workspace["id"],
            "name": workspace["name"],
            "icon": workspace["icon"],
            "createdAt": workspace["createdAt"],
            "projectCount": count("read_projects", false)?,
            "homeThreadCount": count("read_threads", true)?,
        }))
    }
}

/// The trimmed `name` argument; blank is refused.
fn workspace_name(args: &Value) -> Result<Option<&str>, String> {
    match args["name"].as_str().map(str::trim) {
        Some("") => Err("name must not be blank.".to_owned()),
        name => Ok(name),
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let id = || json!({ "type": "string", "minLength": 1 });
    let name = || json!({ "type": "string", "minLength": 1, "maxLength": 120 });
    let icon = || json!({ "type": "string", "enum": ICONS });
    let spec = |tool_name, description, read_only, input| {
        tool(
            tool_name,
            "workspaces",
            description,
            read_only,
            false,
            input,
        )
    };
    let empty = object(&[], json!({}));
    vec![
        spec(
            "list_workspaces",
            "List the user's workspaces (sidebar groupings of projects and Home threads) with id, name, icon, and counts. Projects and Home threads with no workspaceId, or one that no longer exists, stay visible in every workspace. Distinct from git worktrees.",
            true,
            empty,
        ),
        spec(
            "create_workspace",
            "Create a workspace the user can file projects and Home threads into. Returns the new workspace's id. Explain this to the user before creating it.",
            false,
            object(&["name"], json!({ "name": name(), "icon": icon() })),
        ),
        spec(
            "update_workspace",
            "Rename a workspace or change its icon. workspaceId accepts an id or a unique workspace name from list_workspaces.",
            false,
            object(
                &["workspaceId"],
                json!({ "workspaceId": id(), "name": name(), "icon": icon() }),
            ),
        ),
        spec(
            "remove_workspace",
            "Remove a workspace grouping by exact id from list_workspaces. Its projects and Home threads remain available as unfiled items. The last workspace cannot be removed. Requires explicit user authorization.",
            false,
            object(&["workspaceId"], json!({ "workspaceId": id() })),
        ),
    ]
}
