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
use std::path::{Path, PathBuf};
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

mod account_picker;
mod accounts;
mod actions;
mod attachments;
mod azure;
mod branch_head;
mod candidates;
mod capabilities;
mod credentials;
mod gh;
mod gh_repository;
mod gitcafe;
mod gitea;
mod github;
mod gitlab;
mod http;
mod logins;
mod mappers;
mod metadata;
#[cfg(test)]
pub(in crate::native_supervisor) mod mock_http;
mod pulls;
mod remote;
mod rest;
mod review;
mod review_diff;
mod review_guide;
mod review_store;
mod runtime;
mod stacks;
#[cfg(test)]
mod tests;
mod util;
mod workflow_yaml;

use account_picker::{AccountPicker, is_access_lost, is_write};
use accounts::*;
pub(super) use azure::merge_readiness;
pub(super) use branch_head::BranchHead;
pub use capabilities::ForgeKind;
use gh::*;
use logins::HostLogin;
use mappers::*;
pub use remote::*;
pub(super) use review::lifecycle_events;
pub(super) use review::{HEAD_CHANGED, REVIEW_HEAD_CHANGED};
pub(in crate::native_supervisor) use review_guide::ReviewGuideWriter;
use review_guide::ReviewGuides;
pub(in crate::native_supervisor) use runtime::*;
pub use util::resolve_binary;
use util::*;
pub(super) use util::{unsupported, url_encode};

const MAX_DIFF_BYTES: usize = 50 * 1024 * 1024;
/// A larger response is an error, never a shorter one. The WSL helper holds
/// the same limit.
const MAX_HTTP_RESPONSE_BYTES: usize = 50 * 1024 * 1024;
const HTTP_TIMEOUT_SECS: u64 = 30;
const DEFAULT_RUN_LOG_MAX_CHARS: usize = 40_000;
const MAX_RUN_LOG_CHARS: usize = 200_000;
const POLL_BACKOFF_BASE_SECS: u64 = 30;
const POLL_BACKOFF_MAX_SECS: u64 = 300;

const ALL_HANDLED_METHODS: &[&str] = &[
    "containDistroProjectFiles",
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
    "forgeEnqueuePr",
    "forgeDequeuePr",
    "forgeGetPrStack",
    "forgeLinkPrStack",
    "forgeRestackPr",
    "forgeMergePrStack",
];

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

/// No `Debug`: `gh_env` can hold a token.
#[derive(Clone)]
pub(super) struct ResolvedRepo {
    pub(super) forge: ForgeKind,
    pub(super) host: String,
    pub(super) repository: String,
    pub(super) remote: String,
    pub(super) account: Option<ForgeAccountRef>,
    pub(super) capabilities: Value,
    /// The host an SSH remote names, as written. It can be an alias.
    pub(super) ssh_host: Option<String>,
    pub(super) place: Place,
    /// What makes `gh` act as the selected account.
    pub(super) gh_env: Vec<(String, String)>,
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

