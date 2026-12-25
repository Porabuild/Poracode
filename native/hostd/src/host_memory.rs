//! Memory behaviour shared by the desktop RPC, the remote catalog and the
//! agent tools. Rows are read and written by the database writer.

mod model_choice;
pub(crate) use model_choice::{Attempt, MemoryRole, ModelChoice};

use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::db::{EmbeddedDb, HOME_PROJECT_ID};
use crate::native_supervisor::git_workspace::memory_repo_key;
use crate::native_supervisor::skills_plugins::{is_valid_skill_name, user_home};

/// The `memory` shared settings with the defaults of `memorySettingsSchema`.
pub(crate) struct MemorySettings {
    pub enabled: bool,
    pub learning: bool,
    pub sync_enabled: bool,
    pub capture_timing: String,
    pub capture_custom_minutes: u64,
    pub dream_cadence: String,
    pub suggest_skills: bool,
    pub skill_threshold: u64,
    pub archive_unused_days: i64,
    pub session_token_budget: u64,
    pub suppress_native: bool,
    pub spool_on_delete: bool,
}

impl MemorySettings {
    pub(crate) fn from_shared(settings: &Value) -> Self {
        let memory = &settings["memory"];
        let flag = |key: &str, default: bool| memory[key].as_bool().unwrap_or(default);
        Self {
            enabled: flag("enabled", false),
            learning: flag("learning", true),
            sync_enabled: flag("syncEnabled", true),
            capture_timing: memory["captureTiming"]
                .as_str()
                .filter(|value| matches!(*value, "settle-90s" | "custom" | "lifecycle"))
                .unwrap_or("settle-2m")
                .to_owned(),
            capture_custom_minutes: memory["captureCustomMinutes"]
                .as_u64()
                .filter(|value| (1..=240).contains(value))
                .unwrap_or(10),
            dream_cadence: memory["dreamCadence"]
                .as_str()
                .filter(|value| matches!(*value, "3d" | "weekly" | "manual"))
                .unwrap_or("daily")
                .to_owned(),
            suggest_skills: flag("suggestSkills", true),
            skill_threshold: memory["skillThreshold"]
                .as_u64()
                .filter(|value| (2..=20).contains(value))
                .unwrap_or(3),
            archive_unused_days: memory["archiveUnusedDays"]
                .as_i64()
                .filter(|value| (0..=3650).contains(value))
                .unwrap_or(60),
            session_token_budget: memory["sessionTokenBudget"]
                .as_u64()
                .filter(|value| (200..=8000).contains(value))
                .unwrap_or(2000),
            suppress_native: flag("suppressNative", false),
            spool_on_delete: memory["deletePolicy"].as_str().unwrap_or("spool") == "spool",
        }
    }

    /// How long a chat stays idle before it is read. `None` waits until the
    /// chat is done or archived.
    pub(crate) fn settle_ms(&self) -> Option<u64> {
        match self.capture_timing.as_str() {
            "lifecycle" => None,
            "settle-90s" => Some(90_000),
            "custom" => Some(self.capture_custom_minutes * 60_000),
            _ => Some(120_000),
        }
    }

    /// The least time between scheduled Dreams. `None` is manual only.
    pub(crate) fn dream_interval_ms(&self) -> Option<u64> {
        const DAY_MS: u64 = 24 * 60 * 60 * 1_000;
        match self.dream_cadence.as_str() {
            "manual" => None,
            "3d" => Some(3 * DAY_MS),
            "weekly" => Some(7 * DAY_MS),
            _ => Some(DAY_MS),
        }
    }
}

fn op(db: &EmbeddedDb, name: &str, params: &Value) -> Result<Value, String> {
    db.execute_op(name, params).map_err(|error| error.message)
}

