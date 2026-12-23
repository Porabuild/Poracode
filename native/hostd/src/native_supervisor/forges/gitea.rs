//! The API v1 that Forgejo and Gitea share.

use std::collections::{BTreeSet, HashMap};

use super::review::*;
use super::*;
use crate::native_supervisor::forges_bitbucket_azure::normalized_check;

mod metadata;

use metadata::*;

/// The host has no reaction summary on comments, so each comment costs a read.
/// Only the newest get reactions.
const COMMENT_REACTION_LIMIT: usize = 20;
const REVIEWER_CANDIDATES: usize = 50;
/// Repository labels are read in pages of this size, at most this many pages.
const LABEL_PAGE: usize = 50;
const LABEL_PAGES: usize = 3;

pub(super) struct Gitea<'a> {
    api: Api<'a>,
    repo: String,
}

/// Whether the head lives in another repository, if the payload says.
fn cross_repository(pull: &Value) -> Option<bool> {
    let (head, base) = (&pull["head"]["repo"], &pull["base"]["repo"]);
    if let Some((head, base)) = head["id"].as_u64().zip(base["id"].as_u64()) {
        return Some(head != base);
    }
    let (head, base) = head["full_name"].as_str().zip(base["full_name"].as_str())?;
    Some(!head.eq_ignore_ascii_case(base))
}

fn comment(raw: &Value) -> Value {
    let mut comment = json!({
        "id": id_of(&raw["id"]),
        "author": author(&raw["user"]),
        "body": str_of(&raw["body"]),
        "createdAt": str_of(&raw["created_at"]),
    });
    put_text(&mut comment, "url", str_of(&raw["html_url"]));
    comment
}

fn review_summary(raw: &Value) -> Value {
    let state = match str_of(&raw["state"]) {
        _ if raw["dismissed"] == true => "DISMISSED",
        "APPROVED" => "APPROVED",
        "REQUEST_CHANGES" => "CHANGES_REQUESTED",
        "PENDING" => "PENDING",
        _ => "COMMENTED",
    };
    json!({
        "id": id_of(&raw["id"]),
        "author": author(&raw["user"]),
        "body": str_of(&raw["body"]),
        "submittedAt": str_of(&raw["submitted_at"]),
        "url": str_of(&raw["html_url"]),
        "state": state,
    })
}

/// Whether someone's newest standing review asks for changes.
fn changes_requested(reviews: &[Value]) -> bool {
    let mut ordered: Vec<&Value> = reviews.iter().collect();
    ordered.sort_by_key(|review| str_of(&review["submitted_at"]));
    let mut latest = HashMap::new();
    for review in ordered {
        if review["dismissed"] != true && review["stale"] != true && review["state"] != REQUEST_ROW
        {
            latest.insert(str_of(&review["user"]["login"]), str_of(&review["state"]));
        }
    }
    latest.values().any(|state| *state == "REQUEST_CHANGES")
}

fn review_event(decision: &str) -> &'static str {
    match decision {
        "approve" => "APPROVED",
        "request-changes" => "REQUEST_CHANGES",
        _ => "COMMENT",
    }
}

fn reviewer_body(reviewers: &[Value]) -> Value {
    let ids = |team: bool| {
        reviewers
            .iter()
            .filter(|reviewer| (reviewer["team"] == true) == team)
            .map(|reviewer| reviewer["id"].clone())
            .collect::<Vec<_>>()
    };
    json!({ "reviewers": ids(false), "team_reviewers": ids(true) })
}

impl<'a> Gitea<'a> {
    pub(super) fn new(api: Api<'a>) -> Self {
        let segments: Vec<String> = api.repo.repository.split('/').map(url_encode).collect();
        let repo = format!("repos/{}", segments.join("/"));
        Self { api, repo }
    }

    fn path(&self, number: u64) -> String {
        format!("{}/pulls/{number}", self.repo)
    }

    fn reviews(&self, number: u64) -> Result<Vec<Value>, String> {
        self.api
            .list(&format!("{}/reviews?limit=100", self.path(number)))
    }