    /// The repository as a pull request's source. A fix agent works on the head
    /// branch, so automatic fixes need that branch to be in this repository.
    pub(super) fn to_pr_source_json(&self, head_in_repository: bool) -> Value {
        let mut source = self.to_repository_json();
        if !head_in_repository {
            source["capabilities"]["autoFix"] = json!(false);
        }
        source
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

type PollFlight = Arc<std::sync::OnceLock<Result<Value, String>>>;

pub struct ForgeService {
    base_dir: PathBuf,
    http_agent: ureq::Agent,
    pub(super) runtime: Arc<dyn ForgeRuntime>,
    accounts: AccountCache,
    picker: AccountPicker,
    poll_flights: Mutex<HashMap<String, PollFlight>>,
    wsl_http_helpers: Option<[String; 2]>,
    polling_problems: Mutex<HashMap<String, PollingProblemEntry>>,
    pub(super) azure_patch_flights: super::forges_bitbucket_azure::AzurePatchFlights,
    viewed_files_lock: Mutex<()>,
    /// Checkouts whose `gh` rejects the `attempt` field of a run.
    gh_without_run_attempt: Mutex<Vec<Place>>,
    guides: Arc<ReviewGuides>,
    #[cfg(test)]
    api_root_override: Option<String>,
    #[cfg(test)]
    api_auth_override: Option<String>,
}

impl ForgeService {
    pub fn new(base_dir: PathBuf) -> Self {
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
            http_agent,
            runtime: Arc::new(SystemRuntime::default()),
            accounts: AccountCache::default(),
            picker: AccountPicker::default(),
            poll_flights: Mutex::default(),
            wsl_http_helpers: http::forge_http_helpers(),
            polling_problems: Mutex::new(HashMap::new()),
            azure_patch_flights: Default::default(),
            viewed_files_lock: Mutex::new(()),
            gh_without_run_attempt: Mutex::default(),
            guides: Arc::default(),
            #[cfg(test)]
            api_root_override: None,
            #[cfg(test)]
            api_auth_override: None,
        }
    }

    #[cfg(test)]
    pub(super) fn new_with_api_override(
        base_dir: PathBuf,
        api_root_override: String,
        api_auth_override: String,
    ) -> Self {
        let mut svc = Self::new(base_dir);
        svc.api_root_override = Some(api_root_override);
        svc.api_auth_override = Some(api_auth_override);
        svc
    }

    #[cfg(test)]
    pub(super) fn with_runtime(base_dir: PathBuf, runtime: Arc<dyn ForgeRuntime>) -> Self {
        let mut svc = Self::new(base_dir);
        svc.runtime = runtime;
        svc.wsl_http_helpers = Some(["x64".to_owned(), "arm64".to_owned()]);
        svc
    }

    pub fn handles_method(&self, method: &str) -> bool {
        ALL_HANDLED_METHODS.contains(&method)
    }

    pub fn clean_shutdown(&self) {
        self.guides.shutdown();
        if let Ok(mut guard) = self.polling_problems.lock() {
            guard.clear();
        }
    }

    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, String> {
        if is_write(method)
            && let Ok(place) = Place::from_location(&params["projectLocation"])
        {
            self.picker.hold_for_write(&place);
        }
        match method {
            "containDistroProjectFiles" => self.contain_distro_project_files(params),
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
            "ghMergePrAtHead" | "forgeMergePrAtHead"
                if !params["expectedHeadSha"].is_string() =>
            {
                Err("The pull request head changed or is unavailable. Refresh and review it before merging.".to_owned())
            }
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
            "forgeEnqueuePr" => self.enqueue_pr(params),
            "forgeDequeuePr" => self.dequeue_pr(params),
            "forgeGetPrStack" => self.get_pr_stack(params),
            "forgeLinkPrStack" => self.link_pr_stack(params),
            "forgeRestackPr" => self.restack_pr(params),
            "forgeMergePrStack" => self.merge_pr_stack(params),
            _ => Err(format!("Unsupported forge method: {method}")),
        }
    }

    /// The repository requests act on, and the account they act as.
    fn resolve_repo(&self, params: &Value) -> Result<Option<ResolvedRepo>, String> {
        let Some(mut repo) = self.locate_repo(params)? else {
            return Ok(None);
        };
        if repo.forge != ForgeKind::GitHub {
            self.bind_account(&mut repo)?;
        } else if repo.account.is_some() {
            self.bind_account(&mut repo)?;
            self.pin_gh_repository(&mut repo)?;
        } else {
            repo = self.pick_gh_account(repo)?;
        }
        check_expected_repository(params, &repo)?;
        Ok(Some(repo))
    }

    /// [`Self::resolve_repo`] for reads that show nothing outside a repository.
    /// One the account cannot access is an error: it may well have pull requests.
    fn resolve_repo_to_read(&self, params: &Value) -> Result<Option<ResolvedRepo>, String> {
        match self.resolve_repo(params) {
            Err(error) if is_no_repo_error(&error) => Ok(None),
            other => other,
        }
    }

    /// The repository the project's remote names, without asking its host.
    fn locate_repo(&self, params: &Value) -> Result<Option<ResolvedRepo>, String> {
        let loc = params
            .get("projectLocation")
            .ok_or_else(|| "projectLocation is required".to_owned())?;
        let place = Place::from_location(loc)?;
        if matches!(&place, Place::Host(path) if !path.exists()) {
            return Ok(None);
        }

        let listed = self.git(&place, &["remote", "-v"])?;
        if !listed.success() {
            if listed.stderr.contains("not a git repository") {
                return Ok(None);
            }
            return Err(format!("git remote failed: {}", listed.stderr.trim()));
        }
        let remote_output = listed.stdout;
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

        // Fails when the branch has no upstream.
        let upstream = self.git(
            &place,
            &[
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "@{upstream}",
            ],
        )?;
        let upstream = upstream
            .success()
            .then(|| upstream.stdout.trim().split('/').next().map(str::to_owned))
            .flatten();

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
            .ok_or_else(|| {
                "Multiple source remotes are configured. Set the branch upstream before reviewing."
                    .to_owned()
            })?
            .clone();

        let over_ssh = remote_output
            .lines()
            .filter_map(parse_git_remote_fetch_line)
            .any(|(name, url)| name == selected.remote && is_ssh_remote(&url));

        let requested = requested_account(params)?;
        // A public host names its forge; only others depend on what is configured.
        let unknown = known_forge(&selected.host).is_none();
        let logins = if unknown {
            self.host_logins(&place)?
        } else {
            Vec::new()
        };
        let mut matching: Vec<&HostLogin> = logins
            .iter()
            .filter(|login| login.serves(&selected))
            .collect();
        // The longest base path names the deployment.
        matching.sort_by_key(|login| std::cmp::Reverse(login.host.len()));

        let requested_host = requested
            .as_ref()
            .map(|account| normalize_forge_host(&account.host))
            .transpose()?;
        if let (Some(account), Some(wanted)) = (&requested, &requested_host) {
            // An unknown SSH host can be an alias of the account's.
            let may_be_alias = unknown && over_ssh;
            let configured = matching
                .iter()
                .any(|login| &login.host == wanted && login.forge.as_str() == account.forge);
            if !may_be_alias && !selected.is_on(wanted) && !configured {
                return Err(HOST_MISMATCH.to_owned());
            }
        }

        let login = matching.first();
        let host = requested_host
            .clone()
            .or_else(|| login.map(|login| login.host.clone()))
            .unwrap_or_else(|| selected.host.clone());

        let forge = match &requested {
            Some(account) => ForgeKind::from_str_opt(&account.forge),
            None => login.map(|login| login.forge),
        }
        .or_else(|| known_forge(&host))
        .unwrap_or(ForgeKind::GitHub);
        if requested.is_some() && known_forge(&host).is_some_and(|known| known != forge) {
            return Err(HOST_MISMATCH.to_owned());
        }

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

        let auto_fix = if selected.remote == "origin" {
            Some(self.git(&place, &["remote", "get-url", "--push", "--all", "origin"])?)
                .filter(ToolOutput::success)
                .is_some_and(|out| {
                    let push_urls: Vec<&str> = out
                        .stdout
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
                                let alias = is_ssh_remote(url)
                                    && logins.iter().any(|login| {
                                        login.forge == forge
                                            && login.host == host
                                            && login.is_ssh_host_of(&push.host)
                                    });
                                (push.host == selected.host || push.is_on(&host) || alias)
                                    && if forge == ForgeKind::GitHub {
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

        let ssh_host = over_ssh.then(|| selected.host.trim_start_matches("https://").to_owned());

        Ok(Some(ResolvedRepo {
            forge,
            host,
            repository,
            remote: selected.remote,
            account: requested,
            capabilities: forge.capabilities_json(auto_fix),
            ssh_host,
            place,
            gh_env: Vec::new(),
        }))
    }

    /// Check the selected account, or record the one that would be used.
    fn bind_account(&self, repo: &mut ResolvedRepo) -> Result<(), String> {
        let login = match (&repo.account, repo.forge) {
            (Some(account), ForgeKind::GitHub) => {
                repo.gh_env = self.gh_account_env(&repo.place, &repo.host, &account.login)?;
                return Ok(());
            }
            (Some(account), _) => {
                return if self.principal(repo)? == account.login {
                    Ok(())
                } else {
                    Err(ACCOUNT_MISMATCH.to_owned())
                };
            }
            (None, ForgeKind::GitHub) => self.gh_active_login(&repo.place, &repo.host),
            // Public repositories stay readable without a login.
            (None, _) => self.principal(repo).ok(),
        };
        repo.account = login.map(|login| ForgeAccountRef {
            forge: repo.forge.as_str().to_owned(),
            host: repo.host.clone(),
            login,
        });
        Ok(())
    }

    /// Run `git` in the project. A non-zero exit is the caller's to read.
    fn git(&self, place: &Place, args: &[&str]) -> Result<ToolOutput, String> {
        let mut invocation = Invocation::new("git", args);
        // Untranslated messages, and no lock that could stall the user's own git.
        invocation.env = vec![
            ("LC_ALL".to_owned(), "C".to_owned()),
            ("GIT_OPTIONAL_LOCKS".to_owned(), "0".to_owned()),
        ];
        self.runtime
            .run(place, &invocation)
            .map_err(|error| match error {
                RunError::Missing => "Git is not installed or not on PATH.".to_owned(),
                RunError::Failed(message) => message,
            })
    }

    fn require_repo(&self, params: &Value) -> Result<ResolvedRepo, String> {
        self.resolve_repo(params)?
            .ok_or_else(|| "This project has no supported source-host remote.".to_owned())
    }

    fn get_repository(&self, params: &Value) -> Result<Value, String> {
        let repo = self.resolve_repo(params)?;
        Ok(json!({
            "repository": repo.map(|r| r.to_repository_json())
        }))
    }
}

/// Refuse to act when the repository is no longer the one the review was opened for.
fn check_expected_repository(params: &Value, repo: &ResolvedRepo) -> Result<(), String> {
    match params["forgeRepository"].as_str() {
        Some(expected) if expected != repo.repository => {
            Err("The selected repository no longer matches this project's source remote. Refresh before continuing.".to_owned())
        }
        _ => Ok(()),
    }
}

/// The account the request names: `forgeAccount`, or `ghAccount` from Actions.
/// One that cannot be read is an error, not a reason to use another.
fn requested_account(params: &Value) -> Result<Option<ForgeAccountRef>, String> {
    let named = |key: &str| params.get(key).filter(|value| !value.is_null());
    if let Some(account) = named("forgeAccount") {
        return serde_json::from_value(account.clone())
            .map(Some)
            .map_err(|_| "forgeAccount is invalid".to_owned());
    }
    let Some(account) = named("ghAccount") else {
        return Ok(None);
    };
    let field = |name: &str| {
        account[name]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "ghAccount is invalid".to_owned())
    };
    Ok(Some(ForgeAccountRef {
        forge: ForgeKind::GitHub.as_str().to_owned(),
        host: field("host")?,
        login: field("login")?,
    }))
}