/// The stored counts for `request`, with the settings every client reads
/// beside them.
pub(crate) fn status(
    db: &EmbeddedDb,
    settings: &MemorySettings,
    request: &Value,
) -> Result<Value, String> {
    let mut status = op(db, "read_memory_status", request)?;
    status["enabled"] = json!(settings.enabled);
    status["learning"] = json!(settings.learning);
    status["syncEnabled"] = json!(settings.sync_enabled);
    status["captureTiming"] = json!(settings.capture_timing);
    Ok(status)
}

/// Make `dir` read as a clone of `github.com/acme/app`.
#[cfg(test)]
#[allow(clippy::expect_used)]
pub(crate) fn bind_test_repository(dir: &Path) {
    let git = dir.join(".git");
    for folder in ["objects", "refs"] {
        std::fs::create_dir_all(git.join(folder)).expect("git folder");
    }
    std::fs::write(git.join("HEAD"), "ref: refs/heads/main\n").expect("head");
    let config = "[core]\n\trepositoryformatversion = 0\n\
                  [remote \"origin\"]\n\turl = https://github.com/acme/app.git\n";
    std::fs::write(git.join("config"), config).expect("config");
}

/// The repository binding of a project's notes. Home has none.
pub(crate) fn repo_key(db: &EmbeddedDb, project_id: &str) -> Result<Option<String>, String> {
    if project_id == HOME_PROJECT_ID {
        return Ok(None);
    }
    let project = op(db, "read_project", &json!({ "id": project_id }))?;
    Ok(memory_repo_key(&project["location"]))
}

/// A catalog read or write of a project also covers its repository's notes. The
/// host names the repository, whatever the request says.
pub(crate) fn repo_key_of(db: &EmbeddedDb, request: &Value) -> Option<String> {
    request["projectId"]
        .as_str()
        .and_then(|id| repo_key(db, id).ok().flatten())
}

pub(crate) fn project_repo_keys(db: &EmbeddedDb) -> Result<Map<String, Value>, String> {
    let projects = db.projects()?;
    Ok(projects
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|project| {
            let id = project["id"].as_str().filter(|id| *id != HOME_PROJECT_ID)?;
            Some((id.to_owned(), json!(memory_repo_key(&project["location"])?)))
        })
        .collect())
}

/// Rule-based consolidation of the pending notes.
pub(crate) fn dream(db: &EmbeddedDb, settings: &MemorySettings) -> Result<Value, String> {
    let review = json!({ "consolidated": [], "retireIds": [], "reviewedCandidateIds": [] });
    consolidate(db, settings, &review)
}

/// Consolidate with what the Dream model made of the notes. A `revision` in the
/// review refuses the run when the notes changed while the model was working.
pub(crate) fn consolidate(
    db: &EmbeddedDb,
    settings: &MemorySettings,
    review: &Value,
) -> Result<Value, String> {
    let mut input = json!({
        "runId": uuid::Uuid::new_v4().to_string(),
        "now": poracode_hostdb_writer::writer::now_iso(),
        "suggestSkills": settings.suggest_skills,
        "skillThreshold": settings.skill_threshold,
        "archiveUnusedDays": settings.archive_unused_days,
    });
    if review.get("projectRepoKeys").is_none() {
        input["projectRepoKeys"] = Value::Object(project_repo_keys(db)?);
    }
    if let (Value::Object(input), Some(review)) = (&mut input, review.as_object()) {
        input.extend(review.clone());
    }
    op(db, "consolidate_memory", &input)
}

