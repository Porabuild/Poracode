//! Native forge & GitHub CLI service (`ForgeService`) for `poracode-hostd`.
//!
//! Replaces the Node supervisor's `ForgeReviewService` and `GitHubService`
//! RPCs with direct `gh` CLI execution and bounded HTTPS (`ureq` +
//! `poracode_forge_http::tls_config()`) for GitHub, GitLab, Forgejo/Gitea,
//! Bitbucket, Azure DevOps, and GitCafe.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use poracode_forge_http::tls_config;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::events::EventBus;

const MAX_DIFF_BYTES: usize = 50 * 1024 * 1024;
const MAX_HTTP_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const HTTP_TIMEOUT_SECS: u64 = 30;
const DEFAULT_RUN_LOG_MAX_CHARS: usize = 40_000;
const MAX_RUN_LOG_CHARS: usize = 200_000;
const POLL_BACKOFF_BASE_SECS: u64 = 30;
const POLL_BACKOFF_MAX_SECS: u64 = 300;

const ALL_HANDLED_METHODS: &[&str] = &[
    "ghCheckAvailable",
    "ghListAccounts",
    "ghListRepos",
    "ghCreatePr",
    "ghGetPrForBranch",
    "ghPollPullRequests",
    "ghListPrs",
    "ghListPullRequests",
    "ghListWorkflows",
    "ghListWorkflowRuns",
    "ghGetWorkflowDefinition",
    "ghGetWorkflowRun",
    "ghGetWorkflowRunLog",
    "ghDispatchWorkflow",
    "ghRerunWorkflowRun",
    "ghCancelWorkflowRun",
    "ghDeleteWorkflowRun",
    "ghMergePr",
    "ghMergePrAtHead",
    "ghClosePr",
    "ghReopenPr",
    "ghMarkPrReady",
    "ghUpdatePrBranch",
    "ghGetPrChecks",
    "ghGetPrFiles",
    "ghGetPrDiff",
    "ghGetPrDetails",
    "ghGetPrReviewComments",
    "ghPostPrComment",
    "ghSubmitPrReview",
    "forgeAttachPrFiles",
    "forgeSetPrAutoMerge",
    "forgeGetRepository",
    "forgeGetPrViewedFiles",
    "forgeGetPrReviewGuide",
    "forgeWritePrReviewGuide",
    "forgeSetPrFileViewed",
    "forgeEditPr",
    "forgeEditPrComment",
    "forgeCreatePr",
    "forgeGetPrForBranch",
    "forgeListPrs",
    "forgeListPullRequests",
    "forgeMergePr",
    "forgeMergePrAtHead",
    "forgeClosePr",
    "forgeReopenPr",
    "forgeMarkPrReady",
    "forgeUpdatePrBranch",
    "forgeGetPrChecks",
    "forgeGetPrFiles",
    "forgeGetPrDiff",
    "forgeGetPrDetails",
    "forgeGetPrReviewComments",
    "forgePostPrComment",
    "forgeSubmitPrReview",
    "forgeListPullRequestsInState",
    "forgeListPrLabelCandidates",
    "forgeListPrReviewerCandidates",
    "forgeSetPrLabels",
    "forgeRequestPrReviewers",
    "forgeConvertPrToDraft",
    "forgeGetPrCommitDiff",
    "forgeSetPrReaction",
    "forgeSubmitPrReviewDraft",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ForgeKind {
    GitHub,
    GitLab,
    Forgejo,
    Gitea,
    Bitbucket,
    AzureDevOps,
    GitCafe,
}

impl ForgeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GitHub => "github",
            Self::GitLab => "gitlab",
            Self::Forgejo => "forgejo",
            Self::Gitea => "gitea",
            Self::Bitbucket => "bitbucket",
            Self::AzureDevOps => "azure-devops",
            Self::GitCafe => "gitcafe",
        }
    }

    pub fn from_str_opt(value: &str) -> Option<Self> {
        match value {
            "github" => Some(Self::GitHub),
            "gitlab" => Some(Self::GitLab),
            "forgejo" => Some(Self::Forgejo),
            "gitea" => Some(Self::Gitea),
            "bitbucket" => Some(Self::Bitbucket),
            "azure-devops" => Some(Self::AzureDevOps),
            "gitcafe" => Some(Self::GitCafe),
            _ => None,
        }
    }

    pub fn capabilities_json(self, auto_fix: bool) -> Value {
        let all_merges = json!(["merge", "squash", "rebase"]);
        let all_reviews = json!(["approve", "request-changes", "comment"]);
        let all_reactions = json!([
            "+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"
        ]);
        match self {
            Self::GitHub => json!({
                "viewedFiles": "forge",
                "commentEditing": ["conversation", "inline"],
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": true,
                "updateBranch": true,
                "rebaseBranch": true,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "reviewGuides": true,
                "expectedHeadMerge": true,
                "autoMerge": true,
                "autoFix": auto_fix,
                "adminMerge": true,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reactions": all_reactions,
                "reviewDrafts": true,
            }),
            Self::GitLab => json!({
                "commentEditing": ["conversation", "inline"],
                "viewedFiles": "host",
                "mergeMethods": ["merge", "squash"],
                "reviewDecisions": ["approve", "comment"],
                "draft": true,
                "reopen": true,
                "updateBranch": false,
                "rebaseBranch": true,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "reviewGuides": true,
                "expectedHeadMerge": true,
                "autoMerge": true,
                "autoFix": auto_fix,
                "adminMerge": false,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reactions": all_reactions,
                "reviewDrafts": true,
            }),
            Self::Forgejo | Self::Gitea => json!({
                "commentEditing": ["conversation"],
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": true,
                "updateBranch": true,
                "rebaseBranch": true,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "reviewGuides": true,
                "expectedHeadMerge": true,
                "autoMerge": false,
                "autoFix": auto_fix,
                "adminMerge": false,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reactions": all_reactions,
                "reviewDrafts": true,
            }),
            Self::Bitbucket => json!({
                "commentEditing": ["conversation", "inline"],
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": false,
                "updateBranch": false,
                "rebaseBranch": false,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "reviewGuides": true,
                "expectedHeadMerge": false,
                "autoMerge": false,
                "autoFix": auto_fix,
                "adminMerge": false,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reviewDrafts": true,
            }),
            Self::AzureDevOps => json!({
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": true,
                "updateBranch": false,
                "rebaseBranch": false,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "reviewGuides": true,
                "expectedHeadMerge": true,
                "autoMerge": true,
                "autoFix": auto_fix,
                "adminMerge": false,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reviewDrafts": true,
            }),
            Self::GitCafe => json!({
                "commentEditing": ["conversation"],
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": true,
                "updateBranch": false,
                "rebaseBranch": false,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "reviewGuides": true,
                "expectedHeadMerge": true,
                "autoMerge": true,
                "autoFix": auto_fix,
                "adminMerge": false,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reactions": all_reactions,
                "reviewDrafts": true,
            }),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ForgeRemote {
    pub host: String,
    pub path: String,
    pub remote: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeAccountRef {
    pub forge: String,
    pub host: String,
    pub login: String,
}

#[derive(Clone, Debug)]
pub(super) struct ResolvedRepo {
    pub(super) forge: ForgeKind,
    pub(super) host: String,
    pub(super) repository: String,
    pub(super) remote: String,
    pub(super) account: Option<ForgeAccountRef>,
    pub(super) capabilities: Value,
    pub(super) cwd: PathBuf,
}

impl ResolvedRepo {
    pub(super) fn to_repository_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("forge".into(), json!(self.forge.as_str()));
        obj.insert("host".into(), json!(self.host));
        obj.insert("repository".into(), json!(self.repository));
        obj.insert("remote".into(), json!(self.remote));
        if let Some(account) = &self.account {
            obj.insert("account".into(), json!(account));
        }
        obj.insert("capabilities".into(), self.capabilities.clone());
        Value::Object(obj)
    }

    fn host_header(&self) -> String {
        Url::parse(&self.host)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .unwrap_or_else(|| "github.com".to_owned())
    }
}

#[derive(Clone, Debug)]
struct PollingProblemEntry {
    problem: Value,
    attempts: u32,
    retry_at_ms: u128,
}

pub struct ForgeService {
    base_dir: PathBuf,
    events: Arc<EventBus>,
    http_agent: ureq::Agent,
    polling_problems: Mutex<HashMap<String, PollingProblemEntry>>,
    pub(super) azure_patch_flights: super::forges_bitbucket_azure::AzurePatchFlights,
    viewed_files_lock: Mutex<()>,
    review_guides_lock: Mutex<()>,
    #[cfg(test)]
    api_root_override: Option<String>,
    #[cfg(test)]
    api_auth_override: Option<String>,
}

impl ForgeService {
    pub fn new(base_dir: PathBuf, events: Arc<EventBus>) -> Self {
        let http_agent = match tls_config() {
            Ok(tls) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(0)
                .max_idle_connections(0)
                .tls_config(tls)
                .timeout_global(Some(Duration::from_secs(HTTP_TIMEOUT_SECS)))
                .build()
                .into(),
            Err(_) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(0)
                .timeout_global(Some(Duration::from_secs(HTTP_TIMEOUT_SECS)))
                .build()
                .into(),
        };
        Self {
            base_dir,
            events,
            http_agent,
            polling_problems: Mutex::new(HashMap::new()),
            azure_patch_flights: Default::default(),
            viewed_files_lock: Mutex::new(()),
            review_guides_lock: Mutex::new(()),
            #[cfg(test)]
            api_root_override: None,
            #[cfg(test)]
            api_auth_override: None,
        }
    }

    #[cfg(test)]
    pub(super) fn new_with_api_override(
        base_dir: PathBuf,
        events: Arc<EventBus>,
        api_root_override: String,
        api_auth_override: String,
    ) -> Self {
        let mut svc = Self::new(base_dir, events);
        svc.api_root_override = Some(api_root_override);
        svc.api_auth_override = Some(api_auth_override);
        svc
    }

    pub fn handles_method(&self, method: &str) -> bool {
        ALL_HANDLED_METHODS.contains(&method)
    }

    pub fn clean_shutdown(&self) {
        if let Ok(mut guard) = self.polling_problems.lock() {
            guard.clear();
        }
    }

    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, String> {
        match method {
            "ghCheckAvailable" => self.gh_check_available(params),
            "ghListAccounts" => self.gh_list_accounts(params),
            "ghListRepos" => self.gh_list_repos(params),
            "ghCreatePr" | "forgeCreatePr" => self.create_pr(params),
            "ghGetPrForBranch" | "forgeGetPrForBranch" => self.get_pr_for_branch(params),
            "ghPollPullRequests" => self.poll_pull_requests(params),
            "ghListPrs" | "forgeListPrs" => self.list_prs(params),
            "ghListPullRequests" | "forgeListPullRequests" => {
                self.list_pull_requests(params, "open")
            }
            "forgeListPullRequestsInState" => {
                let state = params["state"].as_str().unwrap_or("all");
                self.list_pull_requests(params, state)
            }
            "ghListWorkflows" => self.gh_list_workflows(params),
            "ghListWorkflowRuns" => self.gh_list_workflow_runs(params),
            "ghGetWorkflowDefinition" => self.gh_get_workflow_definition(params),
            "ghGetWorkflowRun" => self.gh_get_workflow_run(params),
            "ghGetWorkflowRunLog" => self.gh_get_workflow_run_log(params),
            "ghDispatchWorkflow" => self.gh_dispatch_workflow(params),
            "ghRerunWorkflowRun" => self.gh_rerun_workflow_run(params),
            "ghCancelWorkflowRun" => self.gh_cancel_workflow_run(params),
            "ghDeleteWorkflowRun" => self.gh_delete_workflow_run(params),
            "ghMergePr" | "ghMergePrAtHead" | "forgeMergePr" | "forgeMergePrAtHead" => {
                self.merge_pr(params)
            }
            "ghClosePr" | "forgeClosePr" => self.set_pr_state(params, "closed"),
            "ghReopenPr" | "forgeReopenPr" => self.set_pr_state(params, "open"),
            "ghMarkPrReady" | "forgeMarkPrReady" => self.set_pr_state(params, "ready"),
            "forgeConvertPrToDraft" => self.set_pr_state(params, "draft"),
            "ghUpdatePrBranch" | "forgeUpdatePrBranch" => self.update_pr_branch(params),
            "ghGetPrChecks" | "forgeGetPrChecks" => self.get_pr_checks(params),
            "ghGetPrFiles" | "forgeGetPrFiles" => self.get_pr_files(params),
            "ghGetPrDiff" | "forgeGetPrDiff" => self.get_pr_diff(params),
            "ghGetPrDetails" | "forgeGetPrDetails" => self.get_pr_details(params),
            "ghGetPrReviewComments" | "forgeGetPrReviewComments" => {
                self.get_pr_review_comments(params)
            }
            "ghPostPrComment" | "forgePostPrComment" => self.post_pr_comment(params),
            "ghSubmitPrReview" | "forgeSubmitPrReview" => self.submit_pr_review(params),
            "forgeAttachPrFiles" => self.attach_pr_files(params),
            "forgeSetPrAutoMerge" => self.set_pr_auto_merge(params),
            "forgeGetRepository" => self.get_repository(params),
            "forgeGetPrViewedFiles" => self.get_pr_viewed_files(params),
            "forgeSetPrFileViewed" => self.set_pr_file_viewed(params),
            "forgeGetPrReviewGuide" => self.get_pr_review_guide(params),
            "forgeWritePrReviewGuide" => self.write_pr_review_guide(params),
            "forgeEditPr" => self.edit_pr(params),
            "forgeEditPrComment" => self.edit_pr_comment(params),
            "forgeListPrLabelCandidates" => self.list_pr_label_candidates(params),
            "forgeSetPrLabels" => self.set_pr_labels(params),
            "forgeListPrReviewerCandidates" => self.list_pr_reviewer_candidates(params),
            "forgeRequestPrReviewers" => self.request_pr_reviewers(params),
            "forgeGetPrCommitDiff" => self.get_pr_commit_diff(params),
            "forgeSetPrReaction" => self.set_pr_reaction(params),
            "forgeSubmitPrReviewDraft" => self.submit_pr_review_draft(params),
            _ => Err(format!("Unsupported forge method: {method}")),
        }
    }

    fn resolve_repo(&self, params: &Value) -> Result<Option<ResolvedRepo>, String> {
        let loc = params
            .get("projectLocation")
            .ok_or_else(|| "projectLocation is required".to_owned())?;
        let cwd = extract_project_location(loc)?;
        if !cwd.exists() {
            return Ok(None);
        }

        let remote_output = match run_git(&cwd, &["remote", "-v"]) {
            Ok(out) => out,
            Err(_) => return Ok(None),
        };
        let mut remotes = Vec::new();
        for line in remote_output.lines() {
            if let Some((name, url)) = parse_git_remote_fetch_line(line)
                && let Some(parsed) = parse_forge_remote(&url, &name)
            {
                remotes.push(parsed);
            }
        }
        if remotes.is_empty() {
            return Ok(None);
        }

        let upstream = run_git(
            &cwd,
            &[
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "@{upstream}",
            ],
        )
        .ok()
        .and_then(|s| {
            let trimmed = s.trim();
            trimmed.split('/').next().map(str::to_owned)
        });

        let selected = upstream
            .as_deref()
            .and_then(|up| remotes.iter().find(|r| r.remote == up))
            .or_else(|| remotes.iter().find(|r| r.remote == "origin"))
            .or_else(|| {
                if remotes.len() == 1 {
                    remotes.first()
                } else {
                    None
                }
            })
            .ok_or_else(|| "Multiple git remotes found and no upstream/origin selected".to_owned())?
            .clone();

        let requested_account = params
            .get("forgeAccount")
            .and_then(|v| serde_json::from_value::<ForgeAccountRef>(v.clone()).ok());

        let host = if let Some(acc) = &requested_account {
            normalize_forge_host(&acc.host)?
        } else {
            selected.host.clone()
        };

        let forge = requested_account
            .as_ref()
            .and_then(|acc| ForgeKind::from_str_opt(&acc.forge))
            .or_else(|| known_forge(&host))
            .unwrap_or(ForgeKind::GitHub);

        let subpath = Url::parse(&host)
            .ok()
            .map(|u| u.path().trim_matches('/').to_owned())
            .unwrap_or_default();
        let repository = if !subpath.is_empty() && selected.path.starts_with(&format!("{subpath}/"))
        {
            selected.path[subpath.len() + 1..].to_owned()
        } else {
            selected.path.clone()
        };

        if let Some(expected_repo) = params["forgeRepository"].as_str()
            && repository != expected_repo
        {
            return Err("Repository remote changed since review was opened".to_owned());
        }

        let auto_fix = if selected.remote == "origin" {
            run_git(&cwd, &["remote", "get-url", "--push", "--all", "origin"])
                .ok()
                .is_some_and(|out| {
                    let push_urls: Vec<&str> = out
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .collect();
                    !push_urls.is_empty()
                        && push_urls.iter().all(|url| {
                            parse_forge_remote(url, "origin").is_some_and(|push| {
                                let push_repo = if !subpath.is_empty()
                                    && push.path.starts_with(&format!("{subpath}/"))
                                {
                                    &push.path[subpath.len() + 1..]
                                } else {
                                    &push.path
                                };
                                if forge == ForgeKind::GitHub {
                                    push_repo.eq_ignore_ascii_case(&repository)
                                } else {
                                    push_repo == repository
                                }
                            })
                        })
                })
        } else {
            false
        };

        Ok(Some(ResolvedRepo {
            forge,
            host,
            repository,
            remote: selected.remote,
            account: requested_account,
            capabilities: forge.capabilities_json(auto_fix),
            cwd,
        }))
    }

    fn require_repo(&self, params: &Value) -> Result<ResolvedRepo, String> {
        self.resolve_repo(params)?
            .ok_or_else(|| "No forge repository remote found for project".to_owned())
    }

    fn get_repository(&self, params: &Value) -> Result<Value, String> {
        let repo = self.resolve_repo(params)?;
        Ok(json!({
            "repository": repo.map(|r| r.to_repository_json())
        }))
    }

    fn gh_check_available(&self, params: &Value) -> Result<Value, String> {
        let repo = self.resolve_repo(params).ok().flatten();
        if let Some(r) = &repo
            && r.forge != ForgeKind::GitHub
        {
            return Ok(json!({ "available": true }));
        }
        let Some(gh) = resolve_binary("gh") else {
            return Ok(json!({ "available": false }));
        };
        let status = super::binary_exec::hidden_command(gh)
            .args(["auth", "status"])
            .output()
            .is_ok_and(|o| o.status.success());
        Ok(json!({ "available": status }))
    }

    fn gh_list_accounts(&self, _params: &Value) -> Result<Value, String> {
        let Some(gh) = resolve_binary("gh") else {
            return Ok(json!({ "accounts": [] }));
        };
        let output = super::binary_exec::hidden_command(gh)
            .args(["auth", "status"])
            .output()
            .map_err(|e| format!("Failed to execute gh auth status: {e}"))?;
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let accounts = parse_gh_auth_accounts(&text);
        Ok(json!({ "accounts": accounts }))
    }

    fn gh_list_repos(&self, params: &Value) -> Result<Value, String> {
        let gh = resolve_binary("gh").ok_or_else(|| "gh CLI is not installed".to_owned())?;
        let mut cmd = super::binary_exec::hidden_command(gh);
        cmd.args([
            "repo",
            "list",
            "--limit",
            "100",
            "--json",
            "nameWithOwner,owner,name,description,isPrivate,isFork,sshUrl,url,pushedAt",
        ]);
        if let Some(host) = params["account"]["host"].as_str() {
            cmd.env("GH_HOST", host);
        }
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to run gh repo list: {e}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
        }
        let raw: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap_or_default();
        let repos: Vec<Value> = raw
            .into_iter()
            .map(|r| {
                let nwo = r["nameWithOwner"].as_str().unwrap_or_default().to_owned();
                let owner = r["owner"]["login"]
                    .as_str()
                    .or_else(|| nwo.split('/').next())
                    .unwrap_or_default()
                    .to_owned();
                let name = r["name"].as_str().unwrap_or_default().to_owned();
                json!({
                    "nameWithOwner": nwo,
                    "owner": owner,
                    "name": name,
                    "description": r["description"].as_str().unwrap_or_default(),
                    "isPrivate": r["isPrivate"].as_bool().unwrap_or(false),
                    "isFork": r["isFork"].as_bool().unwrap_or(false),
                    "sshUrl": r["sshUrl"].as_str().unwrap_or_default(),
                    "httpsUrl": r["url"].as_str().unwrap_or_default(),
                    "pushedAt": r["pushedAt"].as_str().unwrap_or_default(),
                })
            })
            .collect();
        Ok(json!({ "repos": repos }))
    }

    fn run_gh(&self, repo: &ResolvedRepo, args: &[&str]) -> Result<String, String> {
        let gh = resolve_binary("gh").ok_or_else(|| "gh CLI is not installed".to_owned())?;
        let mut cmd = super::binary_exec::hidden_command(gh);
        cmd.current_dir(&repo.cwd).args(args);
        if repo.forge == ForgeKind::GitHub {
            cmd.env("GH_HOST", repo.host_header());
            cmd.env(
                "GH_REPO",
                format!("{}/{}", repo.host_header(), repo.repository),
            );
        }
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to execute gh: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(if stderr.is_empty() {
                format!("gh exited with status {}", output.status)
            } else {
                stderr
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn run_gh_with_input(
        &self,
        repo: &ResolvedRepo,
        args: &[&str],
        stdin_bytes: &[u8],
    ) -> Result<String, String> {
        use std::io::Write;
        use std::process::Stdio;
        let gh = resolve_binary("gh").ok_or_else(|| "gh CLI is not installed".to_owned())?;
        let mut cmd = super::binary_exec::hidden_command(gh);
        cmd.current_dir(&repo.cwd)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if repo.forge == ForgeKind::GitHub {
            cmd.env("GH_HOST", repo.host_header());
            cmd.env(
                "GH_REPO",
                format!("{}/{}", repo.host_header(), repo.repository),
            );
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn gh: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(stdin_bytes);
        }
        let output = child
            .wait_with_output()
            .map_err(|e| format!("Failed waiting for gh: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(if stderr.is_empty() {
                format!("gh exited with status {}", output.status)
            } else {
                stderr
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn create_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let branch = params["branch"]
            .as_str()
            .ok_or_else(|| "branch is required".to_owned())?;
        let base_branch = params["baseBranch"]
            .as_str()
            .ok_or_else(|| "baseBranch is required".to_owned())?;
        let title = params["title"]
            .as_str()
            .ok_or_else(|| "title is required".to_owned())?;
        let body = params["body"].as_str().unwrap_or("");
        let is_draft = params["isDraft"].as_bool().unwrap_or(false);

        if repo.forge != ForgeKind::GitHub {
            return self.api_create_pr(&repo, branch, base_branch, title, body, is_draft);
        }

        let mut args = vec![
            "pr",
            "create",
            "--head",
            branch,
            "--base",
            base_branch,
            "--title",
            title,
            "--body",
            body,
        ];
        if is_draft {
            args.push("--draft");
        }
        let url_out = self.run_gh(&repo, &args)?;
        let pr_url = url_out.trim();
        let pr_num = pr_url
            .rsplit('/')
            .next()
            .and_then(|s| s.parse::<u64>().ok());
        if let Some(num) = pr_num {
            let num_str = num.to_string();
            let view = self.run_gh(
                &repo,
                &[
                    "pr",
                    "view",
                    &num_str,
                    "--json",
                    "number,url,state,title,baseRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,author,isCrossRepository",
                ],
            )?;
            if let Ok(raw) = serde_json::from_str::<Value>(&view) {
                return Ok(map_gh_pr_data(&raw, Some(&repo), None));
            }
        }
        Ok(json!({
            "source": repo.to_repository_json(),
            "number": pr_num.unwrap_or(1),
            "state": if is_draft { "draft" } else { "open" },
            "title": title,
            "url": pr_url,
            "baseBranch": base_branch,
            "isDraft": is_draft,
            "updatedAt": iso_now(),
        }))
    }

    fn get_pr_for_branch(&self, params: &Value) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo(params)? else {
            return Ok(Value::Null);
        };
        let branch = params["branch"]
            .as_str()
            .ok_or_else(|| "branch is required".to_owned())?;
        let summaries = self.fetch_pr_summaries(&repo, "all", Some(branch))?;
        let latest = summaries
            .into_iter()
            .max_by_key(|s| s["pr"]["number"].as_u64().unwrap_or(0));
        Ok(latest.map(|s| s["pr"].clone()).unwrap_or(Value::Null))
    }

    fn list_prs(&self, params: &Value) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo(params)? else {
            return Ok(json!({ "prs": {} }));
        };
        let summaries = self.fetch_pr_summaries(&repo, "all", None)?;
        let mut prs: Map<String, Value> = Map::new();
        for item in summaries {
            let head = item["headBranch"].as_str().unwrap_or_default().to_owned();
            if head.is_empty() {
                continue;
            }
            let num = item["pr"]["number"].as_u64().unwrap_or(0);
            let replace = prs
                .get(&head)
                .and_then(|existing| existing["number"].as_u64())
                .is_none_or(|prev| num > prev);
            if replace {
                prs.insert(head, item["pr"].clone());
            }
        }
        Ok(json!({ "prs": prs }))
    }

    fn list_pull_requests(&self, params: &Value, state: &str) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo(params)? else {
            return Ok(json!({ "pullRequests": [] }));
        };
        let pull_requests = self.fetch_pr_summaries(&repo, state, None)?;
        let mut obj = Map::new();
        obj.insert("pullRequests".into(), Value::Array(pull_requests));
        if let Some(acc) = &repo.account {
            obj.insert("viewerLogin".into(), json!(acc.login));
        }
        Ok(Value::Object(obj))
    }

    fn poll_pull_requests(&self, params: &Value) -> Result<Value, String> {
        let scope = project_location_key(params.get("projectLocation").unwrap_or(&Value::Null));
        let retry = params["retry"].as_bool().unwrap_or(false);
        let now = now_ms();
        if !retry
            && let Ok(guard) = self.polling_problems.lock()
            && let Some(entry) = guard.get(&scope)
            && now < entry.retry_at_ms
        {
            return Ok(json!({ "status": "blocked", "problem": entry.problem }));
        }

        let state = params["state"].as_str().unwrap_or("all");
        let branch = params["branch"].as_str();
        let repo_opt = match self.resolve_repo(params) {
            Ok(r) => r,
            Err(e) => {
                return Ok(self.record_poll_problem(&scope, params, &e));
            }
        };
        let Some(repo) = repo_opt else {
            return Ok(json!({
                "status": "ready",
                "prs": {},
                "pullRequests": [],
            }));
        };

        match self.fetch_pr_summaries(&repo, state, branch) {
            Ok(pull_requests) => {
                if let Ok(mut guard) = self.polling_problems.lock() {
                    guard.remove(&scope);
                }
                let mut prs: Map<String, Value> = Map::new();
                for item in &pull_requests {
                    let head = item["headBranch"].as_str().unwrap_or_default().to_owned();
                    if head.is_empty() {
                        continue;
                    }
                    let num = item["pr"]["number"].as_u64().unwrap_or(0);
                    let replace = prs
                        .get(&head)
                        .and_then(|existing| existing["number"].as_u64())
                        .is_none_or(|prev| num > prev);
                    if replace {
                        prs.insert(head, item["pr"].clone());
                    }
                }
                self.events.publish(json!({
                    "type": "remote-forge-activity",
                    "repository": repo.repository,
                }));
                let mut obj = Map::new();
                obj.insert("status".into(), json!("ready"));
                obj.insert("prs".into(), Value::Object(prs));
                obj.insert("pullRequests".into(), Value::Array(pull_requests));
                if let Some(acc) = &repo.account {
                    obj.insert("viewerLogin".into(), json!(acc.login));
                }
                Ok(Value::Object(obj))
            }
            Err(err) => Ok(self.record_poll_problem(&scope, params, &err)),
        }
    }

    fn record_poll_problem(&self, scope: &str, params: &Value, err: &str) -> Value {
        let lower = err.to_ascii_lowercase();
        let kind = if lower.contains("auth") || lower.contains("token") || lower.contains("login") {
            "authentication"
        } else {
            "unavailable"
        };
        let execution_host = if params["projectLocation"]["kind"].as_str() == Some("wsl") {
            format!(
                "localhost / WSL {}",
                params["projectLocation"]["distro"]
                    .as_str()
                    .unwrap_or("Linux")
            )
        } else {
            "localhost".to_owned()
        };
        let mut guard = self
            .polling_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let attempts = guard.get(scope).map_or(1, |e| e.attempts.saturating_add(1));
        let delay_secs = (POLL_BACKOFF_BASE_SECS * (1u64 << (attempts.saturating_sub(1).min(4))))
            .min(POLL_BACKOFF_MAX_SECS);
        let retry_at_ms = now_ms() + u128::from(delay_secs) * 1000;
        let retry_at = iso_from_ms(retry_at_ms);
        let problem = json!({
            "kind": kind,
            "executionHost": execution_host,
            "retryAt": retry_at,
        });
        guard.insert(
            scope.to_owned(),
            PollingProblemEntry {
                problem: problem.clone(),
                attempts,
                retry_at_ms,
            },
        );
        json!({ "status": "blocked", "problem": problem })
    }

    fn fetch_pr_summaries(
        &self,
        repo: &ResolvedRepo,
        state: &str,
        branch: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        if repo.forge != ForgeKind::GitHub {
            return self.api_list_prs(repo, state, branch);
        }
        let limit = if matches!(state, "closed" | "merged") {
            "100"
        } else {
            "1000"
        };
        let fields = if matches!(state, "closed" | "merged") {
            "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,updatedAt,isCrossRepository,author,additions,deletions,reviewRequests,labels"
        } else {
            "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,author,additions,deletions,reviewRequests,labels"
        };
        let mut args = vec![
            "pr", "list", "--state", state, "--limit", limit, "--json", fields,
        ];
        if let Some(b) = branch {
            args.push("--head");
            args.push(b);
        }
        let stdout = match self.run_gh(repo, &args) {
            Ok(out) => out,
            Err(err) if is_no_repo_error(&err) => return Ok(Vec::new()),
            Err(err) => return Err(err),
        };
        let raw_rows: Vec<Value> = if stdout.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&stdout).map_err(|e| format!("Invalid gh pr list JSON: {e}"))?
        };
        let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
        Ok(raw_rows
            .into_iter()
            .map(|row| map_gh_pr_summary(&row, repo, viewer_login))
            .collect())
    }

    fn gh_list_workflows(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let out = self.run_gh(
            &repo,
            &[
                "workflow",
                "list",
                "--limit",
                "100",
                "--json",
                "id,name,path,state",
            ],
        )?;
        let raw: Vec<Value> = if out.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&out).unwrap_or_default()
        };
        let workflows: Vec<Value> = raw
            .into_iter()
            .map(|w| {
                json!({
                    "id": w["id"].as_i64().unwrap_or(0),
                    "name": w["name"].as_str().unwrap_or_default(),
                    "path": w["path"].as_str().unwrap_or_default(),
                    "state": w["state"].as_str().unwrap_or("active"),
                })
            })
            .collect();
        let mut res = Map::new();
        res.insert("workflows".into(), Value::Array(workflows));
        if let Some(acc) = &params["ghAccount"].as_object() {
            res.insert("account".into(), Value::Object((*acc).clone()));
        }
        Ok(Value::Object(res))
    }

    fn gh_list_workflow_runs(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let wf_id = params["workflowId"].as_u64().map(|n| n.to_string());
        let fields = "attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName";
        let mut args = vec!["run", "list", "--limit", "50", "--json", fields];
        if let Some(id) = wf_id.as_deref() {
            args.push("--workflow");
            args.push(id);
        }
        let out = self.run_gh(&repo, &args)?;
        let raw: Vec<Value> = if out.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&out).unwrap_or_default()
        };
        let runs: Vec<Value> = raw.into_iter().map(|r| map_gh_workflow_run(&r)).collect();
        Ok(json!({ "runs": runs }))
    }

    fn gh_get_workflow_definition(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let workflow_id = params["workflowId"]
            .as_u64()
            .ok_or_else(|| "workflowId is required".to_owned())?;
        let wf_id_str = workflow_id.to_string();
        let wf_json = self.run_gh(
            &repo,
            &[
                "api",
                &format!("repos/{}/actions/workflows/{wf_id_str}", repo.repository),
            ],
        )?;
        let wf: Value = serde_json::from_str(&wf_json).unwrap_or_else(|_| json!({}));
        let path = wf["path"].as_str().unwrap_or_default();
        let default_branch = run_git(&repo.cwd, &["symbolic-ref", "--short", "HEAD"])
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "main".to_owned());
        let ref_name = params["ref"].as_str().unwrap_or(&default_branch).to_owned();
        let yaml_text = if !path.is_empty() {
            let content_json = self
                .run_gh(
                    &repo,
                    &[
                        "api",
                        &format!(
                            "repos/{}/contents/{}?ref={}",
                            repo.repository,
                            path,
                            url_encode(&ref_name)
                        ),
                    ],
                )
                .unwrap_or_default();
            serde_json::from_str::<Value>(&content_json)
                .ok()
                .and_then(|v| v["content"].as_str().map(str::to_owned))
                .and_then(|b64| {
                    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
                    base64::engine::general_purpose::STANDARD.decode(clean).ok()
                })
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let dispatchable = yaml_text.contains("workflow_dispatch");
        let triggers = if dispatchable {
            vec!["workflow_dispatch"]
        } else {
            Vec::new()
        };
        Ok(json!({
            "definition": {
                "workflowId": workflow_id,
                "ref": ref_name,
                "defaultBranch": default_branch,
                "dispatchable": dispatchable,
                "triggers": triggers,
                "inputs": [],
            }
        }))
    }

    fn gh_get_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let fields = "attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName,jobs";
        let out = self.run_gh(&repo, &["run", "view", &run_id, "--json", fields])?;
        let raw: Value =
            serde_json::from_str(&out).map_err(|e| format!("Invalid run JSON: {e}"))?;
        Ok(json!({ "run": map_gh_workflow_run(&raw) }))
    }

    fn gh_get_workflow_run_log(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let job_id = params["jobId"].as_u64().map(|j| j.to_string());
        let failed_only = params["failedOnly"].as_bool().unwrap_or(true);
        let max_chars = params["maxChars"]
            .as_u64()
            .map(|v| (v as usize).clamp(1_000, MAX_RUN_LOG_CHARS))
            .unwrap_or(DEFAULT_RUN_LOG_MAX_CHARS);

        let mut args = vec!["run", "view", &run_id];
        if let Some(j) = job_id.as_deref() {
            args.push("--job");
            args.push(j);
        }
        if failed_only {
            args.push("--log-failed");
        } else {
            args.push("--log");
        }
        let log = self.run_gh(&repo, &args)?;
        let total_chars = log.chars().count();
        let truncated = total_chars > max_chars;
        let final_log = if truncated {
            let skip = total_chars - max_chars;
            log.chars().skip(skip).collect()
        } else {
            log
        };
        Ok(json!({
            "log": final_log,
            "truncated": truncated,
            "totalChars": total_chars,
        }))
    }

    fn gh_dispatch_workflow(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let workflow_id = params["workflowId"]
            .as_u64()
            .ok_or_else(|| "workflowId is required".to_owned())?
            .to_string();
        let mut args: Vec<String> = vec!["workflow".into(), "run".into(), workflow_id];
        if let Some(r) = params["ref"].as_str() {
            args.push("--ref".into());
            args.push(r.into());
        }
        if let Some(inputs) = params["inputs"].as_object() {
            for (k, v) in inputs {
                if let Some(val) = v.as_str() {
                    args.push("-f".into());
                    args.push(format!("{k}={val}"));
                }
            }
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &arg_refs)?;
        Ok(Value::Null)
    }

    fn gh_rerun_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let failed_only = params["failedOnly"].as_bool().unwrap_or(false);
        let mut args = vec!["run", "rerun", &run_id];
        if failed_only {
            args.push("--failed");
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    fn gh_cancel_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        self.run_gh(&repo, &["run", "cancel", &run_id])?;
        Ok(Value::Null)
    }

    fn gh_delete_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        self.run_gh(
            &repo,
            &[
                "api",
                "-X",
                "DELETE",
                &format!("repos/{}/actions/runs/{run_id}", repo.repository),
            ],
        )?;
        Ok(Value::Null)
    }

    fn merge_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let method = params["method"].as_str().unwrap_or("merge");
        let admin = params["admin"].as_bool().unwrap_or(false);
        let expected_head = params["expectedHeadSha"].as_str();

        if repo.forge != ForgeKind::GitHub {
            return self.api_merge_pr(&repo, pr_number, method, expected_head, admin);
        }

        let num_str = pr_number.to_string();
        let method_flag = match method {
            "squash" => "--squash",
            "rebase" => "--rebase",
            _ => "--merge",
        };
        let mut args = vec!["pr", "merge", &num_str, method_flag];
        if admin {
            args.push("--admin");
        }
        if let Some(sha) = expected_head {
            args.push("--match-head-commit");
            args.push(sha);
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    fn set_pr_state(&self, params: &Value, target_state: &str) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_set_pr_state(&repo, pr_number, target_state);
        }
        let num_str = pr_number.to_string();
        match target_state {
            "closed" => {
                self.run_gh(&repo, &["pr", "close", &num_str])?;
            }
            "open" => {
                self.run_gh(&repo, &["pr", "reopen", &num_str])?;
            }
            "ready" => {
                self.run_gh(&repo, &["pr", "ready", &num_str])?;
            }
            "draft" => {
                self.run_gh(&repo, &["pr", "ready", &num_str, "--undo"])?;
            }
            _ => return Err(format!("Unsupported PR state transition: {target_state}")),
        }
        Ok(Value::Null)
    }

    fn update_pr_branch(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let rebase = params["rebase"].as_bool().unwrap_or(false);
        if repo.forge != ForgeKind::GitHub {
            return self.api_update_pr_branch(&repo, pr_number, rebase);
        }
        let num_str = pr_number.to_string();
        let mut args = vec!["pr", "update-branch", &num_str];
        if rebase {
            args.push("--rebase");
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    fn get_pr_checks(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let branch = params["branch"]
            .as_str()
            .ok_or_else(|| "branch is required".to_owned())?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::get_pr_checks(self, &repo, branch);
        }
        if repo.forge != ForgeKind::GitHub {
            return Ok(json!({ "checks": [] }));
        }
        let out = self.run_gh(
            &repo,
            &[
                "pr",
                "checks",
                branch,
                "--json",
                "name,state,bucket,link,startedAt,completedAt,workflow",
            ],
        );
        let raw: Vec<Value> = match out {
            Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s).unwrap_or_default(),
            _ => Vec::new(),
        };
        let checks: Vec<Value> = raw.into_iter().map(|c| map_gh_pr_check(&c)).collect();
        Ok(json!({ "checks": checks }))
    }

    fn get_pr_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_files(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let out = self.run_gh(&repo, &["pr", "view", &num_str, "--json", "files"])?;
        let parsed: Value = serde_json::from_str(&out).unwrap_or_else(|_| json!({}));
        let files: Vec<Value> = parsed["files"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|f| {
                        json!({
                            "path": f["path"].as_str().unwrap_or_default(),
                            "additions": f["additions"].as_i64().unwrap_or(0),
                            "deletions": f["deletions"].as_i64().unwrap_or(0),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({ "files": files }))
    }

    fn get_pr_diff(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_diff(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let mut diff = self.run_gh(&repo, &["pr", "diff", &num_str])?;
        if diff.len() > MAX_DIFF_BYTES {
            diff.truncate(MAX_DIFF_BYTES);
        }
        Ok(json!({ "diff": diff }))
    }

    fn get_pr_details(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_details(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let fields = "number,url,state,title,body,author,baseRefName,headRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,additions,deletions,changedFiles,createdAt,mergedAt,mergedBy,closedAt,commits,comments,reviews,labels,reviewRequests";
        let out = self.run_gh(&repo, &["pr", "view", &num_str, "--json", fields])?;
        let raw: Value = serde_json::from_str(&out).map_err(|e| format!("Invalid PR JSON: {e}"))?;
        let pr = map_gh_pr_data(&raw, Some(&repo), None);
        let details = map_gh_pr_details(&raw, &repo);
        Ok(json!({
            "details": details,
            "pr": pr,
        }))
    }

    fn get_pr_review_comments(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_review_threads(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let out = self
            .run_gh(
                &repo,
                &[
                    "api",
                    &format!("repos/{}/pulls/{num_str}/comments", repo.repository),
                ],
            )
            .unwrap_or_else(|_| "[]".to_owned());
        let raw_comments: Vec<Value> = serde_json::from_str(&out).unwrap_or_default();
        let mut threads_by_root: BTreeMap<String, Value> = BTreeMap::new();
        for c in raw_comments {
            let id = c["id"]
                .as_u64()
                .map(|n| n.to_string())
                .or_else(|| c["id"].as_str().map(str::to_owned))
                .unwrap_or_default();
            let root_id = c["in_reply_to_id"]
                .as_u64()
                .map(|n| n.to_string())
                .unwrap_or_else(|| id.clone());
            let comment = json!({
                "id": id,
                "author": {
                    "login": c["user"]["login"].as_str().unwrap_or("unknown"),
                    "avatarUrl": c["user"]["avatar_url"].as_str(),
                },
                "body": c["body"].as_str().unwrap_or_default(),
                "createdAt": c["created_at"].as_str().unwrap_or_default(),
                "url": c["html_url"].as_str(),
            });
            let entry = threads_by_root.entry(root_id.clone()).or_insert_with(|| {
                let side = match c["side"].as_str() {
                    Some("LEFT") => "LEFT",
                    _ => "RIGHT",
                };
                json!({
                    "id": root_id,
                    "isResolved": false,
                    "isOutdated": c["position"].is_null(),
                    "path": c["path"].as_str(),
                    "line": c["line"].as_i64().or_else(|| c["original_line"].as_i64()),
                    "side": side,
                    "comments": [],
                })
            });
            if let Some(arr) = entry["comments"].as_array_mut() {
                arr.push(comment);
            }
        }
        let threads: Vec<Value> = threads_by_root.into_values().collect();
        let comments: Vec<Value> = threads
            .iter()
            .filter_map(|t| t["comments"].as_array())
            .flatten()
            .cloned()
            .collect();
        Ok(json!({ "comments": comments, "threads": threads }))
    }

    fn post_pr_comment(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let body = params["body"]
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .ok_or_else(|| "Comment body is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_post_pr_comment(&repo, pr_number, body);
        }
        let num_str = pr_number.to_string();
        let payload = json!({ "body": body }).to_string();
        let out = self.run_gh_with_input(
            &repo,
            &[
                "api",
                "-X",
                "POST",
                &format!("repos/{}/issues/{num_str}/comments", repo.repository),
                "--input",
                "-",
            ],
            payload.as_bytes(),
        )?;
        let c: Value = serde_json::from_str(&out).unwrap_or_else(|_| json!({}));
        Ok(json!({
            "id": c["id"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| "0".to_owned()),
            "author": {
                "login": c["user"]["login"].as_str().unwrap_or("viewer"),
                "avatarUrl": c["user"]["avatar_url"].as_str(),
            },
            "body": c["body"].as_str().unwrap_or(body),
            "createdAt": c["created_at"].as_str().unwrap_or(&iso_now()),
            "url": c["html_url"].as_str(),
        }))
    }

    fn submit_pr_review(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let decision = params["decision"]
            .as_str()
            .ok_or_else(|| "decision is required".to_owned())?;
        let body = params["body"].as_str().unwrap_or("");
        if decision != "approve" && body.trim().is_empty() {
            return Err("Review body is required for comment or request-changes".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
            return self.api_submit_pr_review(&repo, pr_number, decision, body);
        }
        let num_str = pr_number.to_string();
        let flag = match decision {
            "approve" => "--approve",
            "request-changes" => "--request-changes",
            _ => "--comment",
        };
        let mut args = vec!["pr", "review", &num_str, flag];
        if !body.is_empty() {
            args.push("--body");
            args.push(body);
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    fn attach_pr_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err("Attaching files is only supported on GitHub".to_owned());
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let attachments = params["attachments"]
            .as_array()
            .ok_or_else(|| "attachments array is required".to_owned())?;
        let canonical_cwd = repo
            .cwd
            .canonicalize()
            .map_err(|e| format!("Cannot resolve repo root: {e}"))?;
        let mut lines = Vec::new();
        for item in attachments {
            let rel_path = item["path"]
                .as_str()
                .ok_or_else(|| "Attachment path is required".to_owned())?;
            if Path::new(rel_path).is_absolute()
                || Path::new(rel_path)
                    .components()
                    .any(|c| matches!(c, Component::ParentDir))
            {
                return Err("Attachment path escapes repository".to_owned());
            }
            let target = canonical_cwd.join(rel_path);
            let canonical_target = target
                .canonicalize()
                .map_err(|e| format!("Attachment not found: {e}"))?;
            if !canonical_target.starts_with(&canonical_cwd) || !canonical_target.is_file() {
                return Err("Attachment path is not a contained regular file".to_owned());
            }
            let alt = item["alt"].as_str().unwrap_or(rel_path);
            lines.push(format!("![{alt}]({rel_path})"));
        }
        let num_str = pr_number.to_string();
        let existing = self
            .run_gh(&repo, &["pr", "view", &num_str, "--json", "body"])
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["body"].as_str().map(str::to_owned))
            .unwrap_or_default();
        let new_body = if existing.trim().is_empty() {
            lines.join("\n")
        } else {
            format!("{existing}\n\n{}", lines.join("\n"))
        };
        self.run_gh(&repo, &["pr", "edit", &num_str, "--body", &new_body])?;
        Ok(Value::Null)
    }

    fn set_pr_auto_merge(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err("Auto-merge via gh is only supported on GitHub".to_owned());
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let enabled = params["enabled"].as_bool().unwrap_or(false);
        let method = params["method"].as_str().unwrap_or("merge");
        let num_str = pr_number.to_string();
        if enabled {
            let flag = match method {
                "squash" => "--squash",
                "rebase" => "--rebase",
                _ => "--merge",
            };
            self.run_gh(&repo, &["pr", "merge", &num_str, "--auto", flag])?;
        } else {
            self.run_gh(&repo, &["pr", "merge", &num_str, "--disable-auto"])?;
        }
        Ok(Value::Null)
    }

    fn edit_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_edit_pr(&repo, pr_number, params);
        }
        let num_str = pr_number.to_string();
        let mut args: Vec<String> = vec!["pr".into(), "edit".into(), num_str];
        if let Some(title) = params["title"].as_str() {
            args.push("--title".into());
            args.push(title.into());
        }
        if let Some(body) = params["body"].as_str() {
            args.push("--body".into());
            args.push(body.into());
        }
        if let Some(base) = params["baseBranch"].as_str() {
            args.push("--base".into());
            args.push(base.into());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &refs)?;
        Ok(Value::Null)
    }

    fn edit_pr_comment(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let comment_id = params["commentId"]
            .as_str()
            .ok_or_else(|| "commentId is required".to_owned())?;
        let body = params["body"]
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .ok_or_else(|| "body is required".to_owned())?;
        if repo.forge == ForgeKind::Bitbucket {
            let pr_number = params["prNumber"]
                .as_u64()
                .ok_or_else(|| "prNumber is required".to_owned())?;
            let expected_body = params["expectedBody"].as_str();
            return super::forges_bitbucket_azure::edit_pr_comment(
                self,
                &repo,
                pr_number,
                comment_id,
                body,
                expected_body,
            );
        }
        if repo.forge != ForgeKind::GitHub {
            return Err("Comment editing is not implemented for this forge".to_owned());
        }
        let endpoint = if params["threadId"].as_str().is_some() {
            format!("repos/{}/pulls/comments/{comment_id}", repo.repository)
        } else {
            format!("repos/{}/issues/comments/{comment_id}", repo.repository)
        };
        let payload = json!({ "body": body }).to_string();
        self.run_gh_with_input(
            &repo,
            &["api", "-X", "PATCH", &endpoint, "--input", "-"],
            payload.as_bytes(),
        )?;
        Ok(Value::Null)
    }

    fn get_pr_viewed_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let _guard = self
            .viewed_files_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let key = viewed_files_key(&repo, pr_number);
        let store = self.read_json_map(&self.base_dir.join("review-viewed-files.json"));
        let marks = store
            .get(&key)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let files: Vec<Value> = marks
            .iter()
            .filter_map(|(path, fp)| {
                fp.as_str()
                    .map(|f| json!({ "path": path, "fingerprint": f }))
            })
            .collect();
        let storage = if repo.forge == ForgeKind::GitHub {
            "forge"
        } else {
            "host"
        };
        Ok(json!({ "storage": storage, "files": files }))
    }

    fn set_pr_file_viewed(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let path = params["path"]
            .as_str()
            .ok_or_else(|| "path is required".to_owned())?;
        let fingerprint = params["fingerprint"].as_str();
        let _guard = self
            .viewed_files_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let file_path = self.base_dir.join("review-viewed-files.json");
        let mut store = self.read_json_map(&file_path);
        let key = viewed_files_key(&repo, pr_number);
        let entry = store
            .entry(key)
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(obj) = entry.as_object_mut() {
            if let Some(fp) = fingerprint {
                obj.insert(path.to_owned(), json!(fp));
            } else {
                obj.remove(path);
            }
        }
        self.write_json_map(&file_path, &store)?;
        drop(_guard);
        self.get_pr_viewed_files(params)
    }

    fn get_pr_review_guide(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let diff_res = self
            .get_pr_diff(params)
            .unwrap_or_else(|_| json!({ "diff": "" }));
        let diff_hash = sha256_hex(diff_res["diff"].as_str().unwrap_or("").as_bytes());
        let _guard = self
            .review_guides_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let store = self.read_json_map(&self.base_dir.join("review-guides.json"));
        let key = viewed_files_key(&repo, pr_number);
        if let Some(entry) = store.get(&key)
            && let Some(guide) = entry.get("guide").filter(|g| !g.is_null())
        {
            let stale = guide["fingerprint"].as_str() != Some(diff_hash.as_str());
            return Ok(json!({
                "status": "ready",
                "guide": guide,
                "stale": stale,
                "diffHash": diff_hash,
            }));
        }
        Ok(json!({
            "status": "empty",
            "guide": Value::Null,
            "stale": false,
            "diffHash": diff_hash,
        }))
    }

    fn write_pr_review_guide(&self, params: &Value) -> Result<Value, String> {
        // Reuse precomputed cached guide if available, otherwise return clean empty fallback.
        self.get_pr_review_guide(params)
    }

    fn list_pr_label_candidates(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge == ForgeKind::AzureDevOps {
            return super::forges_bitbucket_azure::list_pr_label_candidates(self, &repo);
        }
        if repo.forge == ForgeKind::Bitbucket {
            return Err("Labels are not supported for bitbucket".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
            return Ok(json!({ "labels": [], "truncated": false }));
        }
        let out = self.run_gh(
            &repo,
            &[
                "api",
                &format!("repos/{}/labels?per_page=100", repo.repository),
            ],
        )?;
        let raw: Vec<Value> = serde_json::from_str(&out).unwrap_or_default();
        let truncated = raw.len() >= 100;
        let labels: Vec<Value> = raw
            .into_iter()
            .filter_map(|l| {
                let name = l["name"].as_str()?.to_owned();
                let color = l["color"]
                    .as_str()
                    .map(|c| c.trim_start_matches('#').to_ascii_lowercase());
                let desc = l["description"].as_str().filter(|d| !d.is_empty());
                let mut obj = Map::new();
                obj.insert("name".into(), json!(name));
                if let Some(c) = color {
                    obj.insert("color".into(), json!(c));
                }
                if let Some(d) = desc {
                    obj.insert("description".into(), json!(d));
                }
                Some(Value::Object(obj))
            })
            .collect();
        Ok(json!({ "labels": labels, "truncated": truncated }))
    }

    fn set_pr_labels(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let add: Vec<String> = params["add"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let remove: Vec<String> = params["remove"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let add_set: BTreeSet<String> = add.iter().cloned().collect();
        let remove_set: BTreeSet<String> = remove.iter().cloned().collect();
        let net_add: Vec<String> = add_set.difference(&remove_set).cloned().collect();
        let net_remove: Vec<String> = remove_set.difference(&add_set).cloned().collect();
        if net_add.is_empty() && net_remove.is_empty() {
            return Ok(Value::Null);
        }
        if repo.forge == ForgeKind::AzureDevOps {
            return super::forges_bitbucket_azure::set_pr_labels(
                self,
                &repo,
                pr_number,
                &net_add,
                &net_remove,
            );
        }
        if repo.forge == ForgeKind::Bitbucket {
            return Err("Labels are not supported for bitbucket".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
            return Ok(Value::Null);
        }
        let num_str = pr_number.to_string();
        let mut args: Vec<String> = vec!["pr".into(), "edit".into(), num_str];
        for label in &net_add {
            args.push("--add-label".into());
            args.push(label.clone());
        }
        for label in &net_remove {
            args.push("--remove-label".into());
            args.push(label.clone());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &refs)?;
        Ok(Value::Null)
    }

    fn list_pr_reviewer_candidates(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            let pr_number = params["prNumber"].as_u64().unwrap_or(0);
            let query = params["query"].as_str().unwrap_or("");
            return super::forges_bitbucket_azure::list_pr_reviewer_candidates(
                self, &repo, pr_number, query,
            );
        }
        if repo.forge != ForgeKind::GitHub {
            return Ok(json!({ "reviewers": [], "truncated": false }));
        }
        let query = params["query"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let out = self
            .run_gh(
                &repo,
                &[
                    "api",
                    &format!("repos/{}/collaborators?per_page=100", repo.repository),
                ],
            )
            .unwrap_or_else(|_| "[]".to_owned());
        let raw: Vec<Value> = serde_json::from_str(&out).unwrap_or_default();
        let truncated = raw.len() >= 100;
        let reviewers: Vec<Value> = raw
            .into_iter()
            .filter_map(|u| {
                let login = u["login"].as_str()?.to_owned();
                if !query.is_empty() && !login.to_ascii_lowercase().contains(&query) {
                    return None;
                }
                let mut obj = Map::new();
                obj.insert("id".into(), json!(login));
                obj.insert("login".into(), json!(login));
                if let Some(avatar) = u["avatar_url"].as_str() {
                    obj.insert("avatarUrl".into(), json!(avatar));
                }
                Some(Value::Object(obj))
            })
            .collect();
        Ok(json!({ "reviewers": reviewers, "truncated": truncated }))
    }

    fn request_pr_reviewers(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::request_pr_reviewers(
                self, &repo, pr_number, params,
            );
        }
        let add: Vec<String> = params["add"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v["id"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let remove: Vec<String> = params["remove"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v["id"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        if add.is_empty() && remove.is_empty() {
            return Ok(Value::Null);
        }
        if repo.forge != ForgeKind::GitHub {
            return Ok(Value::Null);
        }
        let num_str = pr_number.to_string();
        let mut args: Vec<String> = vec!["pr".into(), "edit".into(), num_str];
        for r in &add {
            args.push("--add-reviewer".into());
            args.push(r.clone());
        }
        for r in &remove {
            args.push("--remove-reviewer".into());
            args.push(r.clone());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &refs)?;
        Ok(Value::Null)
    }

    fn get_pr_commit_diff(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let commit = params["commit"]
            .as_str()
            .ok_or_else(|| "commit is required".to_owned())?;
        if !commit.chars().all(|c| c.is_ascii_hexdigit()) || commit.len() < 7 || commit.len() > 64 {
            return Err("Invalid commit SHA".to_owned());
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            let pr_number = params["prNumber"]
                .as_u64()
                .ok_or_else(|| "prNumber is required".to_owned())?;
            return super::forges_bitbucket_azure::get_pr_commit_diff(
                self, &repo, pr_number, commit,
            );
        }
        if repo.forge != ForgeKind::GitHub {
            return Err("Commit diff is only implemented for GitHub".to_owned());
        }
        let diff = self.run_gh(
            &repo,
            &[
                "api",
                "-H",
                "Accept: application/vnd.github.diff",
                &format!("repos/{}/commits/{commit}", repo.repository),
            ],
        )?;
        Ok(json!({ "diff": diff }))
    }

    fn set_pr_reaction(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return Err(format!(
                "Reactions are not supported for {}",
                repo.forge.as_str()
            ));
        }
        if repo.forge != ForgeKind::GitHub {
            return Ok(Value::Null);
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let content = params["content"]
            .as_str()
            .ok_or_else(|| "content is required".to_owned())?;
        let reacted = params["reacted"].as_bool().unwrap_or(true);
        let endpoint = if let Some(comment_id) = params["subjectId"].as_str() {
            format!(
                "repos/{}/issues/comments/{comment_id}/reactions",
                repo.repository
            )
        } else {
            format!("repos/{}/issues/{pr_number}/reactions", repo.repository)
        };
        if reacted {
            let body = json!({ "content": content }).to_string();
            self.run_gh_with_input(
                &repo,
                &["api", "-X", "POST", &endpoint, "--input", "-"],
                body.as_bytes(),
            )?;
        }
        Ok(Value::Null)
    }

    fn submit_pr_review_draft(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let decision = params["decision"]
            .as_str()
            .ok_or_else(|| "decision is required".to_owned())?;
        let body = params["body"].as_str().unwrap_or("");
        let expected_head = params["expectedHeadSha"]
            .as_str()
            .ok_or_else(|| "expectedHeadSha is required".to_owned())?;
        if decision == "request-changes" && body.trim().is_empty() {
            return Err("Body is required for request-changes".to_owned());
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            let comments = params["comments"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            return super::forges_bitbucket_azure::submit_pr_review_draft(
                self,
                &repo,
                pr_number,
                decision,
                body,
                expected_head,
                comments,
            );
        }
        if repo.forge != ForgeKind::GitHub {
            return self.api_submit_pr_review(&repo, pr_number, decision, body);
        }
        let event = match decision {
            "approve" => "APPROVE",
            "request-changes" => "REQUEST_CHANGES",
            _ => "COMMENT",
        };
        let comments: Vec<Value> = params["comments"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| {
                        let path = c["path"].as_str()?;
                        let side = c["side"].as_str().unwrap_or("RIGHT");
                        let line = c["line"].as_u64()?;
                        let comment_body = c["body"].as_str()?;
                        let mut obj = Map::new();
                        obj.insert("path".into(), json!(path));
                        obj.insert("side".into(), json!(side));
                        obj.insert("line".into(), json!(line));
                        obj.insert("body".into(), json!(comment_body));
                        if let Some(start_line) = c["startLine"].as_u64()
                            && start_line < line
                        {
                            obj.insert("start_line".into(), json!(start_line));
                            obj.insert("start_side".into(), json!(side));
                        }
                        Some(Value::Object(obj))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let payload = json!({
            "commit_id": expected_head,
            "body": body,
            "event": event,
            "comments": comments,
        })
        .to_string();
        self.run_gh_with_input(
            &repo,
            &[
                "api",
                "-X",
                "POST",
                &format!("repos/{}/pulls/{pr_number}/reviews", repo.repository),
                "--input",
                "-",
            ],
            payload.as_bytes(),
        )?;
        Ok(Value::Null)
    }

    // ── Non-GitHub REST Forge API helpers ──────────────────────────────

    pub(super) fn api_root(&self, repo: &ResolvedRepo) -> String {
        #[cfg(test)]
        if let Some(override_root) = &self.api_root_override {
            return override_root.trim_end_matches('/').to_owned();
        }
        match repo.forge {
            ForgeKind::GitLab => format!("{}/api/v4", repo.host),
            ForgeKind::Gitea | ForgeKind::Forgejo => format!("{}/api/v1", repo.host),
            ForgeKind::Bitbucket => "https://api.bitbucket.org/2.0".to_owned(),
            ForgeKind::GitCafe => format!("{}/api", repo.host),
            ForgeKind::AzureDevOps => repo.host.clone(),
            ForgeKind::GitHub => format!("https://api.{}", repo.host_header()),
        }
    }

    pub(super) fn api_auth_header(&self, repo: &ResolvedRepo) -> Result<Option<String>, String> {
        #[cfg(test)]
        if let Some(override_auth) = &self.api_auth_override {
            return Ok(Some(override_auth.clone()));
        }
        let token = match repo.forge {
            ForgeKind::GitLab => env::var("GITLAB_TOKEN")
                .ok()
                .or_else(|| env::var("GITLAB_ACCESS_TOKEN").ok())
                .or_else(|| env::var("GLAB_TOKEN").ok()),
            ForgeKind::Forgejo => env::var("FORGEJO_TOKEN").ok(),
            ForgeKind::Gitea => env::var("GITEA_TOKEN").ok(),
            ForgeKind::GitCafe => env::var("CAFE_TOKEN").ok(),
            ForgeKind::Bitbucket => {
                if let Ok(tok) = env::var("BITBUCKET_ACCESS_TOKEN")
                    && !tok.is_empty()
                {
                    return Ok(Some(format!("Bearer {tok}")));
                }
                if let (Ok(email), Ok(api_tok)) =
                    (env::var("BITBUCKET_EMAIL"), env::var("BITBUCKET_API_TOKEN"))
                {
                    let encoded = base64::engine::general_purpose::STANDARD
                        .encode(format!("{email}:{api_tok}"));
                    return Ok(Some(format!("Basic {encoded}")));
                }
                None
            }
            ForgeKind::AzureDevOps => {
                if let Ok(pat) = env::var("AZURE_DEVOPS_EXT_PAT")
                    && !pat.is_empty()
                {
                    let org_ok = env::var("AZURE_DEVOPS_ORG_SERVICE_URL")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                        .is_none_or(|org_url| {
                            normalize_forge_host(&org_url).ok().as_deref()
                                == Some(repo.host.as_str())
                        });
                    if org_ok {
                        let encoded =
                            base64::engine::general_purpose::STANDARD.encode(format!(":{pat}"));
                        return Ok(Some(format!("Basic {encoded}")));
                    }
                }
                return super::forges_bitbucket_azure::azure_cli_access_token().map(Some);
            }
            ForgeKind::GitHub => env::var("GH_TOKEN")
                .ok()
                .or_else(|| env::var("GITHUB_TOKEN").ok()),
        };
        Ok(token.filter(|t| !t.is_empty()).map(|t| {
            if matches!(repo.forge, ForgeKind::Gitea | ForgeKind::Forgejo) {
                format!("token {t}")
            } else {
                format!("Bearer {t}")
            }
        }))
    }

    pub(super) fn http_json(
        &self,
        repo: &ResolvedRepo,
        method: &str,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        let auth = self.api_auth_header(repo)?;
        let mut req = ureq::http::Request::builder().method(method).uri(url);
        req = req.header("Accept", "application/json");
        if let Some(auth_val) = auth {
            req = req.header("Authorization", auth_val);
        }
        let response = if let Some(b) = body {
            req = req.header("Content-Type", "application/json");
            let bytes = serde_json::to_vec(b).map_err(|e| e.to_string())?;
            let message = req.body(bytes).map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        } else {
            let message = req.body(()).map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        };
        let status = response.status().as_u16();
        let mut raw = Vec::new();
        response
            .into_body()
            .as_reader()
            .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if status >= 400 {
            return Err(format!("Forge HTTP {status}"));
        }
        if raw.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&raw).map_err(|e| format!("Invalid forge JSON: {e}"))
    }

    pub(super) fn http_text(&self, repo: &ResolvedRepo, url: &str) -> Result<String, String> {
        let auth = self.api_auth_header(repo)?;
        let mut req = ureq::http::Request::builder().method("GET").uri(url);
        if let Some(auth_val) = auth {
            req = req.header("Authorization", auth_val);
        }
        let message = req.body(()).map_err(|e| e.to_string())?;
        let response = self.http_agent.run(message).map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let mut raw = Vec::new();
        response
            .into_body()
            .as_reader()
            .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if status >= 400 {
            return Err(format!("Forge HTTP {status}"));
        }
        Ok(String::from_utf8_lossy(&raw).into_owned())
    }

    fn api_list_prs(
        &self,
        repo: &ResolvedRepo,
        state: &str,
        branch: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::list_prs(self, repo, state, branch);
        }
        let root = self.api_root(repo);
        let url = match repo.forge {
            ForgeKind::GitLab => {
                let gl_state = match state {
                    "open" => "opened",
                    "closed" => "closed",
                    "merged" => "merged",
                    _ => "all",
                };
                let mut u = format!(
                    "{root}/projects/{}/merge_requests?state={gl_state}&per_page=100",
                    url_encode(&repo.repository)
                );
                if let Some(b) = branch {
                    u.push_str(&format!("&source_branch={}", url_encode(b)));
                }
                u
            }
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let g_state = if state == "open" { "open" } else { "all" };
                format!(
                    "{root}/repos/{}/pulls?state={g_state}&limit=50",
                    repo.repository
                )
            }
            ForgeKind::Bitbucket => {
                format!(
                    "{root}/repositories/{}/pullrequests?pagelen=50",
                    repo.repository
                )
            }
            ForgeKind::AzureDevOps => {
                format!(
                    "{root}/_apis/git/repositories/{}/pullrequests?api-version=7.1",
                    repo.repository
                )
            }
            ForgeKind::GitCafe | ForgeKind::GitHub => {
                format!("{root}/repos/{}/pulls", repo.repository)
            }
        };
        let raw = self.http_json(repo, "GET", &url, None)?;
        let rows = raw
            .as_array()
            .cloned()
            .or_else(|| raw["values"].as_array().cloned())
            .or_else(|| raw["value"].as_array().cloned())
            .unwrap_or_default();
        Ok(rows
            .into_iter()
            .filter_map(|item| {
                let number = item["iid"]
                    .as_u64()
                    .or_else(|| item["number"].as_u64())
                    .or_else(|| item["id"].as_u64())
                    .or_else(|| item["pullRequestId"].as_u64())?;
                let head_branch = item["source_branch"]
                    .as_str()
                    .or_else(|| item["head"]["ref"].as_str())
                    .or_else(|| item["source"]["branch"]["name"].as_str())
                    .unwrap_or_default()
                    .to_owned();
                if let Some(b) = branch
                    && head_branch != b
                {
                    return None;
                }
                let raw_state = item["state"].as_str().unwrap_or("open");
                let is_draft = item["draft"].as_bool().unwrap_or(false)
                    || item["work_in_progress"].as_bool().unwrap_or(false)
                    || item["isDraft"].as_bool().unwrap_or(false);
                let mapped_state = map_pr_state(raw_state, is_draft);
                let title = item["title"].as_str().unwrap_or_default();
                let pr_url = item["web_url"]
                    .as_str()
                    .or_else(|| item["html_url"].as_str())
                    .or_else(|| item["links"]["html"]["href"].as_str())
                    .or_else(|| item["url"].as_str())
                    .unwrap_or_default();
                let base_branch = item["target_branch"]
                    .as_str()
                    .or_else(|| item["base"]["ref"].as_str())
                    .or_else(|| item["destination"]["branch"]["name"].as_str())
                    .unwrap_or("main");
                let updated_at = item["updated_at"]
                    .as_str()
                    .or_else(|| item["updated_on"].as_str())
                    .unwrap_or("");
                Some(json!({
                    "pr": {
                        "source": repo.to_repository_json(),
                        "number": number,
                        "state": mapped_state,
                        "title": title,
                        "url": pr_url,
                        "baseBranch": base_branch,
                        "isDraft": is_draft,
                        "updatedAt": updated_at,
                    },
                    "headBranch": head_branch,
                    "additions": 0,
                    "deletions": 0,
                    "repository": repo.repository,
                    "reviewRequested": false,
                }))
            })
            .collect())
    }

    fn api_create_pr(
        &self,
        repo: &ResolvedRepo,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        is_draft: bool,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::create_pr(
                self,
                repo,
                branch,
                base_branch,
                title,
                body,
                is_draft,
            );
        }
        let root = self.api_root(repo);
        let (url, payload) = match repo.forge {
            ForgeKind::GitLab => (
                format!(
                    "{root}/projects/{}/merge_requests",
                    url_encode(&repo.repository)
                ),
                json!({
                    "source_branch": branch,
                    "target_branch": base_branch,
                    "title": if is_draft { format!("Draft: {title}") } else { title.to_owned() },
                    "description": body,
                }),
            ),
            _ => (
                format!("{root}/repos/{}/pulls", repo.repository),
                json!({
                    "head": branch,
                    "base": base_branch,
                    "title": title,
                    "body": body,
                }),
            ),
        };
        let created = self.http_json(repo, "POST", &url, Some(&payload))?;
        let number = created["iid"]
            .as_u64()
            .or_else(|| created["number"].as_u64())
            .unwrap_or(1);
        Ok(json!({
            "source": repo.to_repository_json(),
            "number": number,
            "state": if is_draft { "draft" } else { "open" },
            "title": title,
            "url": created["web_url"].as_str().or_else(|| created["html_url"].as_str()).unwrap_or(""),
            "baseBranch": base_branch,
            "isDraft": is_draft,
            "updatedAt": iso_now(),
        }))
    }

    fn api_merge_pr(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        method: &str,
        expected_head: Option<&str>,
        admin: bool,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::merge_pr(
                self,
                repo,
                pr_number,
                method,
                expected_head,
                admin,
            );
        }
        let root = self.api_root(repo);
        match repo.forge {
            ForgeKind::GitLab => {
                let url = format!(
                    "{root}/projects/{}/merge_requests/{pr_number}/merge",
                    url_encode(&repo.repository)
                );
                self.http_json(
                    repo,
                    "PUT",
                    &url,
                    Some(&json!({ "squash": method == "squash" })),
                )?;
            }
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}/merge", repo.repository);
                self.http_json(repo, "POST", &url, Some(&json!({ "Do": method })))?;
            }
            _ => return Err("Merge not implemented for this forge".to_owned()),
        }
        Ok(Value::Null)
    }

    fn api_set_pr_state(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        state: &str,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::set_pr_state(self, repo, pr_number, state);
        }
        let root = self.api_root(repo);
        match repo.forge {
            ForgeKind::GitLab => {
                let url = format!(
                    "{root}/projects/{}/merge_requests/{pr_number}",
                    url_encode(&repo.repository)
                );
                let body = match state {
                    "closed" => json!({ "state_event": "close" }),
                    "open" => json!({ "state_event": "reopen" }),
                    _ => json!({}),
                };
                self.http_json(repo, "PUT", &url, Some(&body))?;
            }
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}", repo.repository);
                let g_state = if state == "closed" { "closed" } else { "open" };
                self.http_json(repo, "PATCH", &url, Some(&json!({ "state": g_state })))?;
            }
            _ => return Err("PR state change not implemented for this forge".to_owned()),
        }
        Ok(Value::Null)
    }

    fn api_update_pr_branch(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        rebase: bool,
    ) -> Result<Value, String> {
        let root = self.api_root(repo);
        if repo.forge == ForgeKind::GitLab {
            let url = format!(
                "{root}/projects/{}/merge_requests/{pr_number}/rebase",
                url_encode(&repo.repository)
            );
            self.http_json(repo, "PUT", &url, None)?;
        } else if matches!(repo.forge, ForgeKind::Gitea | ForgeKind::Forgejo) {
            let style = if rebase { "rebase" } else { "merge" };
            let url = format!(
                "{root}/repos/{}/pulls/{pr_number}/update?style={style}",
                repo.repository
            );
            self.http_json(repo, "POST", &url, None)?;
        } else {
            return Err(format!(
                "Updating pull request branch is not supported for {}",
                repo.forge.as_str()
            ));
        }
        Ok(Value::Null)
    }

    fn api_get_pr_files(&self, repo: &ResolvedRepo, pr_number: u64) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::get_pr_files(self, repo, pr_number);
        }
        let root = self.api_root(repo);
        if matches!(repo.forge, ForgeKind::Gitea | ForgeKind::Forgejo) {
            let url = format!("{root}/repos/{}/pulls/{pr_number}/files", repo.repository);
            let raw = self.http_json(repo, "GET", &url, None)?;
            let files: Vec<Value> = raw
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|f| {
                            json!({
                                "path": f["filename"].as_str().unwrap_or_default(),
                                "additions": f["additions"].as_i64().unwrap_or(0),
                                "deletions": f["deletions"].as_i64().unwrap_or(0),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(json!({ "files": files }));
        }
        Ok(json!({ "files": [] }))
    }

    fn api_get_pr_diff(&self, repo: &ResolvedRepo, pr_number: u64) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::get_pr_diff(self, repo, pr_number);
        }
        let root = self.api_root(repo);
        let diff = match repo.forge {
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}.diff", repo.repository);
                self.http_text(repo, &url)?
            }
            _ => String::new(),
        };
        Ok(json!({ "diff": diff }))
    }

    fn api_get_pr_details(&self, repo: &ResolvedRepo, pr_number: u64) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::get_pr_details(self, repo, pr_number);
        }
        let root = self.api_root(repo);
        let url = match repo.forge {
            ForgeKind::GitLab => format!(
                "{root}/projects/{}/merge_requests/{pr_number}",
                url_encode(&repo.repository)
            ),
            _ => format!("{root}/repos/{}/pulls/{pr_number}", repo.repository),
        };
        let raw = self.http_json(repo, "GET", &url, None)?;
        let title = raw["title"].as_str().unwrap_or_default();
        let body = raw["description"]
            .as_str()
            .or_else(|| raw["body"].as_str())
            .unwrap_or_default();
        let base_branch = raw["target_branch"]
            .as_str()
            .or_else(|| raw["base"]["ref"].as_str())
            .unwrap_or("main");
        let head_branch = raw["source_branch"]
            .as_str()
            .or_else(|| raw["head"]["ref"].as_str())
            .unwrap_or("");
        Ok(json!({
            "details": {
                "source": repo.to_repository_json(),
                "number": pr_number,
                "title": title,
                "body": body,
                "baseBranch": base_branch,
                "headBranch": head_branch,
                "additions": 0,
                "deletions": 0,
                "changedFiles": 0,
                "commits": [],
                "comments": [],
                "reviews": [],
                "checks": [],
            }
        }))
    }

    fn api_get_pr_review_threads(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::get_pr_review_threads(self, repo, pr_number);
        }
        Ok(json!({ "comments": [], "threads": [] }))
    }

    fn api_post_pr_comment(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        body: &str,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::post_pr_comment(self, repo, pr_number, body);
        }
        let root = self.api_root(repo);
        let url = match repo.forge {
            ForgeKind::GitLab => format!(
                "{root}/projects/{}/merge_requests/{pr_number}/notes",
                url_encode(&repo.repository)
            ),
            _ => format!(
                "{root}/repos/{}/issues/{pr_number}/comments",
                repo.repository
            ),
        };
        let created = self.http_json(repo, "POST", &url, Some(&json!({ "body": body })))?;
        Ok(json!({
            "id": created["id"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| "0".to_owned()),
            "author": { "login": repo.account.as_ref().map_or("viewer", |a| a.login.as_str()) },
            "body": body,
            "createdAt": iso_now(),
        }))
    }

    fn api_submit_pr_review(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        decision: &str,
        body: &str,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::submit_pr_review(
                self, repo, pr_number, decision, body,
            );
        }
        if repo.forge == ForgeKind::GitLab && decision == "approve" {
            let root = self.api_root(repo);
            let url = format!(
                "{root}/projects/{}/merge_requests/{pr_number}/approve",
                url_encode(&repo.repository)
            );
            self.http_json(repo, "POST", &url, None)?;
            return Ok(Value::Null);
        }
        if !body.trim().is_empty() {
            let _ = self.api_post_pr_comment(repo, pr_number, body)?;
        }
        Ok(Value::Null)
    }

    fn api_edit_pr(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        params: &Value,
    ) -> Result<Value, String> {
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return super::forges_bitbucket_azure::edit_pr(self, repo, pr_number, params);
        }
        let root = self.api_root(repo);
        let url = match repo.forge {
            ForgeKind::GitLab => format!(
                "{root}/projects/{}/merge_requests/{pr_number}",
                url_encode(&repo.repository)
            ),
            _ => format!("{root}/repos/{}/pulls/{pr_number}", repo.repository),
        };
        let mut body = Map::new();
        if let Some(title) = params["title"].as_str() {
            body.insert("title".into(), json!(title));
        }
        if let Some(desc) = params["body"].as_str() {
            let key = if repo.forge == ForgeKind::GitLab {
                "description"
            } else {
                "body"
            };
            body.insert(key.into(), json!(desc));
        }
        self.http_json(repo, "PATCH", &url, Some(&Value::Object(body)))?;
        Ok(Value::Null)
    }

    fn read_json_map(&self, path: &Path) -> Map<String, Value> {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }

    fn write_json_map(&self, path: &Path, map: &Map<String, Value>) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating dir: {e}"))?;
        }
        let encoded =
            serde_json::to_string_pretty(&Value::Object(map.clone())).map_err(|e| e.to_string())?;
        fs::write(path, encoded).map_err(|e| format!("Failed writing state file: {e}"))
    }
}

