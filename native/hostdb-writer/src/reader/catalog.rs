//! Exact wire accounting for the catalog projections. All sizes, cursors and
//! hashes refer to the same committed database snapshot as the metadata pass.
use super::{
    CATALOG_SHELL_TIMESTAMP_PLACEHOLDER, CatalogCaps, CatalogRowMeta, catalog_body_fits,
    catalog_row_lower_proves_oversized, json_string, sha1_base64url,
};
use serde_json::{Map, Value, json};

pub(super) fn cursor_error(resource: &str) -> Value {
    json!({"$poracodeReadFailure":{"kind":"catalog-cursor","resource":resource,
        "message":"Catalog cursor is malformed or does not match the requested mode."}})
}

pub(super) fn bound_error(
    resource: &str,
    rows: &[CatalogRowMeta],
    caps: &CatalogCaps,
) -> Option<Value> {
    let row = rows
        .first()
        .filter(|row| catalog_row_lower_proves_oversized(row, caps))?;
    Some(super::refusal::too_large(
        resource,
        &row.id,
        caps,
        (row.bound_wire_bytes, row.bound_wire_bytes.saturating_mul(2)),
        Some((row.lower_bound_wire_bytes, row.lower_bound_decode_bytes)),
    ))
}

fn largest_fitting(n: usize, mut fits: impl FnMut(usize) -> bool) -> usize {
    let (mut low, mut high) = (0, n);
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if fits(mid) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    low
}

fn truncate_threads(page: &mut Map<String, Value>, count: usize) {
    let Some(Value::Array(rows)) = page.get_mut("threads") else {
        return;
    };
    rows.truncate(count);
    let ids: std::collections::HashSet<_> = rows
        .iter()
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    for key in ["runtimeSummariesByThread", "gitSummariesByThread"] {
        if let Some(Value::Object(map)) = page.get_mut(key) {
            map.retain(|id, _| ids.contains(id));
        }
    }
}

/// `after` gives the cursor behind a row. A page that is cut to the caps must
/// continue there, or the rows it left out are never sent.
pub(super) fn list(
    page: Map<String, Value>,
    resource: &str,
    caps: &CatalogCaps,
    after: impl Fn(&str) -> Option<String>,
) -> Value {
    let (key, cursor) = if resource == "thread" {
        ("threads", "nextCursor")
    } else {
        ("projects", "projectsNextCursor")
    };
    let page = Value::Object(page);
    let full = format!("{}\n", json_string(&page));
    if catalog_body_fits(&full, caps) {
        return Value::String(full);
    }
    let Some(rows) = page[key].as_array().filter(|rows| !rows.is_empty()) else {
        return super::refusal::exact_refusal(resource, None, &full, caps);
    };
    let serialize = |count: usize| {
        let mut trimmed = page.clone();
        if let Value::Object(map) = &mut trimmed {
            if resource == "thread" {
                truncate_threads(map, count);
            } else if let Some(Value::Array(projects)) = map.get_mut("projects") {
                projects.truncate(count);
            }
            if count < rows.len() {
                let last = rows[count - 1]["id"].as_str().unwrap_or_default();
                map.insert(cursor.into(), json!(after(last)));
            }
        }
        format!("{}\n", json_string(&trimmed))
    };
    let best = largest_fitting(rows.len() - 1, |n| catalog_body_fits(&serialize(n), caps));
    if best > 0 {
        return Value::String(serialize(best));
    }
    super::refusal::exact_refusal(resource, rows[0]["id"].as_str(), &serialize(1), caps)
}

pub(super) struct Shell<'a> {
    pub content: Map<String, Value>,
    pub threads: &'a [CatalogRowMeta],
    pub projects: &'a [CatalogRowMeta],
    pub order: &'a str,
    pub caps: &'a CatalogCaps,
}

