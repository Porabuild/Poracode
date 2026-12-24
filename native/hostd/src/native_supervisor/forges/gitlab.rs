//! GitLab's API v4.

use std::sync::LazyLock;

use regex::Regex;

use super::review::*;
use super::*;
use crate::native_supervisor::forges_bitbucket_azure::normalized_check;

mod metadata;
mod writes;

use metadata::*;

/// Newest comments whose award emoji `details` reads; each one costs a request.
const COMMENT_REACTION_LIMIT: usize = 20;

static DRAFT_PREFIX: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:draft:|wip:|\[draft\]|\(draft\))\s*").ok());

pub(super) struct GitLab<'a> {
    api: Api<'a>,
    project: String,
}

fn comment(raw: &Value) -> Value {
    json!({
        "id": id_of(&raw["id"]),
        "author": author(&raw["author"]),
        "body": str_of(&raw["body"]),
        "createdAt": str_of(&raw["created_at"]),
    })
}

fn line_counts(diff: &str) -> (u64, u64) {
    let count = |sign: char, header: &str| {
        diff.lines()
            .filter(|line| line.starts_with(sign) && !line.starts_with(header))
            .count() as u64
    };
    (count('+', "+++"), count('-', "---"))
}

/// GitLab leaves out the content of files that are too large to show.
fn complete(diffs: Vec<Value>) -> Result<Vec<Value>, String> {
    if diffs
        .iter()
        .any(|d| d["too_large"] == true || d["collapsed"] == true)
    {
        return Err(DIFF_UNAVAILABLE.to_owned());
    }
    Ok(diffs)
}

impl<'a> GitLab<'a> {
    pub(super) fn new(api: Api<'a>) -> Self {
        let project = format!("projects/{}", url_encode(&api.repo.repository));
        Self { api, project }
    }

    fn path(&self, number: u64) -> String {
        format!("{}/merge_requests/{number}", self.project)
    }

    fn pr(&self, raw: &Value) -> Result<Value, String> {
        let draft = raw["draft"] == true || raw["work_in_progress"] == true;
        let status = str_of(&raw["detailed_merge_status"]);
        let conflict = raw["has_conflicts"] == true || status == "conflict";
        let mergeable = matches!(status, "mergeable" | "can_be_merged");
        let projects = raw["source_project_id"]
            .as_u64()
            .zip(raw["target_project_id"].as_u64());
        let own_branch = projects.is_some_and(|(source, target)| source > 0 && source == target);
        let state = match str_of(&raw["state"]) {
            "merged" => "merged",
            "closed" => "closed",
            _ if draft => "draft",
            _ => "open",
        };
        let mut pr = json!({
            "source": self.api.repo.to_pr_source_json(own_branch),
            "number": required_number(&raw["iid"])?,
            "title": str_of(&raw["title"]),
            "url": str_of(&raw["web_url"]),
            "state": state,
            "isDraft": draft,
            "baseBranch": str_of(&raw["target_branch"]),
            "updatedAt": str_of(&raw["updated_at"]),
            "viewerDidAuthor": self
                .api
                .viewer()
                .is_some_and(|viewer| author(&raw["author"])["login"] == viewer),
            "mergeable": if conflict {
                "CONFLICTING"
            } else if mergeable {
                "MERGEABLE"
            } else {
                "UNKNOWN"
            },
            "mergeStateStatus": match status {
                _ if conflict => "DIRTY",
                _ if draft => "DRAFT",
                _ if mergeable => "CLEAN",
                "need_rebase" => "BEHIND",
                "checking" | "unchecked" | "preparing" | "approvals_syncing" | "" => "UNKNOWN",
                _ => "BLOCKED",
            },
        });
        if let Some((source, target)) = projects {
            pr["isCrossRepository"] = json!(source != target);
        }
        put_text(&mut pr, "headSha", str_of(&raw["sha"]));
        match status {
            "not_approved" => pr["reviewDecision"] = json!("REVIEW_REQUIRED"),
            "requested_changes" => pr["reviewDecision"] = json!("CHANGES_REQUESTED"),
            _ => {}
        }
        let pipeline = str_of(&raw["head_pipeline"]["status"]);
        if !pipeline.is_empty()
            && let Some(status) = checks_status(&[normalized_check("Pipeline", pipeline, None)])
        {
            pr["checksStatus"] = json!(status);
        }
        Ok(pr)
    }