// ── Pure parsing & mapping helpers ────────────────────────────────────────

pub fn parse_git_remote_fetch_line(line: &str) -> Option<(String, String)> {
    let line = line.trim_end();
    let idx = line.find("(fetch)")?;
    let before = line[..idx].trim_end();
    let after = line[idx + "(fetch)".len()..].trim();
    if !after.is_empty() && !(after.starts_with('[') && after.ends_with(']')) {
        return None;
    }
    let mut parts = before.split_whitespace();
    let name = parts.next()?.to_owned();
    let url = parts.next()?.to_owned();
    if parts.next().is_some() {
        return None;
    }
    Some((name, url))
}

pub fn normalize_forge_host(value: &str) -> Result<String, String> {
    let candidate = if value.contains("://") {
        value.to_owned()
    } else {
        format!("https://{value}")
    };
    let url = Url::parse(&candidate).map_err(|_| "Invalid forge host URL".to_owned())?;
    if !url.scheme().eq_ignore_ascii_case("https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid forge host URL".to_owned());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

pub fn known_forge(host: &str) -> Option<ForgeKind> {
    let url = Url::parse(host).ok()?;
    let name = url.host_str()?;
    if name == "github.com" || name.ends_with(".ghe.com") {
        return Some(ForgeKind::GitHub);
    }
    if name == "gitlab.com" {
        return Some(ForgeKind::GitLab);
    }
    if name == "codeberg.org" {
        return Some(ForgeKind::Forgejo);
    }
    if name == "gitea.com" {
        return Some(ForgeKind::Gitea);
    }
    if name == "bitbucket.org" {
        return Some(ForgeKind::Bitbucket);
    }
    if name == "dev.azure.com" || name.ends_with(".visualstudio.com") {
        return Some(ForgeKind::AzureDevOps);
    }
    if name == "git.cafe" || name == "staging.git.cafe" {
        return Some(ForgeKind::GitCafe);
    }
    None
}

pub fn parse_forge_remote(value: &str, remote: &str) -> Option<ForgeRemote> {
    let normalized_url = if value.contains("://") {
        value.to_owned()
    } else {
        // SCP syntax: [user@]host:path
        let colon = value.find(':')?;
        let left = &value[..colon];
        let right = &value[colon + 1..];
        if left.is_empty() || right.is_empty() || left.contains('/') {
            return None;
        }
        let host_part = left.rsplit_once('@').map_or(left, |(_, h)| h);
        format!("ssh://{host_part}/{right}")
    };

    let url = Url::parse(&normalized_url).ok()?;
    if !matches!(url.scheme(), "https" | "http" | "ssh") {
        return None;
    }
    let hostname = url.host_str()?;
    let host_with_port = match url.port() {
        Some(port) if url.scheme() != "ssh" => format!("{hostname}:{port}"),
        _ => hostname.to_owned(),
    };
    let raw_path = url.path().trim_matches('/');
    let trimmed = raw_path.strip_suffix(".git").unwrap_or(raw_path);
    let mut parts: Vec<String> = Vec::new();
    for seg in trimmed.split('/') {
        let decoded = percent_decode(seg)?;
        if decoded.is_empty()
            || decoded == "."
            || decoded == ".."
            || decoded.contains('\\')
            || decoded.contains('\0')
            || decoded.contains('/')
        {
            return None;
        }
        parts.push(decoded);
    }

    if hostname == "ssh.dev.azure.com"
        && parts.first().map(String::as_str) == Some("v3")
        && parts.len() == 4
    {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", url_encode(&parts[1])),
            path: format!("{}/{}", parts[2], parts[3]),
            remote: remote.to_owned(),
        });
    }
    if hostname == "dev.azure.com" && parts.len() == 4 && parts[2] == "_git" {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", url_encode(&parts[0])),
            path: format!("{}/{}", parts[1], parts[3]),
            remote: remote.to_owned(),
        });
    }
    if hostname.ends_with(".visualstudio.com")
        && let Some(idx) = parts.iter().position(|p| p == "_git")
    {
        if idx == 0 || idx + 1 >= parts.len() {
            return None;
        }
        return Some(ForgeRemote {
            host: format!("https://{host_with_port}"),
            path: format!("{}/{}", parts[idx - 1], parts[idx + 1]),
            remote: remote.to_owned(),
        });
    }

    if parts.len() >= 2 {
        Some(ForgeRemote {
            host: format!("https://{host_with_port}"),
            path: parts.join("/"),
            remote: remote.to_owned(),
        })
    } else {
        None
    }
}

