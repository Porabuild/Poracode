//! Tools for installed skills and the skill marketplaces, through the same
//! supervisor commands as Settings.

#[cfg(test)]
mod tests;

use std::fs;
use std::io::Read;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::arg_values::{choice, only, opt_bool, opt_choice, opt_int, opt_str};
use super::plugins::merged_overrides;
use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, req_str, tool};
use crate::db::HOME_PROJECT_ID;

const MAX_READ_SKILL_BYTES: u64 = 1024 * 1024;
const MARKETPLACES: [&str; 2] = ["skills-sh", "skills-directory"];
const SORTS: [&str; 4] = ["rank", "stars", "recent", "votes"];
const SCOPES: [&str; 2] = ["global", "project"];
const AVAILABILITY: [&str; 2] = ["shared", "poracode"];
const MODES: [&str; 2] = ["copy", "link"];
const DEFAULT_LIMIT: u64 = 40;
const MAX_LIMIT: u64 = 100;

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let flag = json!({ "type": "boolean" });
    let choices = |values: &[&str]| json!({ "type": "string", "enum": values });
    let object = |required: &[&str], properties: Value| {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let spec = |name, description, read_only, schema| {
        tool(name, "skills", description, read_only, false, schema)
    };
    vec![
        spec(
            "list_skills",
            "List installed agent skills. Pass query to filter by name, provider, or description; pass projectId to also include that project's project-scoped skills. Read-only.",
            true,
            object(&[], json!({ "projectId": text, "query": text })),
        ),
        spec(
            "read_skill",
            "Read the SKILL.md content of one enabled, valid skill by id from list_skills. Pass projectId for project-scoped skills. Read-only.",
            true,
            object(&["skillId"], json!({ "skillId": text, "projectId": text })),
        ),
        spec(
            "set_skill_enabled",
            "Enable or disable one skill by its absolutePath (from list_skills). Pass projectId when the skill is project-scoped so it is toggled in that project's scope.",
            false,
            object(
                &["absolutePath", "enabled"],
                json!({ "absolutePath": text, "enabled": flag, "projectId": text }),
            ),
        ),
        spec(
            "list_skill_marketplace",
            "Browse or search a skills marketplace (skills-sh or skills-directory). Use its returned marketplace and skill id with install_marketplace_skill.",
            true,
            object(
                &["marketplace"],
                json!({
                    "marketplace": choices(&MARKETPLACES),
                    "query": { "type": "string", "maxLength": 200 },
                    "sort": { "type": "string", "enum": SORTS, "default": "rank" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "default": DEFAULT_LIMIT },
                }),
            ),
        ),
        spec(
            "install_marketplace_skill",
            "Install a skill from list_skill_marketplace into the chosen global or project scope. Project scope needs projectId. For a WSL global destination, supply a projectId from that distro. Requires user authorization, including authorization to replace an existing skill if replace is true.",
            false,
            object(
                &["marketplace", "marketplaceSkillId", "destinationScope"],
                json!({
                    "marketplace": choices(&MARKETPLACES),
                    "marketplaceSkillId": text,
                    "destinationScope": choices(&SCOPES),
                    "availability": choices(&AVAILABILITY),
                    "replace": flag,
                    "projectId": text,
                }),
            ),
        ),
        spec(
            "import_skill",
            "Copy or link an external skill into Poracode. Use the source skill folder path as sourcePath. Pass sourceProjectId for a project or WSL source and projectId for a project destination or WSL global destination. Requires user authorization, including authorization to replace an existing skill if replace is true.",
            false,
            object(
                &["sourcePath", "destinationScope", "mode"],
                json!({
                    "sourcePath": text,
                    "destinationScope": choices(&SCOPES),
                    "availability": choices(&AVAILABILITY),
                    "mode": choices(&MODES),
                    "replace": flag,
                    "projectId": text,
                    "sourceProjectId": text,
                }),
            ),
        ),
        spec(
            "remove_skill",
            "Permanently remove a mutable skill by its exact id from list_skills. Pass the same projectId used to list it. Requires explicit user authorization. Use set_skill_enabled to disable a skill without removing its files.",
            false,
            object(&["skillId"], json!({ "skillId": text, "projectId": text })),
        ),
    ]
}