    fn summary(&self, raw: &Value) -> Result<Value, String> {
        let requested = self.api.viewer().is_some_and(|viewer| {
            rows(&raw["reviewers"])
                .iter()
                .any(|user| user["username"] == viewer)
        });
        let mut summary = json!({
            "pr": self.pr(raw)?,
            "headBranch": str_of(&raw["source_branch"]),
            "author": author(&raw["author"]),
            "additions": 0,
            "deletions": 0,
            "repository": self.api.repo.repository,
            "reviewRequested": requested,
        });
        if raw["labels"].is_array() {
            summary["labels"] = json!(labels(&raw["labels"]));
        }
        Ok(summary)
    }

    fn pipeline_checks(&self, merge_request: &Value) -> Result<Vec<Value>, String> {
        let pipeline = &merge_request["head_pipeline"];
        let id = num(&pipeline["id"]);
        if id == 0 {
            return Ok(Vec::new());
        }
        // A fork's pipeline belongs to the fork.
        let project = match num(&pipeline["project_id"]) {
            0 => self.project.clone(),
            project => format!("projects/{project}"),
        };
        let jobs = self.api.list(&format!(
            "{project}/pipelines/{id}/jobs?per_page=100&include_retried=false"
        ))?;
        let whole = normalized_check(
            "Pipeline",
            str_of(&pipeline["status"]),
            pipeline["web_url"].as_str(),
        );
        Ok(std::iter::once(whole)
            .chain(jobs.iter().map(|job| {
                let status = str_of(&job["status"]);
                let optional = job["allow_failure"] == true
                    && matches!(status, "manual" | "failed" | "canceled");
                let mut check = normalized_check(
                    str_of(&job["name"]),
                    if optional { "skipped" } else { status },
                    job["web_url"].as_str(),
                );
                put_text(&mut check, "startedAt", str_of(&job["started_at"]));
                put_text(&mut check, "completedAt", str_of(&job["finished_at"]));
                check
            }))
            .collect())
    }

    /// Award emoji of the newest comments, set on each one that could be read.
    fn add_comment_reactions(&self, number: u64, comments: &mut [Value]) {
        let skipped = comments.len().saturating_sub(COMMENT_REACTION_LIMIT);
        let newest = &mut comments[skipped..];
        let awards = read_each(newest, |comment| {
            self.api.list(&format!(
                "{}/notes/{}/award_emoji?per_page=100",
                self.path(number),
                url_encode(str_of(&comment["id"]))
            ))
        });
        for (comment, awards) in newest.iter_mut().zip(awards) {
            if let Ok(awards) = awards {
                comment["reactions"] = json!(reactions(&awards, self.api.viewer()));
            }
        }
    }
}