pub fn map_pr_state(raw_state: &str, is_draft: bool) -> &'static str {
    let upper = raw_state.to_ascii_uppercase();
    match upper.as_str() {
        "MERGED" => "merged",
        "CLOSED" | "DECLINED" | "ABANDONED" => "closed",
        _ if is_draft => "draft",
        _ => "open",
    }
}

fn map_gh_pr_data(raw: &Value, repo: Option<&ResolvedRepo>, viewer_login: Option<&str>) -> Value {
    let is_draft = raw["isDraft"].as_bool().unwrap_or(false);
    let raw_state = raw["state"].as_str().unwrap_or("OPEN");
    let state = map_pr_state(raw_state, is_draft);
    let author_login = raw["author"]["login"].as_str();
    let viewer_did_author = match (viewer_login, author_login) {
        (Some(v), Some(a)) => Some(v.eq_ignore_ascii_case(a)),
        _ => None,
    };
    let mut obj = Map::new();
    if let Some(r) = repo {
        obj.insert("source".into(), r.to_repository_json());
    }
    obj.insert("number".into(), json!(raw["number"].as_u64().unwrap_or(0)));
    obj.insert("state".into(), json!(state));
    if let Some(sha) = raw["headRefOid"].as_str() {
        obj.insert("headSha".into(), json!(sha));
    }
    if let Some(cross) = raw["isCrossRepository"].as_bool() {
        obj.insert("isCrossRepository".into(), json!(cross));
    }
    obj.insert(
        "title".into(),
        json!(raw["title"].as_str().unwrap_or_default()),
    );
    obj.insert("url".into(), json!(raw["url"].as_str().unwrap_or_default()));
    obj.insert(
        "baseBranch".into(),
        json!(raw["baseRefName"].as_str().unwrap_or("main")),
    );
    obj.insert("isDraft".into(), json!(is_draft));
    if let Some(rd) = raw["reviewDecision"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("reviewDecision".into(), json!(rd));
    }
    if let Some(m) = raw["mergeable"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("mergeable".into(), json!(m));
    }
    if let Some(ms) = raw["mergeStateStatus"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("mergeStateStatus".into(), json!(ms));
    }
    if let Some(vda) = viewer_did_author {
        obj.insert("viewerDidAuthor".into(), json!(vda));
    }
    obj.insert(
        "updatedAt".into(),
        json!(raw["updatedAt"].as_str().unwrap_or_default()),
    );
    Value::Object(obj)
}