/// The folder of a listed skill holds its SKILL.md; never buffer an oversized one.
fn read_skill_file(folder: &str, id: &str) -> Result<String, String> {
    let file = fs::File::open(Path::new(folder).join("SKILL.md"))
        .map_err(|error| format!("Cannot read skill {id}: {error}"))?;
    let mut content = Vec::new();
    file.take(MAX_READ_SKILL_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(|error| format!("Cannot read skill {id}: {error}"))?;
    if content.len() as u64 > MAX_READ_SKILL_BYTES {
        return Err(format!(
            "Skill is too large to read through app controls: {id}"
        ));
    }
    Ok(String::from_utf8_lossy(&content).into_owned())
}

fn skill_view(skill: &Value) -> Value {
    let mut view = Map::new();
    for key in [
        "id",
        "name",
        "description",
        "scope",
        "enabled",
        "valid",
        "origin",
        "mutable",
        "linked",
        "importState",
        "absolutePath",
    ] {
        if let Some(value) = skill.get(key) {
            view.insert(key.to_owned(), value.clone());
        }
    }
    view.insert("provider".to_owned(), skill["providerLabel"].clone());
    Value::Object(view)
}

fn skill_matches(skill: &Value, query: &str) -> bool {
    ["name", "provider", "description"]
        .iter()
        .filter_map(|key| skill[*key].as_str())
        .any(|value| value.to_lowercase().contains(query))
}

impl AppControlsMcpServer {
    /// `None` when the operation is not a skill tool.
    pub(super) fn skill_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "list_skills" => self.list_skills(args, identity),
            "read_skill" => self.read_skill(args, identity),
            "set_skill_enabled" => self.set_skill_enabled(args),
            "list_skill_marketplace" => self.list_skill_marketplace(args),
            "install_marketplace_skill" => self.install_marketplace_skill(args),
            "import_skill" => self.import_skill(args),
            "remove_skill" => self.remove_skill(args),
            _ => return None,
        })
    }

    /// Where a project's skills live; empty without a project.
    fn skill_location(&self, project_id: Option<&str>) -> Result<Map<String, Value>, String> {
        let mut scope = Map::new();
        if let Some(id) = project_id {
            let location = self.require_project(id)?["location"].take();
            if location["kind"] == "wsl" {
                scope.insert("wslDistro".to_owned(), location["distro"].clone());
            }
            scope.insert("projectLocation".to_owned(), location);
        }
        Ok(scope)
    }

    /// As `skill_location`, for changes: the Home project owns no skills.
    fn writable_skill_location(
        &self,
        project_id: Option<&str>,
    ) -> Result<Map<String, Value>, String> {
        if project_id == Some(HOME_PROJECT_ID) {
            return Err("The Home project has no project skills.".to_owned());
        }
        self.skill_location(project_id)
    }

    fn skill_destination(&self, args: &Value) -> Result<Map<String, Value>, String> {
        let scope = choice(args, "destinationScope", &SCOPES)?;
        let project_id = opt_str(args, "projectId")?;
        if scope == "project" && project_id.is_none() {
            return Err(
                "A project skill destination requires projectId from list_projects.".to_owned(),
            );
        }
        let mut payload = self.writable_skill_location(project_id)?;
        payload.insert("destinationScope".to_owned(), json!(scope));
        if let Some(availability) = opt_choice(args, "availability", &AVAILABILITY)? {
            payload.insert("availability".to_owned(), json!(availability));
        }
        payload.insert(
            "replace".to_owned(),
            json!(opt_bool(args, "replace")?.unwrap_or(false)),
        );
        Ok(payload)
    }

    /// The skills the next launch of the calling thread would see.
    fn scanned_skills(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let project_id = opt_str(args, "projectId")?;
        let mut payload = self.skill_location(project_id)?;
        let thread = self.caller_thread(identity)?;
        let target = project_id.or_else(|| thread.as_ref()?["projectId"].as_str());
        let project = target.and_then(|id| self.require_project(id).ok());
        let overrides = merged_overrides(project.as_ref(), thread.as_ref());
        if !overrides.is_empty() {
            payload.insert("pluginOverrides".to_owned(), Value::Object(overrides));
        }
        self.call_supervisor("scanSkills", Value::Object(payload))
    }

    fn list_skills(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let query = opt_str(args, "query")?.map(str::trim);
        let project_id = opt_str(args, "projectId")?;
        let result = self.scanned_skills(args, identity)?;
        let lowered = query.map(str::to_lowercase);
        let skills: Vec<Value> = result["skills"]
            .as_array()
            .into_iter()
            .flatten()
            .map(skill_view)
            .filter(|skill| {
                lowered
                    .as_ref()
                    .is_none_or(|query| skill_matches(skill, query))
            })
            .collect();
        let effective: Vec<&Value> = result["effectiveSkillIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|id| skills.iter().any(|skill| skill["id"] == **id))
            .collect();
        let scoped = |scope: &str| {
            skills
                .iter()
                .filter(|skill| skill["scope"] == scope)
                .collect::<Vec<_>>()
        };
        let mut view = json!({
            "count": skills.len(),
            "global": scoped("global"),
            "project": scoped("project"),
            "effectiveSkillIds": effective,
        });
        if let Some(id) = project_id {
            view["projectId"] = json!(id);
        }
        if let Some(query) = query {
            view["query"] = json!(query);
        }
        Ok(view)
    }

    fn listed_skill(scanned: &Value, id: &str) -> Option<Value> {
        scanned["skills"]
            .as_array()?
            .iter()
            .find(|skill| skill["id"] == id)
            .cloned()
    }

    fn read_skill(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = req_str(args, "skillId")?;
        let skill = Self::listed_skill(&self.scanned_skills(args, identity)?, id)
            .ok_or_else(|| format!("Unknown skill id: {id}"))?;
        if skill["enabled"] != true {
            return Err(format!("Skill is disabled: {id}"));
        }
        if skill["valid"] != true {
            return Err(format!("Skill is invalid: {id}"));
        }
        let content = read_skill_file(skill["absolutePath"].as_str().unwrap_or(""), id)?;
        Ok(json!({
            "id": skill["id"],
            "name": skill["name"],
            "description": skill["description"],
            "content": content,
        }))
    }

    fn set_skill_enabled(&self, args: &Value) -> Result<Value, String> {
        let path = req_str(args, "absolutePath")?;
        let enabled = opt_bool(args, "enabled")?.ok_or_else(|| "enabled is required".to_owned())?;
        let mut payload = self.skill_location(opt_str(args, "projectId")?)?;
        payload.insert("absolutePath".to_owned(), json!(path));
        payload.insert("enabled".to_owned(), json!(enabled));
        self.call_supervisor("setSkillEnabled", Value::Object(payload))?;
        Ok(json!({ "absolutePath": path, "enabled": enabled }))
    }

    fn list_skill_marketplace(&self, args: &Value) -> Result<Value, String> {
        only(args, &["marketplace", "query", "sort", "limit"])?;
        let mut payload = json!({
            "marketplace": choice(args, "marketplace", &MARKETPLACES)?,
            "sort": opt_choice(args, "sort", &SORTS)?.unwrap_or("rank"),
        });
        match &args["query"] {
            Value::Null => {}
            Value::String(query) if query.trim().chars().count() <= 200 => {
                payload["query"] = json!(query.trim());
            }
            _ => return Err("query must be a string of at most 200 characters.".to_owned()),
        }
        let limit = opt_int(args, "limit", 1, MAX_LIMIT)?.unwrap_or(DEFAULT_LIMIT);
        let mut result = self.call_supervisor("listSkillMarketplace", payload)?;
        if let Some(skills) = result["skills"].as_array_mut() {
            skills.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        }
        Ok(result)
    }

    fn install_marketplace_skill(&self, args: &Value) -> Result<Value, String> {
        only(
            args,
            &[
                "marketplace",
                "marketplaceSkillId",
                "destinationScope",
                "availability",
                "replace",
                "projectId",
            ],
        )?;
        let marketplace = choice(args, "marketplace", &MARKETPLACES)?;
        let skill_id = req_str(args, "marketplaceSkillId")?;
        let mut payload = self.skill_destination(args)?;
        payload.insert("marketplace".to_owned(), json!(marketplace));
        payload.insert("marketplaceSkillId".to_owned(), json!(skill_id));
        self.call_supervisor("installMarketplaceSkill", Value::Object(payload))
    }

    fn import_skill(&self, args: &Value) -> Result<Value, String> {
        only(
            args,
            &[
                "sourcePath",
                "destinationScope",
                "availability",
                "mode",
                "replace",
                "projectId",
                "sourceProjectId",
            ],
        )?;
        let source_path = req_str(args, "sourcePath")?;
        let mode = choice(args, "mode", &MODES)?;
        let source = self.writable_skill_location(opt_str(args, "sourceProjectId")?)?;
        let mut item = self.skill_destination(args)?;
        item.insert("sourcePath".to_owned(), json!(source_path));
        item.insert("mode".to_owned(), json!(mode));
        for (from, to) in [
            ("projectLocation", "sourceProjectLocation"),
            ("wslDistro", "sourceWslDistro"),
        ] {
            if let Some(value) = source.get(from) {
                item.insert(to.to_owned(), value.clone());
            }
        }
        self.call_supervisor("importSkills", json!({ "skills": [item] }))
    }

    fn remove_skill(&self, args: &Value) -> Result<Value, String> {
        only(args, &["skillId", "projectId"])?;
        let id = req_str(args, "skillId")?;
        let scope = self.writable_skill_location(opt_str(args, "projectId")?)?;
        let scanned = self.call_supervisor("scanSkills", Value::Object(scope.clone()))?;
        let skill = Self::listed_skill(&scanned, id)
            .filter(|skill| skill["mutable"] == true)
            .ok_or_else(|| "No mutable skill has this id in the selected scope.".to_owned())?;
        let mut payload = scope;
        payload.insert("absolutePath".to_owned(), skill["absolutePath"].clone());
        self.call_supervisor("deleteSkill", Value::Object(payload))?;
        Ok(json!({ "removed": true, "skillId": id }))
    }
}