/// Approve or dismiss a pending skill suggestion. Approval writes `SKILL.md`
/// and dismissal keeps the row, so the same skill is not proposed again.
pub(crate) fn decide_suggestion(
    db: &EmbeddedDb,
    data_root: &Path,
    command: &Value,
) -> Result<Value, String> {
    let id = command["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("id is required")?;
    let approve = match command["decision"].as_str() {
        Some("approve") => true,
        Some("dismiss") => false,
        _ => return Err("decision must be approve or dismiss".to_owned()),
    };
    let found = op(db, "read_memory_suggestions", &json!({ "id": id }))?;
    let Some(mut suggestion) = found.get(0).and_then(Value::as_object).cloned() else {
        return Ok(json!({ "ok": false }));
    };
    suggestion.insert(
        "updatedAt".to_owned(),
        json!(poracode_hostdb_writer::writer::now_iso()),
    );
    if !approve {
        suggestion.insert("status".to_owned(), json!("dismissed"));
        op(
            db,
            "upsert_memory_suggestion",
            &json!({ "suggestion": suggestion }),
        )?;
        return Ok(json!({ "ok": true }));
    }
    for key in ["name", "description", "body", "scope", "availability"] {
        if let Some(value) = command[key].as_str() {
            suggestion.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(project) = command.get("projectId") {
        suggestion.insert("projectId".to_owned(), project.clone());
    }
    suggestion.insert("status".to_owned(), json!("approved"));
    let path = write_skill_file(db, data_root, &suggestion)?;
    op(
        db,
        "upsert_memory_suggestion",
        &json!({ "suggestion": suggestion }),
    )?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

fn write_skill_file(
    db: &EmbeddedDb,
    data_root: &Path,
    suggestion: &Map<String, Value>,
) -> Result<PathBuf, String> {
    let text = |key: &str| suggestion.get(key).and_then(Value::as_str).unwrap_or("");
    let name = text("name");
    if !is_valid_skill_name(name) {
        return Err("Skill name must use lowercase letters, numbers, and hyphens.".to_owned());
    }
    let shared = match text("availability") {
        "shared" => true,
        "poracode" => false,
        _ => return Err("Invalid skill availability.".to_owned()),
    };
    let folder = if shared { ".agents" } else { ".poracode" };
    let skills = match text("scope") {
        "global" if shared => user_home(data_root).join(folder).join("skills"),
        // The data root is where installed Poracode skills are discovered.
        "global" => data_root.join("skills"),
        "project" => {
            let id = text("projectId");
            if id.is_empty() || id == HOME_PROJECT_ID {
                return Err("Pick a project for a project skill.".to_owned());
            }
            let project = op(db, "read_project", &json!({ "id": id }))?;
            let location = &project["location"];
            let key = if location["kind"] == "wsl" {
                "uncPath"
            } else {
                "path"
            };
            let base = location[key].as_str().ok_or("Project not found.")?;
            Path::new(base).join(folder).join("skills")
        }
        _ => return Err("Invalid skill scope.".to_owned()),
    };
    let root = skills.join(name);
    std::fs::create_dir_all(&root)
        .map_err(|error| format!("Could not create the skill folder: {error}"))?;
    let file = root.join("SKILL.md");
    let mut body = align_frontmatter(text("body"), name);
    if !body.ends_with('\n') {
        body.push('\n');
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
        .and_then(|mut handle| handle.write_all(body.as_bytes()))
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::AlreadyExists => {
                "A skill with this name already exists.".to_owned()
            }
            _ => format!("Could not write the skill: {error}"),
        })?;
    Ok(file)
}

/// Make the frontmatter `name` match the folder the skill is written to.
fn align_frontmatter(body: &str, name: &str) -> String {
    let Some((open, rest)) = ["---\r\n", "---\n"]
        .iter()
        .find_map(|open| body.strip_prefix(open).map(|rest| (*open, rest)))
    else {
        return body.to_owned();
    };
    let Some(end) = rest.find("\n---") else {
        return body.to_owned();
    };
    let (matter, tail) = rest.split_at(end);
    let line = format!("name: {name}");
    let mut replaced = false;
    let mut lines: Vec<&str> = matter
        .split('\n')
        .map(|current| {
            if !replaced && current.starts_with("name:") {
                replaced = true;
                line.as_str()
            } else {
                current
            }
        })
        .collect();
    if !replaced {
        lines.insert(0, &line);
    }
    format!("{open}{}{tail}", lines.join("\n"))
}
