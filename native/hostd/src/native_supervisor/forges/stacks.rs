//! Stacked pull requests: GitHub native stacks with derived branch-chain
//! fallback across all forges, isolated cascade restacking, and bottom-up merge.

use std::collections::{HashMap, HashSet};

use super::account_picker::as_same_account;
use super::*;

pub(super) const MAX_STACK_LAYERS: usize = 30;
const STACK_POLL_ATTEMPTS: usize = 15;

#[derive(Clone, Debug)]
struct StackLayerPin {
    number: u64,
    head_branch: String,
    head_sha: String,
}

struct WslTempDir {
    runtime: Arc<dyn ForgeRuntime>,
    distro: String,
    path: String,
}

impl Drop for WslTempDir {
    fn drop(&mut self) {
        let place = Place::Wsl {
            distro: self.distro.clone(),
            cwd: "/".to_owned(),
        };
        let mut invocation = Invocation::new("rm", &["-rf", &self.path]);
        invocation.timeout = Duration::from_secs(10);
        let _ = self.runtime.run(&place, &invocation);
    }
}

enum RestackWorkspace {
    Host(tempfile::TempDir),
    Wsl(WslTempDir),
}

impl RestackWorkspace {
    fn place(&self) -> Place {
        match self {
            Self::Host(dir) => Place::Host(dir.path().to_path_buf()),
            Self::Wsl(dir) => Place::Wsl {
                distro: dir.distro.clone(),
                cwd: dir.path.clone(),
            },
        }
    }
}

fn is_open_like(state: &str) -> bool {
    matches!(state, "open" | "draft")
}

fn is_endpoint_unavailable(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("http 404")
        || lower.contains("not found")
        || lower.contains("http 405")
        || lower.contains("http 501")
        || lower.contains("http 403")
        || lower.contains("resource not accessible")
}

fn layer_from_summary(summary: &Value) -> Option<Value> {
    let pr = &summary["pr"];
    let number = pr["number"].as_u64().filter(|n| *n > 0)?;
    let head_branch = summary["headBranch"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)?;
    let state = pr["state"].as_str().unwrap_or("open");
    let mut obj = Map::new();
    obj.insert("number".into(), Value::from(number));
    obj.insert("headBranch".into(), Value::String(head_branch));
    if let Some(base) = pr["baseBranch"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("baseBranch".into(), Value::String(base.to_owned()));
    }
    if let Some(sha) = pr["headSha"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("headSha".into(), Value::String(sha.to_owned()));
    }
    if let Some(title) = pr["title"].as_str() {
        obj.insert("title".into(), Value::String(title.to_owned()));
    }
    obj.insert("state".into(), Value::String(state.to_owned()));
    if let Some(is_draft) = pr["isDraft"].as_bool() {
        obj.insert("isDraft".into(), Value::Bool(is_draft));
    }
    if let Some(queued) = pr["isInMergeQueue"].as_bool() {
        obj.insert("isInMergeQueue".into(), Value::Bool(queued));
    }
    if let Some(url) = pr["url"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("url".into(), Value::String(url.to_owned()));
    }
    Some(Value::Object(obj))
}