    fn pr(&self, raw: &Value) -> Result<Value, String> {
        let draft = is_draft(raw);
        let own_branch = str_of(&raw["head"]["repo"]["full_name"])
            .eq_ignore_ascii_case(&self.api.repo.repository);
        let state = match str_of(&raw["state"]) {
            _ if raw["merged"] == true => "merged",
            "closed" => "closed",
            _ if draft => "draft",
            _ => "open",
        };
        let mergeable = raw["mergeable"].as_bool();
        let mut pr = json!({
            "source": self.api.repo.to_pr_source_json(own_branch),
            "number": required_number(&raw["number"])?,
            "title": str_of(&raw["title"]),
            "url": str_of(&raw["html_url"]),
            "baseBranch": str_of(&raw["base"]["ref"]),
            "updatedAt": str_of(&raw["updated_at"]),
            "isDraft": draft,
            "state": state,
            "headSha": str_of(&raw["head"]["sha"]),
            "viewerDidAuthor": self
                .api
                .viewer()
                .is_some_and(|viewer| str_of(&raw["user"]["login"]) == viewer),
            "mergeable": match mergeable {
                Some(true) => "MERGEABLE",
                Some(false) => "CONFLICTING",
                None => "UNKNOWN",
            },
            // Knowing of no conflict does not prove that approvals and checks passed.
            "mergeStateStatus": if draft {
                "DRAFT"
            } else if mergeable == Some(false) {
                "DIRTY"
            } else {
                "UNKNOWN"
            },
        });
        if let Some(cross) = cross_repository(raw) {
            pr["isCrossRepository"] = json!(cross);
        }
        Ok(pr)
    }

    /// The host keeps listing a reviewer as requested after they review, so the
    /// viewer's own review rows decide. A failed read keeps the host's answer.
    fn still_requested(&self, pull: &Value, viewer: &str) -> bool {
        let number = num(&pull["number"]);
        let reviews = self.reviews(number).unwrap_or_default();
        requested_reviewers(pull, &reviews)
            .iter()
            .any(|reviewer| reviewer["login"] == viewer)
    }

    fn commit_checks(&self, pull: &Value) -> Result<Vec<Value>, String> {
        let sha = assert_head(str_of(&pull["head"]["sha"]), None)?;
        let mut statuses = self.api.list(&format!(
            "{}/statuses/{}?limit=100",
            self.repo,
            url_encode(sha)
        ))?;
        statuses.sort_by_key(|status| std::cmp::Reverse(num(&status["id"])));
        let mut seen = BTreeSet::new();
        Ok(statuses
            .iter()
            .filter(|status| seen.insert(str_of(&status["context"])))
            .map(|status| {
                normalized_check(
                    str_of(&status["context"]),
                    str_of(&status["status"]),
                    status["target_url"].as_str(),
                )
            })
            .collect())
    }

    /// Reactions of the newest comments, set on each one that could be read.
    fn add_comment_reactions(&self, comments: &mut [Value]) {
        let skipped = comments.len().saturating_sub(COMMENT_REACTION_LIMIT);
        let newest = &mut comments[skipped..];
        let found = read_each(newest, |comment| {
            self.api.list(&format!(
                "{}/issues/comments/{}/reactions",
                self.repo,
                url_encode(str_of(&comment["id"]))
            ))
        });
        for (comment, found) in newest.iter_mut().zip(found) {
            if let Ok(found) = found {
                comment["reactions"] = json!(reactions(&found, self.api.viewer()));
            }
        }
    }

    /// The repository's labels, and whether the host has more than were read.
    fn repository_labels(&self) -> Result<(Vec<Value>, bool), String> {
        let mut found = Vec::new();
        // Hosts clamp `limit`: the first page shows the real size.
        let mut size = 0;
        for page in 1.. {
            let batch = self.api.get(&format!(
                "{}/labels?limit={LABEL_PAGE}&page={page}",
                self.repo
            ))?;
            let batch = rows(&batch);
            if page > LABEL_PAGES {
                return Ok((found, !batch.is_empty()));
            }
            found.extend_from_slice(batch);
            if size == 0 {
                size = batch.len();
            }
            if batch.is_empty() || batch.len() < size {
                break;
            }
        }
        Ok((found, false))
    }
}

