//! GitCafe's API.

use uuid::Uuid;

use super::review::*;
use super::*;
use crate::native_supervisor::forges_bitbucket_azure::normalized_check;

mod metadata;
mod writes;

use metadata::*;

pub(super) struct GitCafe<'a> {
    api: Api<'a>,
    repo: String,
}

fn comment(raw: &Value) -> Value {
    json!({
        "id": str_of(&raw["id"]),
        "author": author(&raw["author"]),
        "body": str_of(&raw["body"]),
        "createdAt": str_of(&raw["createdAt"]),
    })
}

fn contexts(status: &Value) -> Vec<Value> {
    rows(&status["checks"]["contexts"])
        .iter()
        .map(|context| {
            normalized_check(
                str_of(&context["context"]),
                str_of(&context["state"]),
                context["url"].as_str(),
            )
        })
        .collect()
}

/// A comment or thread that is still shown.
fn visible(comment: &Value) -> bool {
    comment["deletedAt"].is_null() && comment["hiddenAt"].is_null()
}

fn threads_of(comments: &[Value]) -> Vec<Value> {
    let mut groups: Vec<(&str, Vec<&Value>)> = Vec::new();
    for comment in comments.iter().filter(|c| visible(c)) {
        let thread = comment["threadId"].as_str().filter(|id| !id.is_empty());
        let key = thread.unwrap_or_else(|| str_of(&comment["id"]));
        match groups.iter_mut().find(|(id, _)| *id == key) {
            Some((_, group)) => group.push(comment),
            None => groups.push((key, vec![comment])),
        }
    }
    groups
        .into_iter()
        .map(|(id, group)| {
            let root = group.iter().find(|c| c["id"] == id).unwrap_or(&group[0]);
            let mut thread = json!({
                "id": id,
                "isResolved": !str_of(&root["resolvedAt"]).is_empty(),
                "isOutdated": false,
                "comments": group.iter().map(|c| comment(c)).collect::<Vec<_>>(),
            });
            put_text(&mut thread, "path", str_of(&root["path"]));
            let line = num(&root["line"]);
            if line > 0 {
                thread["line"] = json!(line);
                // Any other side is left to the client's default.
                match str_of(&root["side"]) {
                    "left" => thread["side"] = json!("LEFT"),
                    "right" => thread["side"] = json!("RIGHT"),
                    _ => {}
                }
            }
            thread
        })
        .collect()
}

/// The capabilities for this pull request: the host says what the viewer may
/// do with it. A capability that is off is left out, as the wire schema asks.
fn narrowed(mut source: Value, pull: &Value, merge: &Value) -> Value {
    let permission = &pull["capabilities"];
    let may_edit = permission["edit"] == true;
    let may_review = permission["review"] != false;
    if let Some(capabilities) = source["capabilities"].as_object_mut() {
        // Label and draft changes need content write, which `edit` reports;
        // reviewer requests and draft reviews need review write.
        for (name, allowed) in [
            ("labels", may_edit),
            ("convertToDraft", may_edit),
            ("reviewRequests", may_review),
            ("reviewDrafts", may_review),
        ] {
            if !allowed {
                capabilities.remove(name);
            }
        }
        let methods: Vec<Value> = rows(&capabilities["mergeMethods"])
            .iter()
            .filter(|method| {
                permission["merge"] != false && rows(&merge["strategies"]).contains(method)
            })
            .cloned()
            .collect();
        capabilities.insert("mergeMethods".to_owned(), Value::Array(methods));
        capabilities.insert("edit".to_owned(), json!(may_edit));
        if !may_review {
            capabilities.insert("reviewDecisions".to_owned(), json!([]));
        }
    }
    source
}

impl<'a> GitCafe<'a> {
    pub(super) fn new(api: Api<'a>) -> Self {
        let repo = format!("repos/{}", encode_path(&api.repo.repository));
        Self { api, repo }
    }

    fn pulls(&self) -> String {
        format!("{}/pulls/", self.repo)
    }

    fn path(&self, number: u64) -> String {
        format!("{}/pulls/{number}", self.repo)
    }

    fn items(&self, path: &str) -> Result<Vec<Value>, String> {
        self.api
            .service
            .http_list(self.api.repo, &self.api.url(path), Some("items"))
    }

    fn status(&self, number: u64) -> Result<Value, String> {
        self.api.get(&format!("{}/status", self.path(number)))
    }

    fn comments(&self, number: u64) -> Result<Vec<Value>, String> {
        self.items(&format!("{}/comments/?limit=100", self.path(number)))
    }