fn pick_preferred_parent<'a>(candidates: &'a [&'a Value]) -> Option<&'a Value> {
    if candidates.len() == 1 {
        return Some(candidates[0]);
    }
    let open: Vec<&Value> = candidates
        .iter()
        .copied()
        .filter(|s| is_open_like(s["pr"]["state"].as_str().unwrap_or("")))
        .collect();
    if open.len() == 1 {
        return Some(open[0]);
    }
    if open.is_empty() {
        return candidates
            .iter()
            .copied()
            .max_by_key(|s| s["pr"]["number"].as_u64().unwrap_or(0));
    }
    open.into_iter()
        .max_by_key(|s| s["pr"]["number"].as_u64().unwrap_or(0))
}

fn derive_stack_for_pr(summaries: &[Value], pr_number: u64) -> Option<Value> {
    let mut by_number: HashMap<u64, &Value> = HashMap::new();
    let mut by_head: HashMap<&str, Vec<&Value>> = HashMap::new();
    let mut by_base: HashMap<&str, Vec<&Value>> = HashMap::new();

    for summary in summaries {
        let Some(num) = summary["pr"]["number"].as_u64().filter(|n| *n > 0) else {
            continue;
        };
        by_number.insert(num, summary);
        if let Some(head) = summary["headBranch"].as_str().filter(|s| !s.is_empty()) {
            by_head.entry(head).or_default().push(summary);
        }
        if let Some(base) = summary["pr"]["baseBranch"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            by_base.entry(base).or_default().push(summary);
        }
    }

    let target = *by_number.get(&pr_number)?;
    let mut visited = HashSet::new();
    visited.insert(pr_number);

    // Walk downward toward the root PR.
    let mut root = target;
    for _ in 0..MAX_STACK_LAYERS {
        let Some(base) = root["pr"]["baseBranch"].as_str().filter(|s| !s.is_empty()) else {
            break;
        };
        let Some(candidates) = by_head.get(base) else {
            break;
        };
        let Some(parent) = pick_preferred_parent(candidates) else {
            break;
        };
        let parent_num = parent["pr"]["number"].as_u64().unwrap_or(0);
        if parent_num == 0 || !visited.insert(parent_num) {
            break;
        }
        root = parent;
    }

    // Walk upward breadth-first (preferring open children and linear order).
    let mut chain: Vec<&Value> = vec![root];
    let mut placed = HashSet::new();
    placed.insert(root["pr"]["number"].as_u64().unwrap_or(0));
    let mut idx = 0;
    while idx < chain.len() && chain.len() < MAX_STACK_LAYERS {
        let current = chain[idx];
        idx += 1;
        let Some(head) = current["headBranch"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(children) = by_base.get(head) else {
            continue;
        };
        let mut sorted: Vec<&Value> = children
            .iter()
            .copied()
            .filter(|s| {
                let n = s["pr"]["number"].as_u64().unwrap_or(0);
                n > 0 && !placed.contains(&n)
            })
            .collect();
        sorted.sort_by_key(|s| {
            let open_rank = if is_open_like(s["pr"]["state"].as_str().unwrap_or("")) {
                0
            } else {
                1
            };
            (open_rank, s["pr"]["number"].as_u64().unwrap_or(0))
        });
        for child in sorted {
            if chain.len() >= MAX_STACK_LAYERS {
                break;
            }
            let num = child["pr"]["number"].as_u64().unwrap_or(0);
            if placed.insert(num) {
                chain.push(child);
            }
        }
    }

    if chain.len() < 2 {
        return None;
    }
    let root_base = chain[0]["pr"]["baseBranch"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("main")
        .to_owned();
    let layers: Vec<Value> = chain.iter().filter_map(|s| layer_from_summary(s)).collect();
    if layers.len() < 2 {
        return None;
    }
    Some(json!({
        "kind": "derived",
        "base": root_base,
        "layers": layers,
    }))
}

fn parse_expected_layers(params: &Value) -> Result<Vec<StackLayerPin>, String> {
    let raw = params["expectedLayers"]
        .as_array()
        .ok_or_else(|| "expectedLayers is required".to_owned())?;
    if raw.is_empty() || raw.len() > MAX_STACK_LAYERS {
        return Err(format!(
            "expectedLayers must contain between 1 and {MAX_STACK_LAYERS} layers"
        ));
    }
    let mut pins = Vec::with_capacity(raw.len());
    let mut seen = HashSet::new();
    for entry in raw {
        let number = entry["number"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(|| "expectedLayers.number must be a positive integer".to_owned())?;
        if !seen.insert(number) {
            return Err(format!(
                "Duplicate pull request #{number} in expectedLayers"
            ));
        }
        let head_branch = entry["headBranch"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "expectedLayers.headBranch is required".to_owned())?
            .to_owned();
        let head_sha = entry["headSha"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "expectedLayers.headSha is required".to_owned())?
            .to_owned();
        pins.push(StackLayerPin {
            number,
            head_branch,
            head_sha,
        });
    }
    Ok(pins)
}

fn map_native_stack(raw: &Value, summaries: &[Value]) -> Option<Value> {
    let entry = if raw.is_array() {
        raw.as_array()?.first()?
    } else if raw["stacks"].is_array() {
        raw["stacks"].as_array()?.first()?
    } else if raw.is_object() {
        raw
    } else {
        return None;
    };
    let prs = entry["pull_requests"]
        .as_array()
        .or_else(|| entry["prs"].as_array())
        .or_else(|| entry["items"].as_array())?;
    if prs.is_empty() {
        return None;
    }
    let by_number: HashMap<u64, &Value> = summaries
        .iter()
        .filter_map(|s| Some((s["pr"]["number"].as_u64()?, s)))
        .collect();
    let mut layers = Vec::new();
    for item in prs.iter().take(MAX_STACK_LAYERS) {
        let num = item["number"]
            .as_u64()
            .or_else(|| item["pull_request"]["number"].as_u64())?;
        if let Some(summary) = by_number.get(&num)
            && let Some(layer) = layer_from_summary(summary)
        {
            layers.push(layer);
            continue;
        }
        let head_branch = item["head"]["ref"]
            .as_str()
            .or_else(|| item["head_branch"].as_str())
            .or_else(|| item["pull_request"]["head"]["ref"].as_str())
            .filter(|s| !s.is_empty())?;
        let mut layer = Map::new();
        layer.insert("number".into(), Value::from(num));
        layer.insert("headBranch".into(), Value::String(head_branch.to_owned()));
        if let Some(base) = item["base"]["ref"]
            .as_str()
            .or_else(|| item["base_branch"].as_str())
            .filter(|s| !s.is_empty())
        {
            layer.insert("baseBranch".into(), Value::String(base.to_owned()));
        }
        if let Some(sha) = item["head"]["sha"]
            .as_str()
            .or_else(|| item["head_sha"].as_str())
            .filter(|s| !s.is_empty())
        {
            layer.insert("headSha".into(), Value::String(sha.to_owned()));
        }
        if let Some(title) = item["title"].as_str() {
            layer.insert("title".into(), Value::String(title.to_owned()));
        }
        let raw_state = item["state"].as_str().unwrap_or("open");
        let is_draft = item["draft"].as_bool().unwrap_or(false);
        let state = map_pr_state(raw_state, is_draft);
        layer.insert("state".into(), Value::String(state.to_owned()));
        layer.insert("isDraft".into(), Value::Bool(is_draft));
        if let Some(url) = item["html_url"].as_str().or_else(|| item["url"].as_str()) {
            layer.insert("url".into(), Value::String(url.to_owned()));
        }
        layers.push(Value::Object(layer));
    }
    if layers.is_empty() {
        return None;
    }
    let root_base = entry["base"]["ref"]
        .as_str()
        .or_else(|| entry["base_branch"].as_str())
        .or_else(|| entry["base"].as_str())
        .or_else(|| layers[0]["baseBranch"].as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("main")
        .to_owned();
    let mut stack = Map::new();
    stack.insert("kind".into(), Value::String("native".to_owned()));
    if let Some(number) = entry["number"].as_u64().filter(|n| *n > 0) {
        stack.insert("number".into(), Value::from(number));
    }
    if let Some(id) = entry["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| entry["id"].as_u64().map(|n| n.to_string()))
    {
        stack.insert("id".into(), Value::String(id));
    }
    if let Some(url) = entry["html_url"].as_str().or_else(|| entry["url"].as_str()) {
        stack.insert("url".into(), Value::String(url.to_owned()));
    }
    stack.insert("base".into(), Value::String(root_base));
    stack.insert("layers".into(), Value::Array(layers));
    Some(Value::Object(stack))
}

impl ForgeService {
    fn fetch_native_github_stack(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        summaries: &[Value],
    ) -> Option<Value> {
        let endpoint = format!("repos/{}/stacks?pull_request={pr_number}", repo.repository);
        let out = self.run_gh(repo, &["api", &endpoint]).ok()?;
        let parsed: Value = serde_json::from_str(&out).ok()?;
        map_native_stack(&parsed, summaries)
    }

    pub(super) fn get_pr_stack(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let summaries = self.fetch_pr_summaries(&repo, "all", None)?;
        if repo.forge == ForgeKind::GitHub
            && let Some(stack) = self.fetch_native_github_stack(&repo, pr_number, &summaries)
        {
            return Ok(json!({ "stack": stack }));
        }
        Ok(json!({ "stack": derive_stack_for_pr(&summaries, pr_number) }))
    }

    pub(super) fn link_pr_stack(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let params = &as_same_account(params, &repo);
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        require_capability(&repo, "stacks")?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let summaries = self.fetch_pr_summaries(&repo, "all", None)?;
        let Some(derived) = derive_stack_for_pr(&summaries, pr_number) else {
            return Ok(json!({ "stack": Value::Null }));
        };
        let open_numbers: Vec<u64> = derived["layers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|layer| is_open_like(layer["state"].as_str().unwrap_or("")))
            .filter_map(|layer| layer["number"].as_u64())
            .collect();
        if open_numbers.len() < 2 {
            return Ok(json!({ "stack": Value::Null }));
        }
        let existing_native = open_numbers
            .iter()
            .find_map(|num| self.fetch_native_github_stack(&repo, *num, &summaries));
        let api_result = if let Some(native) = existing_native
            && let Some(stack_number) = native["number"].as_u64()
        {
            let existing_numbers: HashSet<u64> = native["layers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|layer| layer["number"].as_u64())
                .collect();
            let missing_numbers: Vec<u64> = open_numbers
                .iter()
                .copied()
                .filter(|num| !existing_numbers.contains(num))
                .collect();
            if missing_numbers.is_empty() {
                return self.get_pr_stack(params);
            }
            let body = json!({ "pull_request_numbers": missing_numbers }).to_string();
            let path = format!("repos/{}/stacks/{stack_number}/add", repo.repository);
            self.run_gh_with_input(
                &repo,
                &["api", "-X", "POST", &path, "--input", "-"],
                body.as_bytes(),
            )
        } else {
            let body = json!({
                "base": derived["base"],
                "pull_request_numbers": open_numbers,
            })
            .to_string();
            let path = format!("repos/{}/stacks", repo.repository);
            self.run_gh_with_input(
                &repo,
                &["api", "-X", "POST", &path, "--input", "-"],
                body.as_bytes(),
            )
        };
        if let Err(err) = api_result {
            if is_endpoint_unavailable(&err) {
                return Ok(json!({ "stack": Value::Null }));
            }
            return Err(err);
        }
        self.get_pr_stack(params)
    }

    fn create_restack_workspace(&self, place: &Place) -> Result<RestackWorkspace, String> {
        match place {
            Place::Host(_) => {
                let dir = tempfile::Builder::new()
                    .prefix("poracode-restack-")
                    .tempdir()
                    .map_err(|e| format!("Could not create temporary restack directory: {e}"))?;
                Ok(RestackWorkspace::Host(dir))
            }
            Place::Wsl { distro, .. } => {
                let root_place = Place::Wsl {
                    distro: distro.clone(),
                    cwd: "/".to_owned(),
                };
                let invocation = Invocation::new("mktemp", &["-d", "/tmp/poracode-restack-XXXXXX"]);
                let out = self.run_tool(&root_place, &invocation)?;
                let path = out.trim().to_owned();
                if !path.starts_with("/tmp/poracode-restack-") {
                    return Err(
                        "Unexpected temporary directory path returned inside WSL.".to_owned()
                    );
                }
                Ok(RestackWorkspace::Wsl(WslTempDir {
                    runtime: Arc::clone(&self.runtime),
                    distro: distro.clone(),
                    path,
                }))
            }
        }
    }

    fn read_git_config_or_default(&self, place: &Place, key: &str, default: &str) -> String {
        self.git(place, &["config", "--get", key])
            .ok()
            .filter(ToolOutput::success)
            .map(|o| o.stdout.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default.to_owned())
    }

    pub(super) fn restack_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let params = &as_same_account(params, &repo);
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let pins = parse_expected_layers(params)?;
        let summaries = self.fetch_pr_summaries(&repo, "all", None)?;
        let by_number: HashMap<u64, &Value> = summaries
            .iter()
            .filter_map(|s| Some((s["pr"]["number"].as_u64()?, s)))
            .collect();

        // Fail closed on missing, non-open, cross-repository, or moved heads before creating any temp repo.
        for pin in &pins {
            let Some(summary) = by_number.get(&pin.number) else {
                return Err(format!(
                    "Pull request #{} could not be loaded. Refresh before restacking.",
                    pin.number
                ));
            };
            if summary["pr"]["isCrossRepository"] == true {
                return Err(format!(
                    "Pull request #{} is from a fork and cannot be restacked automatically.",
                    pin.number
                ));
            }
            let state = summary["pr"]["state"].as_str().unwrap_or("");
            if !is_open_like(state) {
                return Err(format!(
                    "Pull request #{} is {state}. Refresh before restacking.",
                    pin.number
                ));
            }
            let live_sha = summary["pr"]["headSha"].as_str().unwrap_or("");
            if live_sha != pin.head_sha {
                return Err(format!(
                    "Pull request #{} changed on the remote. Refresh before restacking.",
                    pin.number
                ));
            }
        }

        let bottom = by_number[&pins[0].number];
        let bottom_base = bottom["pr"]["baseBranch"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_owned();
        let merged_parent = find_merged_parent(&summaries, &bottom_base);
        let merged_parent_head_sha = merged_parent
            .and_then(|p| p["pr"]["headSha"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let explicit_target = params["targetBaseBranch"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let target_base = explicit_target
            .or_else(|| {
                merged_parent
                    .and_then(|p| p["pr"]["baseBranch"].as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| bottom_base.clone());
        let retargeted_base = target_base != bottom_base;

        let remote_url_out = self.git(&repo.place, &["remote", "get-url", &repo.remote])?;
        if !remote_url_out.success() || remote_url_out.stdout.trim().is_empty() {
            return Err("Could not read git remote URL for restacking.".to_owned());
        }
        let remote_url = url_of_repository(remote_url_out.stdout.trim(), &repo)?;
        let user_name = self.read_git_config_or_default(&repo.place, "user.name", "Poracode");
        let user_email =
            self.read_git_config_or_default(&repo.place, "user.email", "poracode@localhost");

        let workspace = self.create_restack_workspace(&repo.place)?;
        let work_place = workspace.place();

        let ensure_git = |args: &[&str]| -> Result<String, String> {
            let out = self.git(&work_place, args)?;
            if !out.success() {
                let msg = out.stderr.trim();
                return Err(if msg.is_empty() {
                    format!("git {} failed", args.first().copied().unwrap_or_default())
                } else {
                    msg.to_owned()
                });
            }
            Ok(out.stdout.trim().to_owned())
        };

        ensure_git(&["init"])?;
        ensure_git(&["config", "user.name", &user_name])?;
        ensure_git(&["config", "user.email", &user_email])?;
        ensure_git(&["remote", "add", "origin", &remote_url])?;

        let mut fetch_args = vec!["fetch", "--no-tags", "origin", target_base.as_str()];
        for pin in &pins {
            fetch_args.push(pin.head_branch.as_str());
        }
        ensure_git(&fetch_args)?;

        let old_base_available = if retargeted_base {
            let old_ref = format!("origin/{bottom_base}");
            self.git(&work_place, &["fetch", "--no-tags", "origin", &bottom_base])
                .is_ok_and(|o| o.success())
                && self
                    .git(&work_place, &["rev-parse", "--verify", &old_ref])
                    .is_ok_and(|o| o.success())
        } else {
            false
        };

        // Re-verify live remote tips inside the isolated fetch before mutating any branch.
        for pin in &pins {
            let remote_ref = format!("origin/{}", pin.head_branch);
            let fetched_sha = ensure_git(&["rev-parse", &remote_ref])?;
            if fetched_sha != pin.head_sha {
                return Err(format!(
                    "Pull request #{} ({}) moved on the remote. Refresh before restacking.",
                    pin.number, pin.head_branch
                ));
            }
        }

        let mut updated_count: u64 = 0;
        let mut branch_revs: HashMap<String, (String, String)> = HashMap::new();
        let mut retarget_pins: Vec<u64> = Vec::new();
        let target_ref = format!("origin/{target_base}");
        let old_base_ref = format!("origin/{bottom_base}");

        for (index, pin) in pins.iter().enumerate() {
            let remote_ref = format!("origin/{}", pin.head_branch);
            let pin_base = by_number[&pin.number]["pr"]["baseBranch"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(bottom_base.as_str());
            ensure_git(&["checkout", "--detach", &remote_ref])?;
            let rebase_out = if index == 0 || pin_base == bottom_base || pin_base == target_base {
                if retargeted_base && pin_base == bottom_base {
                    retarget_pins.push(pin.number);
                    if old_base_available {
                        self.git(
                            &work_place,
                            &["rebase", "--onto", &target_ref, &old_base_ref],
                        )?
                    } else if let Some(ref parent_sha) = merged_parent_head_sha
                        && self
                            .git(
                                &work_place,
                                &["merge-base", "--is-ancestor", parent_sha, &remote_ref],
                            )
                            .is_ok_and(|o| o.success())
                    {
                        self.git(&work_place, &["rebase", "--onto", &target_ref, parent_sha])?
                    } else {
                        self.git(&work_place, &["rebase", &target_ref])?
                    }
                } else {
                    self.git(&work_place, &["rebase", &target_ref])?
                }
            } else if let Some((parent_old_sha, parent_new_sha)) = branch_revs.get(pin_base) {
                self.git(
                    &work_place,
                    &["rebase", "--onto", parent_new_sha, parent_old_sha],
                )?
            } else {
                return Err(format!(
                    "Cannot restack PR #{} ({}): parent branch {pin_base} is not included in the restack plan.",
                    pin.number, pin.head_branch
                ));
            };
            if !rebase_out.success() {
                let _ = self.git(&work_place, &["rebase", "--abort"]);
                return Err(format!(
                    "Conflict while restacking PR #{} ({}). {updated_count} earlier layer(s) were updated.",
                    pin.number, pin.head_branch
                ));
            }
            let new_sha = ensure_git(&["rev-parse", "HEAD"])?;
            if new_sha != pin.head_sha {
                let lease = format!(
                    "--force-with-lease=refs/heads/{}:{}",
                    pin.head_branch, pin.head_sha
                );
                let refspec = format!("HEAD:refs/heads/{}", pin.head_branch);
                let push_out = self.git(&work_place, &["push", &lease, "origin", &refspec])?;
                if !push_out.success() {
                    return Err(format!(
                        "Could not push restacked PR #{} ({}): {}",
                        pin.number,
                        pin.head_branch,
                        push_out.stderr.trim()
                    ));
                }
                updated_count = updated_count.saturating_add(1);
            }
            branch_revs.insert(pin.head_branch.clone(), (pin.head_sha.clone(), new_sha));
        }

        drop(workspace);

        if retargeted_base {
            for target_number in retarget_pins {
                let mut edit_params = params.clone();
                edit_params["prNumber"] = json!(target_number);
                edit_params["baseBranch"] = json!(target_base);
                self.edit_pr(&edit_params)?;
            }
        }

        let refreshed = self
            .get_pr_stack(&json!({
                "projectLocation": params["projectLocation"],
                "forgeAccount": params["forgeAccount"],
                "forgeRepository": params["forgeRepository"],
                "prNumber": pr_number,
            }))
            .ok()
            .map(|v| v["stack"].clone())
            .unwrap_or(Value::Null);

        Ok(json!({
            "updatedCount": updated_count,
            "retargetedBase": retargeted_base,
            "stack": refreshed,
        }))
    }

    pub(super) fn merge_pr_stack(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let params = &as_same_account(params, &repo);
        let pins = parse_expected_layers(params)?;
        let method = params["method"].as_str().unwrap_or("squash");
        let summaries = self.fetch_pr_summaries(&repo, "all", None)?;
        let by_number: HashMap<u64, &Value> = summaries
            .iter()
            .filter_map(|s| Some((s["pr"]["number"].as_u64()?, s)))
            .collect();

        for pin in &pins {
            let Some(summary) = by_number.get(&pin.number) else {
                return Err(format!(
                    "Pull request #{} could not be loaded. Refresh before merging the stack.",
                    pin.number
                ));
            };
            let pr = &summary["pr"];
            let state = pr["state"].as_str().unwrap_or("");
            if state == "draft" || pr["isDraft"] == true {
                return Err(format!(
                    "Pull request #{} is still a draft. Mark every layer ready before merging the stack.",
                    pin.number
                ));
            }
            if state == "closed" {
                return Err(format!(
                    "Pull request #{} is closed. Refresh before merging the stack.",
                    pin.number
                ));
            }
            if state != "merged" && pr["headSha"].as_str().unwrap_or("") != pin.head_sha {
                return Err(format!(
                    "Pull request #{} changed on the remote. Refresh before merging the stack.",
                    pin.number
                ));
            }
        }

        let mut root_base = params["targetBaseBranch"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                by_number[&pins[0].number]["pr"]["baseBranch"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("main")
                    .to_owned()
            });
        let mut seen_bases = HashSet::new();
        while seen_bases.insert(root_base.clone()) {
            let Some(parent) = find_merged_parent(&summaries, &root_base) else {
                break;
            };
            if let Some(next_base) = parent["pr"]["baseBranch"]
                .as_str()
                .filter(|s| !s.is_empty())
            {
                root_base = next_base.to_owned();
            } else {
                break;
            }
        }

        // Only invoke GitHub's whole-stack merge when pins cover every unmerged layer in that stack.
        let pin_numbers: HashSet<u64> = pins.iter().map(|p| p.number).collect();
        let covers_full_native_stack = repo.forge == ForgeKind::GitHub
            && params["stackNumber"].as_u64().is_some_and(|n| n > 0)
            && self
                .fetch_native_github_stack(&repo, pins[0].number, &summaries)
                .is_some_and(|native| {
                    if native["number"].as_u64() != params["stackNumber"].as_u64() {
                        return false;
                    }
                    let unmerged: HashSet<u64> = native["layers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|layer| layer["state"].as_str() != Some("merged"))
                        .filter_map(|layer| layer["number"].as_u64())
                        .collect();
                    !unmerged.is_empty() && unmerged.is_subset(&pin_numbers)
                });
        if covers_full_native_stack
            && let Some(stack_number) = params["stackNumber"].as_u64().filter(|n| *n > 0)
        {
            let body = json!({ "merge_method": method }).to_string();
            let path = format!("repos/{}/stacks/{stack_number}/merge", repo.repository);
            match self.run_gh_with_input(
                &repo,
                &["api", "-X", "POST", &path, "--input", "-"],
                body.as_bytes(),
            ) {
                Ok(_) => {
                    let poll_delay = if cfg!(test) {
                        Duration::from_millis(1)
                    } else {
                        Duration::from_secs(2)
                    };
                    let mut completed = Vec::new();
                    for _ in 0..STACK_POLL_ATTEMPTS {
                        completed.clear();
                        let mut queued_number = None;
                        for pin in &pins {
                            if let Ok(details) = self.get_pr_details(&json!({
                                "projectLocation": params["projectLocation"],
                                "forgeAccount": params["forgeAccount"],
                                "forgeRepository": params["forgeRepository"],
                                "prNumber": pin.number,
                            })) {
                                if details["pr"]["state"] == "merged" {
                                    completed.push(pin.number);
                                } else if details["isInMergeQueue"] == true {
                                    queued_number = Some(pin.number);
                                    break;
                                }
                            }
                        }
                        if completed.len() == pins.len() {
                            return Ok(json!({
                                "status": "merged",
                                "completedNumbers": completed,
                            }));
                        }
                        if let Some(queued) = queued_number {
                            return Ok(json!({
                                "status": "queued",
                                "completedNumbers": completed,
                                "queuedNumber": queued,
                            }));
                        }
                        std::thread::sleep(poll_delay);
                    }
                    return Ok(json!({
                        "status": "partial",
                        "completedNumbers": completed,
                    }));
                }
                Err(err) if is_endpoint_unavailable(&err) => {}
                Err(err) => return Err(err),
            }
        }

        // Fallback: bottom-up merge/enqueue, stopping cleanly if a layer enters the merge queue.
        let mut completed = Vec::new();
        for (index, pin) in pins.iter().enumerate() {
            let retarget_children = |service: &Self, merged_branch: &str| -> Result<(), String> {
                let children: Vec<&StackLayerPin> = pins[index + 1..]
                    .iter()
                    .filter(|candidate| {
                        by_number[&candidate.number]["pr"]["baseBranch"].as_str()
                            == Some(merged_branch)
                    })
                    .collect();
                for child in children {
                    let child_base = by_number[&child.number]["pr"]["baseBranch"]
                        .as_str()
                        .unwrap_or("");
                    if child_base == root_base {
                        continue;
                    }
                    service
                        .edit_pr(&json!({
                            "projectLocation": params["projectLocation"],
                            "forgeAccount": params["forgeAccount"],
                            "forgeRepository": params["forgeRepository"],
                            "prNumber": child.number,
                            "baseBranch": root_base,
                        }))
                        .map_err(|err| {
                            format!(
                                "Merged PR #{}, but failed to retarget PR #{} to {root_base}: {err}",
                                pin.number, child.number
                            )
                        })?;
                }
                Ok(())
            };
            if by_number[&pin.number]["pr"]["state"] == "merged" {
                completed.push(pin.number);
                retarget_children(self, &pin.head_branch)?;
                continue;
            }
            let merge_params = json!({
                "projectLocation": params["projectLocation"],
                "forgeAccount": params["forgeAccount"],
                "forgeRepository": params["forgeRepository"],
                "prNumber": pin.number,
                "method": method,
                "expectedHeadSha": pin.head_sha,
                "admin": false,
            });
            self.merge_pr(&merge_params)?;
            let details = self.get_pr_details(&json!({
                "projectLocation": params["projectLocation"],
                "forgeAccount": params["forgeAccount"],
                "forgeRepository": params["forgeRepository"],
                "prNumber": pin.number,
            }))?;
            if details["isInMergeQueue"] == true || details["pr"]["isInMergeQueue"] == true {
                return Ok(json!({
                    "status": "queued",
                    "completedNumbers": completed,
                    "queuedNumber": pin.number,
                }));
            }
            if details["pr"]["state"] == "merged" {
                completed.push(pin.number);
                retarget_children(self, &pin.head_branch)?;
            } else {
                return Ok(json!({
                    "status": "partial",
                    "completedNumbers": completed,
                }));
            }
        }

        Ok(json!({
            "status": "merged",
            "completedNumbers": completed,
        }))
    }
}

/// The remote's URL, pointed at the pull requests' repository when `gh` named
/// another one, such as a fork's parent. Restack reads and pushes there.
pub(super) fn url_of_repository(url: &str, repo: &ResolvedRepo) -> Result<String, String> {
    let Some(named) = parse_forge_remote(url, &repo.remote) else {
        return Ok(url.to_owned());
    };
    if named.path.eq_ignore_ascii_case(&repo.repository) {
        return Ok(url.to_owned());
    }
    let bare = url.trim_end_matches('/');
    let bare = bare.strip_suffix(".git").unwrap_or(bare);
    bare.len()
        .checked_sub(named.path.len())
        .and_then(|start| Some((bare.get(..start)?, bare.get(start..)?)))
        .filter(|(_, path)| path.eq_ignore_ascii_case(&named.path))
        .map(|(prefix, _)| format!("{prefix}{}.git", repo.repository))
        .ok_or_else(|| "Could not read git remote URL for restacking.".to_owned())
}

/// Branches many pull requests share. Merging one into another is a release, so the
/// pull requests that target it keep it as their base. Mirrors `SHARED_BRANCH` in
/// `src/shared/prStacks.ts`.
fn is_shared_branch(branch: &str) -> bool {
    let branch = branch.to_ascii_lowercase();
    matches!(
        branch.as_str(),
        "main"
            | "master"
            | "trunk"
            | "dev"
            | "develop"
            | "development"
            | "next"
            | "staging"
            | "production"
            | "release"
            | "releases"
    ) || ["release/", "release-", "releases/", "releases-"]
        .iter()
        .any(|prefix| branch.len() > prefix.len() && branch.starts_with(prefix))
}

fn find_merged_parent<'a>(summaries: &'a [Value], base_branch: &str) -> Option<&'a Value> {
    if is_shared_branch(base_branch) {
        return None;
    }
    let has_open_pr = summaries.iter().any(|s| {
        s["headBranch"].as_str() == Some(base_branch)
            && is_open_like(s["pr"]["state"].as_str().unwrap_or(""))
    });
    if has_open_pr {
        return None;
    }
    summaries
        .iter()
        .filter(|s| s["pr"]["state"] == "merged" && s["headBranch"].as_str() == Some(base_branch))
        .max_by_key(|s| s["pr"]["number"].as_u64().unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::find_merged_parent;

    fn merged(number: u64, head: &str, base: &str) -> Value {
        json!({ "headBranch": head, "pr": { "number": number, "state": "merged", "baseBranch": base } })
    }

    #[test]
    fn a_release_never_replaces_the_base_of_a_stack() {
        for shared in [
            "main",
            "develop",
            "dev",
            "Staging",
            "release/2.4",
            "release-3",
        ] {
            let summaries = [merged(1, shared, "main")];
            assert!(find_merged_parent(&summaries, shared).is_none(), "{shared}");
        }
    }

    #[test]
    fn a_merged_layer_hands_its_base_to_the_layer_above() {
        for layer in ["feature", "develop-login"] {
            let summaries = [merged(1, layer, "dev")];
            assert!(find_merged_parent(&summaries, layer).is_some(), "{layer}");
        }
    }
}