impl ReviewAdapter for GitLab<'_> {
    fn list(&self, state: &str, branch: Option<&str>) -> Result<Vec<Value>, String> {
        // GitLab's "closed" state already excludes merged requests.
        let state = if state == "open" { "opened" } else { state };
        let mut path = format!(
            "{}/merge_requests?state={state}&with_labels_details=true&per_page=100&order_by=updated_at&sort=desc",
            self.project
        );
        if let Some(branch) = branch {
            path.push_str(&format!("&source_branch={}", url_encode(branch)));
        }
        self.api
            .list(&path)?
            .iter()
            .map(|raw| self.summary(raw))
            .collect()
    }

    fn details(&self, number: u64) -> Result<Value, String> {
        let path = self.path(number);
        let merge_request = self.api.get(&path)?;
        let list = |suffix: &str| self.api.list(&format!("{path}/{suffix}"));
        // Label details, events and award emoji are optional: a failed read
        // leaves the field absent.
        let (notes, commits, files, checks, approvals, labeled, states, label_events, awards) =
            std::thread::scope(|scope| {
                let notes = scope.spawn(|| list("notes?per_page=100&sort=asc"));
                let commits = scope.spawn(|| list("commits?per_page=100"));
                let files = scope.spawn(|| self.files(number));
                let checks = scope.spawn(|| self.pipeline_checks(&merge_request));
                let approvals = scope.spawn(|| match self.api.get(&format!("{path}/approvals")) {
                    Err(error) if is_not_found(&error) => Ok(Value::Null),
                    other => other,
                });
                // The single-request endpoint returns label names only; the
                // list endpoint adds details.
                let labeled = scope.spawn(|| {
                    self.api.get(&format!(
                        "{}/merge_requests?iids%5B%5D={number}&with_labels_details=true",
                        self.project
                    ))
                });
                let states = scope.spawn(|| list("resource_state_events?per_page=100"));
                let label_events = scope.spawn(|| list("resource_label_events?per_page=100"));
                let awards = scope.spawn(|| list("award_emoji?per_page=100"));
                (
                    joined(notes),
                    joined(commits),
                    joined(files),
                    joined(checks),
                    joined(approvals),
                    joined(labeled),
                    joined(states),
                    joined(label_events),
                    joined(awards),
                )
            });
        let (notes, commits, files, checks, approvals) =
            (notes?, commits?, files?, checks?, approvals?);

        let mut comments: Vec<Value> = notes
            .iter()
            .filter(|note| note["system"] != true && note["position"].is_null())
            .map(comment)
            .collect();
        self.add_comment_reactions(number, &mut comments);
        let reviews: Vec<Value> = rows(&approvals["approved_by"])
            .iter()
            .map(|approval| {
                let user = &approval["user"];
                json!({
                    "id": format!("approval:{}", id_of(&user["id"])),
                    "author": author(user),
                    "state": "APPROVED",
                    "body": "",
                })
            })
            .collect();
        let mut pr = self.pr(&merge_request)?;
        if let Some(status) = checks_status(&checks) {
            pr["checksStatus"] = json!(status);
        }
        if num(&approvals["approvals_left"]) > 0 {
            pr["reviewDecision"] = json!("REVIEW_REQUIRED");
            pr["mergeStateStatus"] = json!("BLOCKED");
        }
        let labeled = labeled.ok();
        let raw_labels = labeled
            .as_ref()
            .and_then(|list| rows(list).iter().find(|item| item["iid"] == number))
            .map_or(&merge_request["labels"], |item| &item["labels"]);
        let total = |key: &str| files.iter().map(|file| num(&file[key])).sum::<u64>();
        let writer = author(&merge_request["author"]);
        let mut details = json!({
            "source": pr["source"],
            "number": pr["number"],
            "title": pr["title"],
            "body": str_of(&merge_request["description"]),
            "author": writer,
            "baseBranch": pr["baseBranch"],
            "headBranch": str_of(&merge_request["source_branch"]),
            "additions": total("additions"),
            "deletions": total("deletions"),
            "changedFiles": files.len(),
            "createdAt": str_of(&merge_request["created_at"]),
            "mergedAt": merge_request["merged_at"].as_str(),
            "closedAt": merge_request["closed_at"].as_str(),
            "commits": commits
                .iter()
                .map(|c| {
                    json!({
                        "oid": str_of(&c["id"]),
                        "abbreviatedOid": str_of(&c["short_id"]),
                        "messageHeadline": str_of(&c["title"]),
                        "messageBody": str_of(&c["message"]),
                        "authoredDate": str_of(&c["authored_date"]),
                        "author": { "login": str_of(&c["author_name"]) },
                        "url": str_of(&c["web_url"]),
                    })
                })
                .collect::<Vec<_>>(),
            "comments": comments,
            "reviews": reviews,
            "checks": checks,
            "labels": labels(raw_labels),
            // GitLab keeps reviewers listed after they review; all stay requested.
            "requestedReviewers": reviewers(&merge_request["reviewers"]),
        });
        if let (Ok(states), Ok(label_events)) = (states, label_events) {
            details["timeline"] = json!(timeline(&merge_request, &states, &label_events, &notes));
        }
        if let Ok(awards) = awards {
            details["reactions"] = json!(reactions(&awards, self.api.viewer()));
        }
        Ok(json!({ "pr": pr, "details": details }))
    }

    fn files(&self, number: u64) -> Result<Vec<Value>, String> {
        let diffs = complete(
            self.api
                .list(&format!("{}/diffs?per_page=100", self.path(number)))?,
        )?;
        Ok(diffs
            .iter()
            .map(|diff| {
                let path = diff["new_path"]
                    .as_str()
                    .filter(|path| !path.is_empty())
                    .unwrap_or_else(|| str_of(&diff["old_path"]));
                let (additions, deletions) = line_counts(str_of(&diff["diff"]));
                json!({ "path": path, "additions": additions, "deletions": deletions })
            })
            .collect())
    }

    fn diff(&self, number: u64) -> Result<String, String> {
        self.api.text(&format!("{}/raw_diffs", self.path(number)))
    }

    fn checks(&self, number: u64) -> Result<Vec<Value>, String> {
        let merge_request = self.api.get(&self.path(number))?;
        self.pipeline_checks(&merge_request)
    }

    fn threads(&self, number: u64) -> Result<Vec<Value>, String> {
        let discussions = self
            .api
            .list(&format!("{}/discussions?per_page=100", self.path(number)))?;
        Ok(discussions
            .iter()
            .filter(|discussion| discussion["individual_note"] != true)
            .map(|discussion| {
                let notes: Vec<&Value> = rows(&discussion["notes"])
                    .iter()
                    .filter(|note| note["system"] != true)
                    .collect();
                let position = notes.first().map_or(&Value::Null, |note| &note["position"]);
                let mut resolvable = notes.iter().filter(|n| n["resolvable"] == true).peekable();
                let resolved =
                    resolvable.peek().is_some() && resolvable.all(|n| n["resolved"] == true);
                let mut thread = json!({
                    "id": str_of(&discussion["id"]),
                    "isResolved": resolved,
                    "isOutdated": !position.is_null() && str_of(&position["head_sha"]).is_empty(),
                    "comments": notes.iter().map(|note| comment(note)).collect::<Vec<_>>(),
                });
                let new_path = str_of(&position["new_path"]);
                put_text(
                    &mut thread,
                    "path",
                    if new_path.is_empty() {
                        str_of(&position["old_path"])
                    } else {
                        new_path
                    },
                );
                // A removed line has only `old_line`; a context line has both
                // and is drawn on the new side.
                let (new_line, old_line) = (num(&position["new_line"]), num(&position["old_line"]));
                if new_line > 0 {
                    thread["line"] = json!(new_line);
                    thread["side"] = json!("RIGHT");
                } else if old_line > 0 {
                    thread["line"] = json!(old_line);
                    thread["side"] = json!("LEFT");
                }
                thread
            })
            .collect())
    }

    fn create(
        &self,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        draft: bool,
    ) -> Result<Value, String> {
        // GitLab's draft status is the title prefix.
        let marked = title
            .get(..6)
            .is_some_and(|start| start.eq_ignore_ascii_case("draft:"));
        let title = if draft && !marked {
            format!("Draft: {title}")
        } else {
            title.to_owned()
        };
        let created = self.api.send(
            "POST",
            &format!("{}/merge_requests", self.project),
            &json!({
                "source_branch": branch,
                "target_branch": base_branch,
                "title": title,
                "description": body,
            }),
        )?;
        self.pr(&created)
    }

    fn edit(
        &self,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
        base_branch: Option<&str>,
    ) -> Result<(), String> {
        let mut changes = Map::new();
        for (key, value) in [
            ("title", title),
            ("description", body),
            ("target_branch", base_branch),
        ] {
            if let Some(value) = value {
                changes.insert(key.to_owned(), json!(value));
            }
        }
        self.api
            .send("PUT", &self.path(number), &Value::Object(changes))?;
        Ok(())
    }

    fn comment(&self, number: u64, body: &str) -> Result<Value, String> {
        let path = format!("{}/notes", self.path(number));
        let created = self.api.send("POST", &path, &json!({ "body": body }))?;
        Ok(comment(&created))
    }

    fn edit_comment(
        &self,
        number: u64,
        comment_id: &str,
        body: &str,
        _: &str,
    ) -> Result<(), String> {
        let path = format!("{}/notes/{}", self.path(number), url_encode(comment_id));
        self.api.send("PUT", &path, &json!({ "body": body }))?;
        Ok(())
    }

    fn review(&self, number: u64, decision: &str, body: &str) -> Result<(), String> {
        match decision {
            "comment" => {
                self.comment(number, body)?;
            }
            "approve" => {
                let path = self.path(number);
                let merge_request = self.api.get(&path)?;
                let sha = assert_head(str_of(&merge_request["sha"]), None)?;
                self.api
                    .send("POST", &format!("{path}/approve"), &json!({ "sha": sha }))?;
                // An approval carries no text, so it follows as a comment.
                if !body.trim().is_empty() {
                    self.comment(number, body)
                        .map_err(|_| REVIEW_PARTIAL.to_owned())?;
                }
            }
            _ => return Err(unsupported(self.api.repo)),
        }
        Ok(())
    }

    fn merge(&self, number: u64, method: &str, expected_head: Option<&str>) -> Result<(), String> {
        if method == "rebase" {
            return Err(unsupported(self.api.repo));
        }
        let path = self.path(number);
        let merge_request = self.api.get(&path)?;
        let sha = assert_head(str_of(&merge_request["sha"]), expected_head)?;
        self.api.send(
            "PUT",
            &format!("{path}/merge"),
            &json!({
                "sha": sha,
                "squash": method == "squash",
                "should_remove_source_branch": false,
            }),
        )?;
        Ok(())
    }

    fn set_state(&self, number: u64, state: &str) -> Result<(), String> {
        let path = self.path(number);
        if matches!(state, "closed" | "open") {
            let event = if state == "open" { "reopen" } else { "close" };
            self.api
                .send("PUT", &path, &json!({ "state_event": event }))?;
            return Ok(());
        }
        let merge_request = self.api.get(&path)?;
        let title = str_of(&merge_request["title"]);
        let prefix = DRAFT_PREFIX.as_ref().and_then(|prefix| prefix.find(title));
        let title = if state == "ready" {
            title[prefix.map_or(0, |found| found.end())..].to_owned()
        } else if merge_request["draft"] == true
            || merge_request["work_in_progress"] == true
            || prefix.is_some()
        {
            return Ok(());
        } else {
            format!("Draft: {title}")
        };
        self.api.send("PUT", &path, &json!({ "title": title }))?;
        Ok(())
    }

    fn update_branch(&self, number: u64, rebase: bool) -> Result<(), String> {
        if !rebase {
            return Err(unsupported(self.api.repo));
        }
        self.api
            .act("PUT", &format!("{}/rebase", self.path(number)))?;
        Ok(())
    }

    fn label_candidates(&self) -> Result<Value, String> {
        writes::label_candidates(self)
    }

    fn set_labels(&self, number: u64, add: &[String], remove: &[String]) -> Result<(), String> {
        writes::set_labels(self, number, add, remove)
    }

    fn reviewer_candidates(&self, _: u64, query: Option<&str>) -> Result<Value, String> {
        writes::reviewer_candidates(self, query)
    }

    fn request_reviewers(
        &self,
        number: u64,
        add: &[Value],
        remove: &[Value],
    ) -> Result<(), String> {
        writes::request_reviewers(self, number, add, remove)
    }

    fn commit_diff(&self, _: u64, commit: &str) -> Result<String, String> {
        let files = complete(self.api.list(&format!(
            "{}/repository/commits/{}/diff?per_page=100",
            self.project,
            url_encode(commit)
        ))?)?;
        Ok(unified_diff(&files))
    }

    fn react(
        &self,
        number: u64,
        subject: Option<&str>,
        content: &str,
        reacted: bool,
    ) -> Result<(), String> {
        writes::react(self, number, subject, content, reacted)
    }

    fn submit_draft(&self, number: u64, draft: &ReviewDraft) -> Result<(), String> {
        writes::submit_draft(self, number, draft)
    }
}