    fn pr(&self, raw: &Value) -> Result<Value, String> {
        let draft = raw["draft"] == true;
        let number = required_number(&raw["number"])?;
        let state = match str_of(&raw["state"]) {
            "merged" => "merged",
            "closed" => "closed",
            _ if draft => "draft",
            _ => "open",
        };
        let mut pr = json!({
            "source": self.api.repo.to_pr_source_json(raw["isCrossFork"] == false),
            "number": number,
            "title": str_of(&raw["title"]),
            "url": format!(
                "{}/{}/pull/{number}",
                self.api.repo.host,
                encode_path(&self.api.repo.repository)
            ),
            "baseBranch": str_of(&raw["targetBranch"]),
            "isDraft": draft,
            "state": state,
            "headSha": str_of(&raw["headOid"]),
            "updatedAt": str_of(&raw["updatedAt"]),
            "viewerDidAuthor": self
                .api
                .viewer()
                .is_some_and(|viewer| author(&raw["author"])["login"] == viewer),
            "mergeable": "UNKNOWN",
            "mergeStateStatus": if draft { "DRAFT" } else { "UNKNOWN" },
        });
        if let Some(cross) = raw["isCrossFork"].as_bool() {
            pr["isCrossRepository"] = json!(cross);
        }
        Ok(pr)
    }

    fn files_of(&self, number: u64) -> Result<Vec<Value>, String> {
        Ok(self
            .items(&format!("{}/changes?limit=100", self.path(number)))?
            .iter()
            .map(|file| {
                json!({
                    "path": str_of(&file["path"]),
                    "additions": num(&file["additions"]),
                    "deletions": num(&file["deletions"]),
                })
            })
            .collect())
    }
}