impl ReviewAdapter for Gitea<'_> {
    fn list(&self, state: &str, branch: Option<&str>) -> Result<Vec<Value>, String> {
        // Merged and closed-unmerged requests are both "closed" to the host.
        let filter = if state == "merged" { "closed" } else { state };
        let pulls: Vec<Value> = self
            .api
            .list(&format!(
                "{}/pulls?state={filter}&sort=recentupdate&limit=100",
                self.repo
            ))?
            .into_iter()
            .filter(|pull| branch.is_none_or(|branch| pull["head"]["ref"] == branch))
            .filter(|pull| match state {
                "merged" => pull["merged"] == true,
                "closed" => pull["merged"] != true,
                _ => true,
            })
            .collect();
        let viewer = self
            .api
            .viewer()
            .filter(|_| !matches!(state, "merged" | "closed"));
        let requested = read_each(&pulls, |pull| {
            viewer.is_some_and(|viewer| {
                rows(&pull["requested_reviewers"])
                    .iter()
                    .any(|user| user["login"] == viewer)
                    && self.still_requested(pull, viewer)
            })
        });
        pulls
            .iter()
            .zip(requested)
            .map(|(pull, requested)| {
                let mut summary = json!({
                    "pr": self.pr(pull)?,
                    "headBranch": str_of(&pull["head"]["ref"]),
                    "author": author(&pull["user"]),
                    "additions": num(&pull["additions"]),
                    "deletions": num(&pull["deletions"]),
                    "repository": self.api.repo.repository,
                    "reviewRequested": requested,
                });
                if pull["labels"].is_array() {
                    summary["labels"] = json!(labels(&pull["labels"]));
                }
                Ok(summary)
            })
            .collect()
    }

    fn details(&self, number: u64) -> Result<Value, String> {
        let issue = format!("{}/issues/{number}", self.repo);
        let pull = self.api.get(&self.path(number))?;
        let (comments, commits, reviews, checks, events, issue_reactions) =
            std::thread::scope(|scope| {
                let comments =
                    scope.spawn(|| self.api.list(&format!("{issue}/comments?limit=100")));
                let commits = scope.spawn(|| {
                    self.api
                        .list(&format!("{}/commits?limit=100", self.path(number)))
                });
                let reviews = scope.spawn(|| self.reviews(number));
                let checks = scope.spawn(|| self.commit_checks(&pull));
                // Optional: a failed read leaves the field absent.
                let events = scope.spawn(|| self.api.list(&format!("{issue}/timeline?limit=100")));
                let reactions =
                    scope.spawn(|| self.api.list(&format!("{issue}/reactions?limit=100")));
                (
                    joined(comments),
                    joined(commits),
                    joined(reviews),
                    joined(checks),
                    joined(events),
                    joined(reactions),
                )
            });
        let (raw_comments, commits, raw_reviews, checks) = (comments?, commits?, reviews?, checks?);
        let mut comments: Vec<Value> = raw_comments.iter().map(comment).collect();
        self.add_comment_reactions(&mut comments);

        let mut pr = self.pr(&pull)?;
        if let Some(status) = checks_status(&checks) {
            pr["checksStatus"] = json!(status);
        }
        if changes_requested(&raw_reviews) {
            pr["reviewDecision"] = json!("CHANGES_REQUESTED");
            pr["mergeStateStatus"] = json!("BLOCKED");
        }
        let writer = author(&pull["user"]);
        let at = |key: &str| pull[key].as_str().filter(|at| !at.is_empty());
        let mut details = json!({
            "source": pr["source"],
            "number": pr["number"],
            "title": pr["title"],
            "body": str_of(&pull["body"]),
            "author": writer,
            "baseBranch": pr["baseBranch"],
            "headBranch": str_of(&pull["head"]["ref"]),
            "additions": num(&pull["additions"]),
            "deletions": num(&pull["deletions"]),
            "changedFiles": num(&pull["changed_files"]),
            "createdAt": str_of(&pull["created_at"]),
            "mergedAt": at("merged_at"),
            "closedAt": at("closed_at"),
            "commits": commits
                .iter()
                .map(|commit| {
                    let oid = str_of(&commit["sha"]);
                    let message = str_of(&commit["commit"]["message"]);
                    json!({
                        "oid": oid,
                        "abbreviatedOid": oid.get(..7).unwrap_or(oid),
                        "messageHeadline": message.split('\n').next().unwrap_or_default(),
                        "messageBody": message,
                        "authoredDate": str_of(&commit["commit"]["author"]["date"]),
                        "author": author(&commit["author"]),
                        "url": str_of(&commit["html_url"]),
                    })
                })
                .collect::<Vec<_>>(),
            "comments": comments,
            "reviews": raw_reviews
                .iter()
                .filter(|review| review["state"] != REQUEST_ROW)
                .map(review_summary)
                .collect::<Vec<_>>(),
            "checks": checks,
            "labels": labels(&pull["labels"]),
            "requestedReviewers": requested_reviewers(&pull, &raw_reviews),
        });
        // The feed has no opening row; merge and close rows come from it.
        if let Ok(events) = events {
            let mut rows =
                lifecycle_events(str_of(&pull["created_at"]), Some(&writer), "", None, "");
            rows.extend(events.iter().filter_map(timeline_event));
            details["timeline"] = json!(rows);
        }
        if let Ok(found) = issue_reactions {
            details["reactions"] = json!(reactions(&found, self.api.viewer()));
        }
        Ok(json!({ "pr": pr, "details": details }))
    }

    fn files(&self, number: u64) -> Result<Vec<Value>, String> {
        Ok(self
            .api
            .list(&format!("{}/files?limit=100", self.path(number)))?
            .iter()
            .map(|file| {
                json!({
                    "path": str_of(&file["filename"]),
                    "additions": num(&file["additions"]),
                    "deletions": num(&file["deletions"]),
                })
            })
            .collect())
    }

    fn diff(&self, number: u64) -> Result<String, String> {
        self.api.text(&format!("{}.diff", self.path(number)))
    }

    fn checks(&self, number: u64) -> Result<Vec<Value>, String> {
        let pull = self.api.get(&self.path(number))?;
        self.commit_checks(&pull)
    }

    fn threads(&self, number: u64) -> Result<Vec<Value>, String> {
        let commented: Vec<Value> = self
            .reviews(number)?
            .into_iter()
            .filter(|review| num(&review["comments_count"]) > 0)
            .collect();
        let groups = read_each(&commented, |review| {
            self.api.list(&format!(
                "{}/reviews/{}/comments?limit=100",
                self.path(number),
                num(&review["id"])
            ))
        });
        let mut threads = Vec::new();
        for group in groups {
            for raw in group? {
                // `position` anchors on the new side, `original_position` on
                // the old one.
                let (new, old) = (num(&raw["position"]), num(&raw["original_position"]));
                let mut thread = json!({
                    "id": id_of(&raw["id"]),
                    "isResolved": raw["resolver"]["id"].as_u64().is_some_and(|id| id > 0),
                    "isOutdated": new == 0 && old == 0,
                    "path": str_of(&raw["path"]),
                    "comments": [comment(&raw)],
                });
                if new > 0 {
                    thread["line"] = json!(new);
                    thread["side"] = json!("RIGHT");
                } else if old > 0 {
                    thread["line"] = json!(old);
                    thread["side"] = json!("LEFT");
                }
                threads.push(thread);
            }
        }
        Ok(threads)
    }

    fn create(
        &self,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        draft: bool,
    ) -> Result<Value, String> {
        // Drafts are a work-in-progress title prefix on these hosts.
        let title = if draft && wip_prefix(title).is_none() {
            format!("WIP: {title}")
        } else {
            title.to_owned()
        };
        let created = self.api.send(
            "POST",
            &format!("{}/pulls", self.repo),
            &json!({ "head": branch, "base": base_branch, "title": title, "body": body }),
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
        for (key, value) in [("title", title), ("body", body), ("base", base_branch)] {
            if let Some(value) = value {
                changes.insert(key.to_owned(), json!(value));
            }
        }
        self.api
            .send("PATCH", &self.path(number), &Value::Object(changes))?;
        Ok(())
    }

    fn comment(&self, number: u64, body: &str) -> Result<Value, String> {
        let path = format!("{}/issues/{number}/comments", self.repo);
        let created = self.api.send("POST", &path, &json!({ "body": body }))?;
        Ok(comment(&created))
    }

    fn edit_comment(&self, _: u64, comment_id: &str, body: &str, _: &str) -> Result<(), String> {
        let path = format!("{}/issues/comments/{}", self.repo, url_encode(comment_id));
        self.api.send("PATCH", &path, &json!({ "body": body }))?;
        Ok(())
    }

    fn review(&self, number: u64, decision: &str, body: &str) -> Result<(), String> {
        let path = self.path(number);
        let pull = self.api.get(&path)?;
        let commit = assert_head(str_of(&pull["head"]["sha"]), None)?;
        self.api.send(
            "POST",
            &format!("{path}/reviews"),
            &json!({ "event": review_event(decision), "body": body, "commit_id": commit }),
        )?;
        Ok(())
    }

    fn merge(&self, number: u64, method: &str, expected_head: Option<&str>) -> Result<(), String> {
        let path = self.path(number);
        let pull = self.api.get(&path)?;
        let head = assert_head(str_of(&pull["head"]["sha"]), expected_head)?;
        self.api.send(
            "POST",
            &format!("{path}/merge"),
            &json!({
                "do": method,
                "head_commit_id": head,
                "force_merge": false,
                "delete_branch_after_merge": false,
            }),
        )?;
        Ok(())
    }

    fn set_state(&self, number: u64, state: &str) -> Result<(), String> {
        let path = self.path(number);
        if matches!(state, "closed" | "open") {
            self.api.send("PATCH", &path, &json!({ "state": state }))?;
            return Ok(());
        }
        let pull = self.api.get(&path)?;
        // Already as asked: a second prefix, or a cut title, would be wrong.
        if is_draft(&pull) == (state == "draft") {
            return Ok(());
        }
        let title = str_of(&pull["title"]);
        let title = if state == "ready" {
            without_draft_prefix(title).to_owned()
        } else {
            format!("WIP: {title}")
        };
        self.api.send("PATCH", &path, &json!({ "title": title }))?;
        Ok(())
    }

    fn update_branch(&self, number: u64, rebase: bool) -> Result<(), String> {
        let style = if rebase { "rebase" } else { "merge" };
        self.api.act(
            "POST",
            &format!("{}/update?style={style}", self.path(number)),
        )?;
        Ok(())
    }

    fn label_candidates(&self) -> Result<Value, String> {
        let (found, truncated) = self.repository_labels()?;
        let found: Vec<Value> = found.iter().filter_map(label_from).collect();
        Ok(json!({ "labels": found, "truncated": truncated }))
    }

    fn set_labels(&self, number: u64, add: &[String], remove: &[String]) -> Result<(), String> {
        // The host addresses labels by id. The pull request's own labels also
        // cover organization labels.
        let mut ids = HashMap::new();
        let mut learn = |labels: &[Value]| {
            for label in labels {
                let (name, id) = (str_of(&label["name"]), num(&label["id"]));
                if !name.is_empty() && id > 0 {
                    ids.insert(name.to_owned(), id);
                }
            }
        };
        learn(rows(&self.api.get(&self.path(number))?["labels"]));
        let own: BTreeSet<String> = ids.keys().cloned().collect();
        if add.iter().chain(remove).any(|name| !own.contains(name)) {
            let (found, _) = self.repository_labels()?;
            for label in &found {
                let (name, id) = (str_of(&label["name"]), num(&label["id"]));
                if !name.is_empty() && id > 0 {
                    ids.insert(name.to_owned(), id);
                }
            }
        }
        let resolve = |names: &[String]| {
            names
                .iter()
                .map(|name| {
                    ids.get(name)
                        .copied()
                        .ok_or_else(|| LABEL_UNKNOWN.to_owned())
                })
                .collect::<Result<Vec<_>, _>>()
        };
        // Every name resolves before the first write.
        let (added, removed) = (resolve(add)?, resolve(remove)?);
        let path = format!("{}/issues/{number}/labels", self.repo);
        if !added.is_empty() {
            self.api.send("POST", &path, &json!({ "labels": added }))?;
        }
        for id in removed {
            self.api.act("DELETE", &format!("{path}/{id}"))?;
        }
        Ok(())
    }

    fn reviewer_candidates(&self, number: u64, query: Option<&str>) -> Result<Value, String> {
        let pull = self.api.get(&self.path(number))?;
        let users = self.api.list(&format!("{}/reviewers", self.repo))?;
        // Only organization repositories have teams.
        let teams = self
            .api
            .list(&format!("{}/teams", self.repo))
            .unwrap_or_default();
        // The host refuses a review request to the author.
        let poster = str_of(&pull["user"]["login"]);
        let needle = query.map(str::to_lowercase);
        let matches: Vec<Value> = users
            .iter()
            .filter_map(reviewer)
            .chain(teams.iter().filter_map(team_reviewer))
            .filter(|candidate| candidate["team"] == true || candidate["login"] != poster)
            .filter(|candidate| {
                needle.as_ref().is_none_or(|needle| {
                    ["login", "name"]
                        .iter()
                        .any(|key| str_of(&candidate[*key]).to_lowercase().contains(needle))
                })
            })
            .collect();
        Ok(json!({
            "truncated": matches.len() > REVIEWER_CANDIDATES,
            "reviewers": matches.into_iter().take(REVIEWER_CANDIDATES).collect::<Vec<_>>(),
        }))
    }

    fn request_reviewers(
        &self,
        number: u64,
        add: &[Value],
        remove: &[Value],
    ) -> Result<(), String> {
        let path = format!("{}/requested_reviewers", self.path(number));
        for (method, reviewers) in [("POST", add), ("DELETE", remove)] {
            if !reviewers.is_empty() {
                self.api.send(method, &path, &reviewer_body(reviewers))?;
            }
        }
        Ok(())
    }

    fn commit_diff(&self, _: u64, commit: &str) -> Result<String, String> {
        self.api.text(&format!(
            "{}/git/commits/{}.diff",
            self.repo,
            url_encode(commit)
        ))
    }

    fn react(
        &self,
        number: u64,
        subject: Option<&str>,
        content: &str,
        reacted: bool,
    ) -> Result<(), String> {
        let path = match subject {
            None => format!("{}/issues/{number}/reactions", self.repo),
            Some(id) => format!("{}/issues/comments/{}/reactions", self.repo, url_encode(id)),
        };
        // Removal takes only the viewer's own reaction of this name.
        let method = if reacted { "POST" } else { "DELETE" };
        self.api
            .send(method, &path, &json!({ "content": content }))?;
        Ok(())
    }

    fn submit_draft(&self, number: u64, draft: &ReviewDraft) -> Result<(), String> {
        // The host folds an unfinished review's comments into the next one
        // submitted, which would publish comments this draft never showed.
        let viewer = self.api.viewer();
        let unfinished = self.reviews(number)?.iter().any(|review| {
            review["state"] == "PENDING"
                && num(&review["comments_count"]) > 0
                && viewer.is_none_or(|viewer| review["user"]["login"] == viewer)
        });
        if unfinished {
            return Err(REVIEW_DRAFT_EXISTS.to_owned());
        }
        // A range anchors on its last line.
        let comments: Vec<Value> = draft
            .comments
            .iter()
            .map(|c| {
                let mut comment = json!({ "path": c["path"], "body": c["body"] });
                let side = if c["side"] == "LEFT" {
                    "old_position"
                } else {
                    "new_position"
                };
                comment[side] = c["line"].clone();
                comment
            })
            .collect();
        self.api.send(
            "POST",
            &format!("{}/reviews", self.path(number)),
            &json!({
                "commit_id": draft.head_sha,
                "event": review_event(draft.decision),
                "body": draft.body,
                "comments": comments,
            }),
        )?;
        Ok(())
    }
}
