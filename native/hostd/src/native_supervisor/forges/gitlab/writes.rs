//! GitLab label, reviewer, award emoji and draft review writes.

use super::super::review::*;
use super::super::*;
use super::GitLab;
use super::metadata::*;

const LABEL_PAGES: u64 = 3;
const REVIEWER_LIMIT: usize = 50;

pub(super) fn label_candidates(gitlab: &GitLab) -> Result<Value, String> {
    let page = |page: u64, size: u64| {
        gitlab.api.get(&format!(
            "{}/labels?per_page={size}&page={page}&with_counts=false",
            gitlab.project
        ))
    };
    let mut found = Vec::new();
    for number in 1..=LABEL_PAGES {
        let batch = page(number, 100)?;
        found.extend(labels(&batch));
        if rows(&batch).len() < 100 {
            return Ok(json!({ "labels": found, "truncated": false }));
        }
    }
    // A one-row probe past the bound tells whether more labels exist.
    let more = !rows(&page(LABEL_PAGES * 100 + 1, 1)?).is_empty();
    Ok(json!({ "labels": found, "truncated": more }))
}

pub(super) fn set_labels(
    gitlab: &GitLab,
    number: u64,
    add: &[String],
    remove: &[String],
) -> Result<(), String> {
    // GitLab creates unknown names passed to `add_labels` and splits names on
    // commas.
    if add.iter().chain(remove).any(|name| name.contains(',')) {
        return Err(LABEL_UNKNOWN.to_owned());
    }
    for name in add {
        let path = format!("{}/labels/{}", gitlab.project, url_encode(name));
        let known = match gitlab.api.get(&path) {
            Ok(label) => label["name"] == name.as_str(),
            Err(error) if is_not_found(&error) => false,
            Err(error) => return Err(error),
        };
        if !known {
            return Err(LABEL_UNKNOWN.to_owned());
        }
    }
    let mut changes = Map::new();
    for (key, names) in [("add_labels", add), ("remove_labels", remove)] {
        if !names.is_empty() {
            changes.insert(key.to_owned(), json!(names.join(",")));
        }
    }
    gitlab
        .api
        .send("PUT", &gitlab.path(number), &Value::Object(changes))?;
    Ok(())
}

pub(super) fn reviewer_candidates(gitlab: &GitLab, query: Option<&str>) -> Result<Value, String> {
    // One extra row reveals whether the bounded read was cut off.
    let mut path = format!(
        "{}/members/all?per_page={}",
        gitlab.project,
        REVIEWER_LIMIT + 1
    );
    if let Some(query) = query {
        path.push_str(&format!("&query={}", url_encode(query)));
    }
    let members = gitlab.api.get(&path)?;
    let active: Vec<Value> = rows(&members)
        .iter()
        .take(REVIEWER_LIMIT)
        .filter(|member| matches!(str_of(&member["state"]), "" | "active"))
        .cloned()
        .collect();
    Ok(json!({
        "reviewers": reviewers(&Value::Array(active)),
        "truncated": rows(&members).len() > REVIEWER_LIMIT,
    }))
}