fn map_gh_pr_summary(raw: &Value, repo: &ResolvedRepo, viewer_login: Option<&str>) -> Value {
    let pr = map_gh_pr_data(raw, Some(repo), viewer_login);
    let head_branch = raw["headRefName"].as_str().unwrap_or_default();
    let review_requested = viewer_login.is_some_and(|v| {
        raw["reviewRequests"].as_array().is_some_and(|arr| {
            arr.iter().any(|r| {
                r["login"]
                    .as_str()
                    .is_some_and(|l| l.eq_ignore_ascii_case(v))
            })
        })
    });
    let labels: Option<Vec<Value>> = raw["labels"].as_array().map(|arr| {
        arr.iter()
            .filter_map(|l| {
                l["name"]
                    .as_str()
                    .map(|name| json!({ "name": name, "color": l["color"].as_str() }))
            })
            .collect()
    });
    let mut obj = Map::new();
    obj.insert("pr".into(), pr);
    obj.insert("headBranch".into(), json!(head_branch));
    if let Some(login) = raw["author"]["login"].as_str() {
        obj.insert(
            "author".into(),
            json!({ "login": login, "avatarUrl": raw["author"]["avatarUrl"].as_str() }),
        );
    }
    obj.insert(
        "additions".into(),
        json!(raw["additions"].as_i64().unwrap_or(0)),
    );
    obj.insert(
        "deletions".into(),
        json!(raw["deletions"].as_i64().unwrap_or(0)),
    );
    obj.insert("repository".into(), json!(repo.repository));
    obj.insert("reviewRequested".into(), json!(review_requested));
    if let Some(lbls) = labels {
        obj.insert("labels".into(), Value::Array(lbls));
    }
    Value::Object(obj)
}