impl Shell<'_> {
    fn render(&self, t: usize, p: usize) -> String {
        let mut page = self.content.clone();
        if t < self.threads.len() {
            truncate_threads(&mut page, t);
            page.insert(
                "threadsNextCursor".into(),
                json!(
                    t.checked_sub(1)
                        .and_then(|i| super::catalog_thread_continuation_cursor(
                            "page",
                            self.order,
                            &self.threads[i],
                            None
                        ))
                ),
            );
        }
        if p < self.projects.len() {
            if let Some(Value::Array(rows)) = page.get_mut("projects") {
                rows.truncate(p);
            }
            page.insert(
                "projectsNextCursor".into(),
                json!(
                    p.checked_sub(1)
                        .and_then(|i| super::catalog_project_continuation_cursor(
                            "page",
                            &self.projects[i],
                            None
                        ))
                ),
            );
        }
        json_string(&Value::Object(page))
    }
    fn stamped(&self, json: &str) -> String {
        let prefix = json.strip_suffix('}').unwrap_or(json);
        format!("{prefix},\"updatedAt\":\"{CATALOG_SHELL_TIMESTAMP_PLACEHOLDER}\"}}\n")
    }
    fn finish(json: &str) -> Value {
        json!({"jsonPrefix":json.strip_suffix('}').unwrap_or(json),
            "contentHash":sha1_base64url(json.as_bytes())})
    }
    pub fn build(self) -> Value {
        let (t, p) = (self.threads.len(), self.projects.len());
        let mut full = String::new();
        crate::js_json::write_object(&self.content, &mut full);
        if catalog_body_fits(&self.stamped(&full), self.caps) {
            return Self::finish(&full);
        }
        drop(full);
        let body = |t, p| self.stamped(&self.render(t, p));
        let fits = |t, p| catalog_body_fits(&body(t, p), self.caps);
        if !fits(0, 0) {
            return super::refusal::exact_refusal("thread", None, &body(0, 0), self.caps);
        }
        if t > 0 {
            if !fits(1, 0) {
                return super::refusal::exact_refusal(
                    "thread",
                    Some(&self.threads[0].id),
                    &body(1, 0),
                    self.caps,
                );
            }
            let best = largest_fitting(t, |n| fits(n, p));
            if best > 0 {
                return Self::finish(&self.render(best, p));
            }
        }
        let one = t.min(1);
        let best = largest_fitting(p, |n| fits(one, n));
        if best == 0
            && let Some(first) = self.projects.first()
        {
            return super::refusal::exact_refusal(
                "project",
                Some(&first.id),
                &body(one, 1),
                self.caps,
            );
        }
        Self::finish(&self.render(one, best))
    }
}

const THREAD_FIELDS: &[&str] = &[
    "id",
    "remoteServerId",
    "remoteId",
    "projectId",
    "workspaceId",
    "title",
    "agentKind",
    "agentInstanceId",
    "additionalDirectories",
    "workspaceGrantRevision",
    "config",
    "status",
    "attention",
    "canResumeWithConfig",
    "sessionRef",
    "worktreePath",
    "worktreeBranch",
    "prNumber",
    "pullRequests",
    "groupId",
    "groupName",
    "archived",
    "archivedAt",
    "done",
    "doneAt",
    "starred",
    "presentationMode",
    "createdAt",
    "updatedAt",
    "activeTurnStartedAt",
    "lastTurnStartedAt",
    "lastTurnEndedAt",
    "threadStatusSource",
    "errorMessage",
    "interruptedTurn",
    "slashCommands",
    "sessionConfigOptions",
    "parentThreadId",
    "forkedFrom",
];
const PROJECT_FIELDS: &[&str] = &[
    "id",
    "remoteServerId",
    "remoteId",
    "name",
    "icon",
    "iconDataUrl",
    "location",
    "lastDraftConfig",
    "scripts",
    "searchSettings",
    "worktreeLocation",
    "worktreeBaseBranch",
    "pinnedBranches",
    "pluginOverrides",
    "ghAccount",
    "workspaceId",
    "disabled",
    "createdAt",
];

// Hashes are over schema-ordered JSON. Keep project management settings
// (including MCP configuration) outside both remote projections.
pub(super) fn order_rows(rows: &mut [Value], project: bool) {
    let fields = if project {
        PROJECT_FIELDS
    } else {
        THREAD_FIELDS
    };
    for row in rows {
        if let Some(map) = row.as_object_mut() {
            *map = fields
                .iter()
                .filter_map(|&key| map.swap_remove(key).map(|v| (key.to_owned(), v)))
                .collect();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_catalog_keeps_link_snapshots_and_legacy_number_only_rows() {
        let legacy = json!({"id": "old", "prNumber": 7});
        let linked = json!({"id": "new", "prNumber": 8, "pullRequests": [
            {"number": 8, "checksStatus": "PENDING"},
            {"number": 7, "checksStatus": "FAILURE"}
        ]});
        let mut rows = [legacy.clone(), linked.clone()];
        order_rows(&mut rows, false);
        assert_eq!(rows, [legacy, linked]);
    }

    #[test]
    fn full_shell_serialization_matches_render() {
        let caps = CatalogCaps {
            max_wire: 100_000,
            max_decode: 100_000,
            soft_pack_wire: 100_000,
        };
        let content = json!({
            "threads": [{"id": "t", "config": {"text": "é\n\"", "cost": 0.000003}}],
            "projects": [], "threadsNextCursor": null, "projectsNextCursor": null
        });
        let shell = Shell {
            content: content.as_object().cloned().unwrap_or_default(),
            threads: &[],
            projects: &[],
            order: "manual",
            caps: &caps,
        };
        let expected = Shell::finish(&shell.render(0, 0));
        assert_eq!(shell.build(), expected);
    }
}