pub(super) fn request_reviewers(
    gitlab: &GitLab,
    number: u64,
    add: &[Value],
    remove: &[Value],
) -> Result<(), String> {
    // GitLab has no group reviewers.
    if add.iter().chain(remove).any(|r| r["team"] == true) {
        return Err(unsupported(gitlab.api.repo));
    }
    let user = |reference: &Value| {
        str_of(&reference["id"])
            .parse::<u64>()
            .ok()
            .filter(|id| *id > 0)
            .ok_or_else(|| http::RESPONSE_INVALID.to_owned())
    };
    let path = gitlab.path(number);
    let merge_request = gitlab.api.get(&path)?;
    // `reviewer_ids` replaces the whole list, so every current id is kept, even
    // of rows without a name.
    let mut ids = rows(&merge_request["reviewers"])
        .iter()
        .map(|row| required_number(&row["id"]))
        .collect::<Result<Vec<_>, _>>()?;
    for reference in add {
        let id = user(reference)?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let removed = remove.iter().map(user).collect::<Result<Vec<_>, _>>()?;
    ids.retain(|id| !removed.contains(id));
    gitlab
        .api
        .send("PUT", &path, &json!({ "reviewer_ids": ids }))?;
    Ok(())
}

pub(super) fn react(
    gitlab: &GitLab,
    number: u64,
    subject: Option<&str>,
    content: &str,
    reacted: bool,
) -> Result<(), String> {
    let Some((_, name)) = AWARDS.iter().find(|(shared, _)| *shared == content) else {
        return Err(unsupported(gitlab.api.repo));
    };
    let note = subject.map_or_else(String::new, |id| format!("/notes/{}", url_encode(id)));
    let base = format!("{}{note}/award_emoji", gitlab.path(number));
    let viewer = gitlab.api.viewer();
    let own = gitlab
        .api
        .list(&format!("{base}?per_page=100"))?
        .into_iter()
        .find(|award| {
            award["name"] == *name
                && viewer.is_some_and(|viewer| author(&award["user"])["login"] == viewer)
        });
    match own {
        None if reacted => {
            gitlab.api.send("POST", &base, &json!({ "name": name }))?;
        }
        Some(own) if !reacted => {
            let id = required_number(&own["id"])?;
            gitlab.api.act("DELETE", &format!("{base}/{id}"))?;
        }
        _ => {}
    }
    Ok(())
}

/// One draft note per comment, and the body as a general one, then the
/// approval, then all drafts are published together. A failure before anything
/// is visible removes the drafts this call created.
pub(super) fn submit_draft(
    gitlab: &GitLab,
    number: u64,
    draft: &ReviewDraft,
) -> Result<(), String> {
    if draft.decision == "request-changes" {
        return Err(unsupported(gitlab.api.repo));
    }
    let review = gitlab.path(number);
    let drafts = format!("{review}/draft_notes");
    let merge_request = gitlab.api.get(&review)?;
    // File diffs supply renamed paths and context line numbers; without them a
    // comment anchors on its own side only.
    let diffs = gitlab
        .api
        .list(&format!("{review}/diffs?per_page=100"))
        .unwrap_or_default();
    let existing = gitlab.api.list(&format!("{drafts}?per_page=100"))?;
    let refs = &merge_request["diff_refs"];
    let head = str_of(&refs["head_sha"]);
    if !head.eq_ignore_ascii_case(draft.head_sha) {
        return Err(REVIEW_HEAD_CHANGED.to_owned());
    }
    let (base, start) = (
        required_str(&refs["base_sha"])?,
        required_str(&refs["start_sha"])?,
    );
    let mut notes = Vec::new();
    if !draft.body.trim().is_empty() {
        notes.push(json!({ "note": draft.body }));
    }
    for comment in draft.comments {
        let path = str_of(&comment["path"]);
        let file = ["new_path", "old_path"]
            .iter()
            .find_map(|key| diffs.iter().find(|diff| diff[key] == path));
        let file_path = |key: &str| {
            file.and_then(|file| file[key].as_str())
                .filter(|path| !path.is_empty())
                .unwrap_or(path)
        };
        // A range anchors on its last line: `line_range` needs GitLab line codes.
        let mut position = line_position(
            file.map_or("", |file| str_of(&file["diff"])),
            comment["side"] != "LEFT",
            num(&comment["line"]),
        );
        position["position_type"] = json!("text");
        position["base_sha"] = json!(base);
        position["start_sha"] = json!(start);
        position["head_sha"] = json!(head);
        position["old_path"] = json!(file_path("old_path"));
        position["new_path"] = json!(file_path("new_path"));
        notes.push(json!({ "note": str_of(&comment["body"]), "position": position }));
    }

    let mut created = Vec::new();
    let discard = |ids: &[u64]| {
        for id in ids {
            // What cannot be removed stays an unpublished draft.
            let _ = gitlab.api.act("DELETE", &format!("{drafts}/{id}"));
        }
    };
    let approved = draft.decision == "approve";
    let mut write = || {
        for note in &notes {
            let note = gitlab.api.send("POST", &drafts, note)?;
            created.push(required_number(&note["id"])?);
        }
        if approved {
            gitlab.api.send(
                "POST",
                &format!("{review}/approve"),
                &json!({ "sha": draft.head_sha }),
            )?;
        }
        Ok::<_, String>(())
    };
    if let Err(error) = write() {
        discard(&created);
        return Err(error);
    }
    // Bulk publish also publishes the viewer's unrelated drafts; when any
    // exist, this review's drafts are published one by one instead.
    if existing.is_empty() {
        if let Err(error) = gitlab.api.act("POST", &format!("{drafts}/bulk_publish")) {
            discard(&created);
            return Err(if approved {
                REVIEW_DRAFT_PARTIAL.to_owned()
            } else {
                error
            });
        }
        return Ok(());
    }
    for (index, id) in created.iter().enumerate() {
        if let Err(error) = gitlab.api.act("PUT", &format!("{drafts}/{id}/publish")) {
            discard(&created[index..]);
            return Err(if index == 0 && !approved {
                error
            } else {
                REVIEW_DRAFT_PARTIAL.to_owned()
            });
        }
    }
    Ok(())
}