impl ReviewAdapter for GitCafe<'_> {
    fn list(&self, state: &str, branch: Option<&str>) -> Result<Vec<Value>, String> {
        // The host's "closed" state already excludes merged reviews.
        let mut path = format!("{}?limit=100", self.pulls());
        if state != "all" {
            path.push_str(&format!("&state={state}"));
        }
        let viewer = self.api.viewer();
        self.items(&path)?
            .iter()
            .filter(|pull| branch.is_none_or(|branch| pull["sourceBranch"] == branch))
            .map(|pull| {
                let requested = viewer.is_some_and(|viewer| {
                    rows(&pull["reviewers"])
                        .iter()
                        .any(|user| author(user)["login"] == viewer)
                });
                Ok(json!({
                    "pr": self.pr(pull)?,
                    "headBranch": str_of(&pull["sourceBranch"]),
                    "author": author(&pull["author"]),
                    "additions": 0,
                    "deletions": 0,
                    "repository": self.api.repo.repository,
                    "reviewRequested": requested,
                    "labels": labels(&pull["labels"]),
                }))
            })
            .collect()
    }

    fn details(&self, number: u64) -> Result<Value, String> {
        let path = self.path(number);
        let (pull, status, commits, comments, reviews, files, metadata) =
            std::thread::scope(|scope| {
                let pull = scope.spawn(|| self.api.get(&path));
                let status = scope.spawn(|| self.status(number));
                let commits = scope.spawn(|| self.items(&format!("{path}/commits?limit=100")));
                let comments = scope.spawn(|| self.comments(number));
                let reviews = scope.spawn(|| self.items(&format!("{path}/reviews?limit=100")));
                let files = scope.spawn(|| self.files_of(number));
                let metadata = scope.spawn(|| writes::read_metadata(self, number));
                (
                    joined(pull),
                    joined(status),
                    joined(commits),
                    joined(comments),
                    joined(reviews),
                    joined(files),
                    joined(metadata),
                )
            });
        let (pull, status, commits, comments, reviews, files) =
            (pull?, status?, commits?, comments?, reviews?, files?);
        let merge = &status["merge"];
        let verdict = str_of(&merge["verdict"]["kind"]);
        let conflicting = merge["conflicts"] == "conflicting";

        let mut pr = self.pr(&pull)?;
        pr["source"] = narrowed(pr["source"].take(), &pull, merge);
        let checks = contexts(&status);
        if let Some(status) = checks_status(&checks) {
            pr["checksStatus"] = json!(status);
        }
        pr["mergeable"] = json!(if conflicting {
            "CONFLICTING"
        } else if verdict == "mergeable" {
            "MERGEABLE"
        } else {
            "UNKNOWN"
        });
        pr["mergeStateStatus"] = json!(match verdict {
            _ if pr["isDraft"] == true => "DRAFT",
            _ if conflicting => "DIRTY",
            "blocked" => "BLOCKED",
            "mergeable" => "CLEAN",
            _ => "UNKNOWN",
        });
        if rows(&merge["reasons"])
            .iter()
            .any(|reason| reason == "changes-requested")
        {
            pr["reviewDecision"] = json!("CHANGES_REQUESTED");
        }
        let reviews: Vec<Value> = reviews
            .iter()
            .map(|review| {
                let state = match str_of(&review["verdict"]) {
                    _ if !str_of(&review["dismissedAt"]).is_empty() => "DISMISSED",
                    "approve" => "APPROVED",
                    "request_changes" => "CHANGES_REQUESTED",
                    _ => "COMMENTED",
                };
                json!({
                    "id": str_of(&review["id"]),
                    "author": author(&review["author"]),
                    "body": str_of(&review["body"]),
                    "submittedAt": str_of(&review["createdAt"]),
                    "state": state,
                })
            })
            .collect();
        let conversation: Vec<Value> = comments
            .iter()
            .filter(|c| {
                let thread = str_of(&c["threadId"]);
                str_of(&c["path"]).is_empty()
                    && visible(c)
                    && (thread.is_empty() || c["id"] == thread)
            })
            .map(|raw| {
                let mut comment = comment(raw);
                if let Some(reactions) = &metadata.reactions {
                    comment["reactions"] = json!(reactions_of(reactions, str_of(&raw["id"])));
                }
                comment
            })
            .collect();
        let writer = author(&pull["author"]);
        let total = |key: &str| files.iter().map(|file| num(&file[key])).sum::<u64>();
        let at = |key: &str| pull[key].as_str().filter(|at| !at.is_empty());
        let mut details = json!({
            "source": pr["source"],
            "number": pr["number"],
            "title": pr["title"],
            "body": str_of(&pull["description"]),
            "author": writer,
            "baseBranch": pr["baseBranch"],
            "headBranch": str_of(&pull["sourceBranch"]),
            "additions": total("additions"),
            "deletions": total("deletions"),
            "changedFiles": files.len(),
            "createdAt": str_of(&pull["createdAt"]),
            "mergedAt": at("mergedAt"),
            "closedAt": at("closedAt"),
            "commits": commits
                .iter()
                .map(|commit| {
                    let oid = str_of(&commit["oid"]);
                    json!({
                        "oid": oid,
                        "abbreviatedOid": oid.get(..7).unwrap_or(oid),
                        "messageHeadline": str_of(&commit["summary"]),
                        "messageBody": str_of(&commit["message"]),
                        "authoredDate": iso_from_ms(u128::from(num(&commit["time"])) * 1000),
                        "author": { "login": str_of(&commit["author"]["name"]) },
                    })
                })
                .collect::<Vec<_>>(),
            "comments": conversation,
            "reviews": reviews,
            "checks": checks,
            // The host has no event feed; these timestamps are the timeline.
            "timeline": lifecycle_events(
                str_of(&pull["createdAt"]),
                Some(&writer),
                str_of(&pull["mergedAt"]),
                None,
                str_of(&pull["closedAt"]),
            ),
        });
        if let Some(labels) = metadata.labels {
            details["labels"] = json!(labels);
        }
        if let Some(reviewers) = metadata.requested_reviewers {
            details["requestedReviewers"] = json!(reviewers);
        }
        if let Some(reactions) = &metadata.reactions {
            details["reactions"] = json!(reactions_of(reactions, ""));
        }
        Ok(json!({ "pr": pr, "details": details }))
    }

    fn files(&self, number: u64) -> Result<Vec<Value>, String> {
        self.files_of(number)
    }

    fn diff(&self, number: u64) -> Result<String, String> {
        let mut patches = String::new();
        for file in self.files_of(number)? {
            let path = str_of(&file["path"]);
            let read = self.api.get(&format!(
                "{}/diff-file?path={}",
                self.path(number),
                url_encode(path)
            ))?;
            patches.push_str(&file_patch(&read["file"], path)?);
        }
        Ok(patches)
    }

    fn checks(&self, number: u64) -> Result<Vec<Value>, String> {
        Ok(contexts(&self.status(number)?))
    }

    fn threads(&self, number: u64) -> Result<Vec<Value>, String> {
        Ok(threads_of(&self.comments(number)?))
    }

    fn create(
        &self,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        draft: bool,
    ) -> Result<Value, String> {
        let repository = self.api.get(&format!("{}/", self.repo))?;
        let created = self.api.send(
            "POST",
            &self.pulls(),
            &json!({
                "repo": required_str(&repository["id"])?,
                "source": branch,
                "target": base_branch,
                "title": title,
                "description": body,
                "submissionKey": Uuid::new_v4().to_string(),
            }),
        )?;
        if !draft {
            return self.pr(&created);
        }
        let number = num(&created["number"]);
        required_number(&created["number"])
            .and_then(|number| {
                self.api.send(
                    "POST",
                    &format!("{}/draft", self.path(number)),
                    &json!({ "expectedVersion": num(&created["version"]) }),
                )
            })
            .and_then(|drafted| self.pr(&drafted))
            .map_err(|_| {
                format!(
                    "Pull request #{number} was created, but marking it as draft failed. Refresh before changing its state."
                )
            })
    }

    fn edit(
        &self,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
        base_branch: Option<&str>,
    ) -> Result<(), String> {
        let pull = self.api.get(&self.path(number))?;
        let mut changes = json!({ "expectedVersion": num(&pull["version"]) });
        for (key, value) in [
            ("title", title),
            ("description", body),
            ("targetBranch", base_branch),
        ] {
            if let Some(value) = value {
                changes[key] = json!(value);
            }
        }
        self.api.send("PATCH", &self.path(number), &changes)?;
        Ok(())
    }

    fn comment(&self, number: u64, body: &str) -> Result<Value, String> {
        let path = format!("{}/comments/", self.path(number));
        let created = self.api.send("POST", &path, &json!({ "body": body }))?;
        Ok(comment(&created))
    }

    fn edit_comment(
        &self,
        number: u64,
        comment_id: &str,
        body: &str,
        expected_body: &str,
    ) -> Result<(), String> {
        let path = format!("{}/comments/{}", self.path(number), url_encode(comment_id));
        let current = self.api.get(&format!("{path}/detail"))?;
        if current["body"] != expected_body {
            return Err(
                "This comment changed while you were editing it. Refresh before saving.".to_owned(),
            );
        }
        let version = current["version"]
            .as_u64()
            .ok_or_else(|| http::RESPONSE_INVALID.to_owned())?;
        self.api.send(
            "PATCH",
            &path,
            &json!({ "body": body, "expectedVersion": version }),
        )?;
        Ok(())
    }

    fn review(&self, number: u64, decision: &str, body: &str) -> Result<(), String> {
        let path = self.path(number);
        let pull = self.api.get(&path)?;
        self.api.send(
            "POST",
            &format!("{path}/reviews"),
            &json!({
                "verdict": verdict(decision),
                "body": body,
                "commitOid": assert_head(str_of(&pull["headOid"]), None)?,
                "expectedVersion": num(&pull["version"]),
                "requestId": Uuid::new_v4().to_string(),
            }),
        )?;
        Ok(())
    }

    fn merge(&self, number: u64, method: &str, expected_head: Option<&str>) -> Result<(), String> {
        let path = self.path(number);
        let pull = self.api.get(&path)?;
        let status = self.status(number)?;
        // An accepted merge is queued, not done: callers read the state again.
        let result = self.api.send(
            "POST",
            &format!("{path}/merge"),
            &json!({
                "requestId": Uuid::new_v4().to_string(),
                "expectedVersion": num(&pull["version"]),
                "headOid": assert_head(str_of(&pull["headOid"]), expected_head)?,
                "baseOid": assert_head(str_of(&status["baseOid"]), None)?,
                "strategy": method,
            }),
        )?;
        if result["state"] == "failed" {
            return Err(
                "The source host rejected the merge. Refresh the pull request before retrying."
                    .to_owned(),
            );
        }
        Ok(())
    }

    fn set_state(&self, number: u64, state: &str) -> Result<(), String> {
        let path = self.path(number);
        let pull = self.api.get(&path)?;
        let action = match state {
            "open" => "reopen",
            "closed" => "close",
            other => other,
        };
        self.api.send(
            "POST",
            &format!("{path}/{action}"),
            &json!({ "expectedVersion": num(&pull["version"]) }),
        )?;
        Ok(())
    }

    fn update_branch(&self, _: u64, _: bool) -> Result<(), String> {
        Err(unsupported(self.api.repo))
    }

    fn label_candidates(&self) -> Result<Value, String> {
        writes::label_candidates(self)
    }

    fn set_labels(&self, number: u64, add: &[String], remove: &[String]) -> Result<(), String> {
        writes::set_labels(self, number, add, remove)
    }

    fn reviewer_candidates(&self, number: u64, query: Option<&str>) -> Result<Value, String> {
        writes::reviewer_candidates(self, number, query)
    }

    fn request_reviewers(
        &self,
        number: u64,
        add: &[Value],
        remove: &[Value],
    ) -> Result<(), String> {
        writes::request_reviewers(self, number, add, remove)
    }

    fn commit_diff(&self, number: u64, commit: &str) -> Result<String, String> {
        writes::commit_diff(self, number, commit)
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
