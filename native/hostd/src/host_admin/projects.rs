//! Persisted project inventory and directory registration.

use super::*;

impl HostAdminService {
    pub(super) fn handle_projects_list(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let limit = command.get("limit").and_then(Value::as_u64).unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err("Project list limit must be between 1 and 100.".to_owned());
        }
        let cursor_payload = match command.get("cursor").and_then(Value::as_str) {
            Some(raw) => Some(decode_project_cursor(raw)?),
            None => None,
        };
        let phase1 = self
            .db
            .execute_op(
                "read_catalog_project_phase1",
                &json!({
                    "query": {
                        "mode": "inventory",
                        "limit": limit,
                        "cursor": cursor_payload,
                    }
                }),
            )
            .map_err(|err| err.message)?;

        let rows = phase1
            .get("rows")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let ids: Vec<String> = rows
            .iter()
            .filter_map(|row| row.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
            .collect();
        let summaries = if ids.is_empty() {
            Vec::new()
        } else {
            self.db
                .execute_op("read_catalog_project_summaries", &json!({ "ids": ids }))
                .map_err(|err| err.message)?
                .as_array()
                .cloned()
                .unwrap_or_default()
        };

        let mut projects = Vec::with_capacity(summaries.len());
        for summary in &summaries {
            projects.push(normalize_project_summary(summary)?);
        }
        let more_beyond = phase1
            .get("moreBeyondWindow")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let frontier = phase1
            .get("frontier")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let next_cursor = if more_beyond {
            projects
                .last()
                .and_then(|last| last.get("id").and_then(Value::as_str))
                .map(|last_id| encode_project_cursor(last_id, frontier.as_deref()))
        } else {
            None
        };
        Ok(json!({
            "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
            "scope": "persisted-profile",
            "projects": projects,
            "nextCursor": next_cursor,
        }))
    }

    pub(super) fn handle_projects_inspect(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let project_id = req_nonempty_str(command, "projectId", 512)?;
        let raw = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|err| err.message)?;
        if raw.is_null() {
            return Err(
                "Persisted project not found in this profile. Run projects list.".to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
            "scope": "persisted-profile",
            "project": normalize_project_summary(&raw)?,
        }))
    }

    pub(super) fn handle_projects_add(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let input_path = req_nonempty_str(command, "path", 32_768)?;
        if input_path.contains('\0') {
            return Err("Project path contains invalid NUL bytes.".to_owned());
        }
        let custom_name = command
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let mut location = derive_location_from_path(input_path);
        let loc_kind = location.get("kind").and_then(Value::as_str);
        if matches!(loc_kind, Some("posix" | "windows")) {
            let native_path = location
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or(input_path);
            if !Path::new(native_path).is_absolute() {
                return Err(
                    "Project paths must be absolute paths on this host. No project was registered."
                        .to_owned(),
                );
            }
            let canonical = fs::canonicalize(native_path)
                .ok()
                .filter(|path| path.is_dir())
                .ok_or_else(|| {
                    "Choose an existing directory on this host. No project was registered."
                        .to_owned()
                })?;
            let canonical = strip_windows_verbatim(&canonical);
            if let Some(obj) = location.as_object_mut() {
                obj.insert(
                    "path".to_owned(),
                    json!(canonical.to_string_lossy().into_owned()),
                );
            }
        }

        // Check existing registration by location first.
        let existing = self
            .db
            .execute_op("read_project_by_location", &json!({ "location": location }))
            .map_err(|err| err.message)?;
        if !existing.is_null() {
            return Ok(json!({
                "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
                "scope": "persisted-profile",
                "project": normalize_project_summary(&existing)?,
                "created": false,
            }));
        }

        let name = custom_name.unwrap_or_else(|| derive_project_name_from_location(&location));
        let now_iso = current_iso_timestamp();
        let new_id = Uuid::new_v4().to_string();
        let registered = self
            .db
            .execute_op(
                "register_project",
                &json!({
                    "project": {
                        "id": new_id,
                        "name": name,
                        "location": location,
                        "createdAt": now_iso,
                    },
                    "sortOrder": 0,
                }),
            )
            .map_err(|err| err.message)?;

        if registered.is_null() {
            let created_row = self
                .db
                .execute_op("read_project", &json!({ "id": new_id }))
                .map_err(|err| err.message)?;
            crate::project_commands::publish_projects_changed(&self.db, &self.events)?;
            return Ok(json!({
                "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
                "scope": "persisted-profile",
                "project": normalize_project_summary(&created_row)?,
                "created": true,
            }));
        }

        Ok(json!({
            "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
            "scope": "persisted-profile",
            "project": normalize_project_summary(&registered)?,
            "created": false,
        }))
    }
}

pub(super) fn encode_project_cursor(id: &str, frontier: Option<&str>) -> String {
    let payload = json!({
        "i": id,
        "f": frontier,
    });
    let raw = serde_json::to_string(&payload).unwrap_or_default();
    format!("pi1.{}", URL_SAFE_NO_PAD.encode(raw.as_bytes()))
}

pub(super) fn decode_project_cursor(cursor: &str) -> Result<Value, String> {
    let encoded = cursor
        .strip_prefix("pi1.")
        .ok_or_else(|| "Invalid project cursor format.".to_owned())?;
    let decoded = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| "Invalid base64 project cursor.".to_owned())?;
    let parsed: Value =
        serde_json::from_slice(&decoded).map_err(|_| "Invalid JSON project cursor.".to_owned())?;
    if !parsed.is_object() {
        return Err("Invalid project cursor payload.".to_owned());
    }
    Ok(parsed)
}

pub(super) fn normalize_project_summary(raw: &Value) -> Result<Value, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "Invalid persisted project record.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 512)?;
    let name = req_nonempty_str(obj, "name", 512)?;
    let location = obj
        .get("location")
        .cloned()
        .ok_or_else(|| "Persisted project missing location.".to_owned())?;
    let disabled = obj
        .get("disabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let created_at = obj
        .get("createdAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("1970-01-01T00:00:00.000Z");
    Ok(json!({
        "id": id,
        "name": name,
        "location": location,
        "disabled": disabled,
        "createdAt": created_at,
    }))
}

pub(super) fn derive_location_from_path(input: &str) -> Value {
    let normalized = input.replace('\\', "/");
    if let Some((prefix, rest)) = normalized
        .strip_prefix("//wsl.localhost/")
        .map(|r| ("\\\\wsl.localhost\\", r))
        .or_else(|| {
            normalized
                .strip_prefix("//wsl$/")
                .map(|r| ("\\\\wsl$\\", r))
        })
    {
        let mut parts = rest.splitn(2, '/');
        let distro = parts.next().unwrap_or("Ubuntu");
        let path_tail = parts.next().unwrap_or("");
        let linux_path = format!("/{path_tail}");
        let unc_path = if path_tail.is_empty() {
            format!("{prefix}{distro}")
        } else {
            format!("{prefix}{distro}\\{}", path_tail.replace('/', "\\"))
        };
        return json!({
            "kind": "wsl",
            "distro": distro,
            "linuxPath": linux_path,
            "uncPath": unc_path,
        });
    }
    let kind = if cfg!(target_os = "windows") {
        "windows"
    } else {
        "posix"
    };
    json!({
        "kind": kind,
        "path": input,
    })
}

pub(super) fn derive_project_name_from_location(location: &Value) -> String {
    let path_str = location
        .get("linuxPath")
        .or_else(|| location.get("path"))
        .and_then(Value::as_str)
        .unwrap_or("project");
    Path::new(path_str)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("project")
        .to_owned()
}