fn map_gh_pr_details(raw: &Value, repo: &ResolvedRepo) -> Value {
    let commits: Vec<Value> = raw["commits"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let oid = c["oid"].as_str().unwrap_or_default();
                    let abbrev = &oid[..oid.len().min(7)];
                    json!({
                        "oid": oid,
                        "abbreviatedOid": abbrev,
                        "messageHeadline": c["messageHeadline"].as_str().unwrap_or_default(),
                        "messageBody": c["messageBody"].as_str(),
                        "authoredDate": c["authoredDate"].as_str().unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let comments: Vec<Value> = raw["comments"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    json!({
                        "id": c["id"].as_str().unwrap_or("0"),
                        "author": { "login": c["author"]["login"].as_str().unwrap_or("unknown") },
                        "body": c["body"].as_str().unwrap_or_default(),
                        "createdAt": c["createdAt"].as_str().unwrap_or_default(),
                        "url": c["url"].as_str(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let reviews: Vec<Value> = raw["reviews"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|r| {
                    json!({
                        "id": r["id"].as_str().unwrap_or("0"),
                        "author": { "login": r["author"]["login"].as_str().unwrap_or("unknown") },
                        "state": r["state"].as_str().unwrap_or("COMMENTED"),
                        "body": r["body"].as_str().unwrap_or_default(),
                        "submittedAt": r["submittedAt"].as_str(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "source": repo.to_repository_json(),
        "number": raw["number"].as_u64().unwrap_or(0),
        "title": raw["title"].as_str().unwrap_or_default(),
        "body": raw["body"].as_str().unwrap_or_default(),
        "author": raw["author"].as_object().and_then(|a| a.get("login").and_then(|l| l.as_str()).map(|login| json!({ "login": login }))),
        "baseBranch": raw["baseRefName"].as_str().unwrap_or("main"),
        "headBranch": raw["headRefName"].as_str().unwrap_or_default(),
        "additions": raw["additions"].as_i64().unwrap_or(0),
        "deletions": raw["deletions"].as_i64().unwrap_or(0),
        "changedFiles": raw["changedFiles"].as_i64().unwrap_or(0),
        "createdAt": raw["createdAt"].as_str(),
        "mergedAt": raw["mergedAt"],
        "closedAt": raw["closedAt"],
        "commits": commits,
        "comments": comments,
        "reviews": reviews,
        "checks": [],
    })
}

fn map_gh_pr_check(raw: &Value) -> Value {
    let bucket = raw["bucket"].as_str().unwrap_or("").to_ascii_lowercase();
    let raw_state = raw["state"].as_str().unwrap_or("").to_ascii_uppercase();
    let (state, conclusion) = match bucket.as_str() {
        "pass" => ("COMPLETED", "SUCCESS"),
        "fail" => ("COMPLETED", "FAILURE"),
        "cancel" => ("COMPLETED", "CANCELLED"),
        "skipping" => ("COMPLETED", "SKIPPED"),
        "pending" => (
            if matches!(
                raw_state.as_str(),
                "EXPECTED" | "IN_PROGRESS" | "PENDING" | "QUEUED" | "REQUESTED" | "WAITING"
            ) {
                raw_state.as_str()
            } else {
                "PENDING"
            },
            "",
        ),
        _ => (raw_state.as_str(), ""),
    };
    let mut obj = Map::new();
    obj.insert(
        "name".into(),
        json!(raw["name"].as_str().unwrap_or_default()),
    );
    obj.insert("state".into(), json!(state));
    obj.insert("conclusion".into(), json!(conclusion));
    if let Some(url) = raw["link"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("url".into(), json!(url));
    }
    if let Some(wf) = raw["workflow"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("workflowName".into(), json!(wf));
    }
    if let Some(s) = raw["startedAt"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("startedAt".into(), json!(s));
    }
    if let Some(c) = raw["completedAt"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("completedAt".into(), json!(c));
    }
    Value::Object(obj)
}

fn map_gh_workflow_run(raw: &Value) -> Value {
    let jobs: Vec<Value> = raw["jobs"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|j| {
                    let steps: Vec<Value> = j["steps"]
                        .as_array()
                        .map(|st| {
                            st.iter()
                                .map(|s| {
                                    json!({
                                        "number": s["number"].as_i64().unwrap_or(0),
                                        "name": s["name"].as_str().unwrap_or_default(),
                                        "status": s["status"].as_str().unwrap_or_default(),
                                        "conclusion": s["conclusion"].as_str().unwrap_or_default(),
                                        "startedAt": s["startedAt"].as_str(),
                                        "completedAt": s["completedAt"].as_str(),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    json!({
                        "id": j["databaseId"].as_i64().or_else(|| j["id"].as_i64()).unwrap_or(0),
                        "name": j["name"].as_str().unwrap_or_default(),
                        "status": j["status"].as_str().unwrap_or_default(),
                        "conclusion": j["conclusion"].as_str().unwrap_or_default(),
                        "startedAt": j["startedAt"].as_str(),
                        "completedAt": j["completedAt"].as_str(),
                        "url": j["url"].as_str(),
                        "steps": steps,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "id": raw["databaseId"].as_i64().unwrap_or(0),
        "workflowId": raw["workflowDatabaseId"].as_i64().unwrap_or(0),
        "workflowName": raw["workflowName"].as_str().unwrap_or_default(),
        "name": raw["name"].as_str().unwrap_or_default(),
        "number": raw["number"].as_i64().unwrap_or(0),
        "attempt": raw["attempt"].as_i64().unwrap_or(1),
        "title": raw["displayTitle"].as_str().unwrap_or_default(),
        "event": raw["event"].as_str().unwrap_or_default(),
        "headBranch": raw["headBranch"].as_str().unwrap_or_default(),
        "headSha": raw["headSha"].as_str().unwrap_or_default(),
        "status": raw["status"].as_str().unwrap_or_default(),
        "conclusion": raw["conclusion"].as_str().unwrap_or_default(),
        "createdAt": raw["createdAt"].as_str().unwrap_or_default(),
        "startedAt": raw["startedAt"].as_str().unwrap_or_default(),
        "updatedAt": raw["updatedAt"].as_str().unwrap_or_default(),
        "url": raw["url"].as_str().unwrap_or_default(),
        "jobs": jobs,
    })
}

fn parse_gh_auth_accounts(text: &str) -> Vec<Value> {
    let mut accounts = Vec::new();
    let mut current_host = String::from("github.com");
    let mut current_login: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if !line.starts_with(' ')
            && !line.starts_with('\t')
            && !trimmed.is_empty()
            && !trimmed.starts_with("Logged in")
        {
            current_host = trimmed.to_owned();
        }
        if let Some(rest) = trimmed.strip_prefix("✓ Logged in to ")
            && let Some((host, after)) = rest.split_once(" account ")
        {
            current_host = host.trim().to_owned();
            let login = after.split_whitespace().next().unwrap_or("").trim();
            if !login.is_empty() {
                current_login = Some(login.to_owned());
            }
        } else if let Some(rest) = trimmed.strip_prefix("- Active account: ")
            && let Some(login) = current_login.take()
        {
            let active = rest.trim() == "true";
            accounts.push(json!({
                "host": current_host,
                "login": login,
                "active": active,
            }));
        }
    }
    if let Some(login) = current_login {
        accounts.push(json!({
            "host": current_host,
            "login": login,
            "active": true,
        }));
    }
    accounts
}

fn extract_project_location(loc: &Value) -> Result<PathBuf, String> {
    let kind = loc["kind"]
        .as_str()
        .ok_or_else(|| "projectLocation.kind is required".to_owned())?;
    match kind {
        "posix" | "windows" => {
            let p = loc["path"]
                .as_str()
                .ok_or_else(|| "projectLocation.path is required".to_owned())?;
            Ok(PathBuf::from(p))
        }
        "wsl" => {
            let p = loc["uncPath"]
                .as_str()
                .or_else(|| loc["linuxPath"].as_str())
                .ok_or_else(|| "projectLocation.uncPath is required".to_owned())?;
            Ok(PathBuf::from(p))
        }
        other => Err(format!("Unsupported projectLocation.kind: {other}")),
    }
}

fn project_location_key(loc: &Value) -> String {
    match loc["kind"].as_str() {
        Some("wsl") => format!(
            "wsl:{}:{}",
            loc["distro"].as_str().unwrap_or(""),
            loc["linuxPath"].as_str().unwrap_or("")
        ),
        Some(k) => format!("{k}:{}", loc["path"].as_str().unwrap_or("")),
        None => "unknown".to_owned(),
    }
}

fn viewed_files_key(repo: &ResolvedRepo, pr_number: u64) -> String {
    format!(
        "{}|{}|{}|{pr_number}",
        repo.forge.as_str(),
        repo.host,
        repo.repository
    )
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let git = resolve_binary("git").unwrap_or_else(|| PathBuf::from("git"));
    let output = super::binary_exec::hidden_command(git)
        .current_dir(cwd)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to execute git: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub fn resolve_binary(name: &str) -> Option<PathBuf> {
    let candidate = Path::new(name);
    if candidate.is_absolute() && candidate.is_file() {
        return Some(candidate.to_path_buf());
    }
    let exe_name = if cfg!(windows) && !name.ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let full = dir.join(&exe_name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    let fallback_dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
    for dir in fallback_dirs {
        let full = Path::new(dir).join(&exe_name);
        if full.is_file() {
            return Some(full);
        }
    }
    None
}

fn is_no_repo_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("could not resolve to a repository")
        || lower.contains("no such repository")
        || lower.contains("repository not found")
        || lower.contains("not a git repository")
        || lower.contains("no git remotes")
}

pub(super) fn url_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_decode(value: &str) -> Option<String> {
    percent_encoding_decode(value)
}

fn percent_encoding_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

fn iso_now() -> String {
    iso_from_ms(now_ms())
}

fn iso_from_ms(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    // Civil date conversion (UTC) from Unix timestamp
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_remote_urls_across_forges() {
        let gh = parse_forge_remote("git@github.com:Porabuild/Poracode.git", "origin").unwrap();
        assert_eq!(gh.host, "https://github.com");
        assert_eq!(gh.path, "Porabuild/Poracode");
        assert_eq!(known_forge(&gh.host), Some(ForgeKind::GitHub));

        let gl = parse_forge_remote("https://gitlab.com/org/team/sub/repo.git", "origin").unwrap();
        assert_eq!(gl.host, "https://gitlab.com");
        assert_eq!(gl.path, "org/team/sub/repo");
        assert_eq!(known_forge(&gl.host), Some(ForgeKind::GitLab));

        let gitea =
            parse_forge_remote("ssh://git@gitea.com:2222/alice/demo.git", "upstream").unwrap();
        assert_eq!(gitea.host, "https://gitea.com");
        assert_eq!(gitea.path, "alice/demo");
        assert_eq!(gitea.remote, "upstream");
        assert_eq!(known_forge(&gitea.host), Some(ForgeKind::Gitea));

        let bb = parse_forge_remote("https://bitbucket.org/acme/widget.git", "origin").unwrap();
        assert_eq!(bb.host, "https://bitbucket.org");
        assert_eq!(bb.path, "acme/widget");
        assert_eq!(known_forge(&bb.host), Some(ForgeKind::Bitbucket));

        let az_https =
            parse_forge_remote("https://dev.azure.com/myorg/myproj/_git/myrepo", "origin").unwrap();
        assert_eq!(az_https.host, "https://dev.azure.com/myorg");
        assert_eq!(az_https.path, "myproj/myrepo");
        assert_eq!(known_forge(&az_https.host), Some(ForgeKind::AzureDevOps));

        let az_ssh =
            parse_forge_remote("git@ssh.dev.azure.com:v3/myorg/myproj/myrepo", "origin").unwrap();
        assert_eq!(az_ssh.host, "https://dev.azure.com/myorg");
        assert_eq!(az_ssh.path, "myproj/myrepo");

        let line =
            parse_git_remote_fetch_line("origin\tgit@github.com:a/b.git (fetch) [blob:none]")
                .unwrap();
        assert_eq!(
            line,
            ("origin".to_owned(), "git@github.com:a/b.git".to_owned())
        );
        assert!(parse_git_remote_fetch_line("origin\tgit@github.com:a/b.git (push)").is_none());
    }

    #[test]
    fn maps_pr_states_accurately() {
        assert_eq!(map_pr_state("MERGED", false), "merged");
        assert_eq!(map_pr_state("MERGED", true), "merged");
        assert_eq!(map_pr_state("CLOSED", false), "closed");
        assert_eq!(map_pr_state("DECLINED", false), "closed");
        assert_eq!(map_pr_state("OPEN", true), "draft");
        assert_eq!(map_pr_state("OPEN", false), "open");
        assert_eq!(map_pr_state("opened", false), "open");
    }

    #[test]
    fn forge_get_repository_on_temp_git_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo_path = dir.path().join("repo");
        fs::create_dir_all(&repo_path).expect("mkdir");
        let init = Command::new("git")
            .current_dir(&repo_path)
            .args(["init"])
            .output()
            .expect("git init");
        assert!(init.status.success());
        let add_remote = Command::new("git")
            .current_dir(&repo_path)
            .args([
                "remote",
                "add",
                "origin",
                "https://gitlab.com/acme/sub/proj.git",
            ])
            .output()
            .expect("git remote add");
        assert!(add_remote.status.success());

        let svc = ForgeService::new(dir.path().to_path_buf(), Arc::new(EventBus::new()));
        assert!(svc.handles_method("forgeGetRepository"));
        assert!(svc.handles_method("ghListPullRequests"));
        assert!(!svc.handles_method("unknownMethod"));

        let res = svc
            .dispatch(
                "forgeGetRepository",
                &json!({
                    "projectLocation": {
                        "kind": "posix",
                        "path": repo_path.to_string_lossy()
                    }
                }),
            )
            .expect("dispatch forgeGetRepository");

        let repository = &res["repository"];
        assert_eq!(repository["forge"], "gitlab");
        assert_eq!(repository["host"], "https://gitlab.com");
        assert_eq!(repository["repository"], "acme/sub/proj");
        assert_eq!(repository["remote"], "origin");
        assert_eq!(repository["capabilities"]["viewedFiles"], "host");
    }
}
