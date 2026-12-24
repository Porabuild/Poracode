//! Utility runs (titles, commit messages, judging): one prompt and one answer
//! through the agent's non-interactive command. They never open a session, so
//! no thread approval policy, app tool or saved conversation is involved.
//!
//! Each agent describes its command in `one_shot/<kind>.rs`; this file owns
//! the environment, working directory, limits and process lifetime.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use super::super::binary_exec;
use super::super::detection::providers::launch_command;
use super::super::wsl_launch::WslTarget;

mod antigravity;
mod claude;
mod codex;
mod commandcode;
mod copilot;
mod deepseek;
mod devin;
mod factory;
mod fx;
mod gemini;
mod grok;
mod kimi;
mod muse;
mod opencode;
mod pi;
mod qoder;
mod qwen;

/// Windows refuses longer command lines; a shorter prompt attempt may fit.
const WINDOWS_ARGV_BUDGET: usize = 28_000;
/// The refusal of a prompt that does not fit the agent's command line.
pub(crate) const PROMPT_TOO_LONG: &str = "The prompt is too long for this agent's command line.";

/// What the run may see and touch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OneShotLane {
    /// Runs in the project directory.
    Project,
    /// Reads the project and nothing else.
    ReadOnlyWorkspace,
    /// No tools and no project; the agent must support it.
    TextOnly,
    /// No tools where the agent supports that, and never in the project.
    Detached,
}

/// The model controls the caller picked. Absent means "not chosen".
#[derive(Clone, Debug, Default)]
pub(crate) struct OneShotSelection {
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
    pub(crate) fast: Option<bool>,
    pub(crate) thinking: Option<bool>,
    pub(crate) context_size: Option<String>,
}

/// What a selected provider profile changes about a launch.
#[derive(Clone, Debug, Default)]
pub(crate) struct ProviderProfile {
    pub(crate) env: BTreeMap<String, String>,
    /// Arguments that select the profile, ahead of the command's own.
    pub(crate) args: Vec<String>,
    pub(crate) command: Option<String>,
    /// The one model a profile serves, when it serves only one.
    pub(crate) model: Option<String>,
}

/// Reads the profile a `kind:profile` selection names.
pub(crate) trait OneShotProfiles: Send + Sync {
    fn one_shot_profile(
        &self,
        kind: &str,
        profile: &str,
        cwd: &str,
    ) -> Result<ProviderProfile, String>;
}

#[derive(Clone, Debug)]
pub(crate) struct OneShotRequest {
    /// Base provider id, without a profile suffix.
    pub(crate) kind: String,
    pub(crate) cwd: String,
    pub(crate) selection: OneShotSelection,
    /// The saved session the prompt is asked of.
    pub(crate) resume: Option<String>,
    pub(crate) prompt: String,
    pub(crate) lane: OneShotLane,
    pub(crate) profile: ProviderProfile,
}

/// What a command builder is given, already validated.
pub(super) struct OneShotCall<'a> {
    /// Empty when the agent picks its own default.
    pub(super) model: &'a str,
    /// Never empty when present.
    pub(super) effort: Option<&'a str>,
    pub(super) fast: Option<bool>,
    pub(super) prompt: &'a str,
    pub(super) lane: OneShotLane,
    /// The model belongs to the selected profile.
    pub(super) pinned: bool,
    /// The CLI about to run and its environment, for what it must be asked.
    pub(super) command: &'a str,
    pub(super) env: &'a BTreeMap<String, String>,
    pub(super) wsl: bool,
}

#[derive(Default)]
pub(super) struct OneShotCommand {
    pub(super) args: Vec<String>,
    pub(super) env: BTreeMap<String, String>,
    pub(super) stdin: String,
    /// Files the command reads, removed once it exits.
    pub(super) staged: Option<tempfile::TempDir>,
    /// Drops startup chatter the agent prints ahead of its answer.
    pub(super) clean: Option<fn(&str) -> &str>,
}

impl OneShotCommand {
    pub(super) fn new<const N: usize>(args: [&str; N]) -> Self {
        Self {
            args: args.map(str::to_owned).to_vec(),
            ..Self::default()
        }
    }

    pub(super) fn push<const N: usize>(&mut self, args: [&str; N]) {
        self.args.extend(args.map(str::to_owned));
    }

    pub(super) fn flag(&mut self, flag: &str, value: Option<&str>) {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            self.push([flag, value]);
        }
    }
}

pub(super) enum OneShotRun {
    /// A print-mode command; its stdout is the answer.
    Command(fn(&OneShotCall<'_>) -> Result<OneShotCommand, String>),
    /// An agent whose only tool-free generation is a local server request.
    Server(fn(&ServerRun<'_>) -> Result<String, String>),
}

/// The cheaper model and effort an agent's thread titles use when the user
/// picked none. Mirrors the title defaults its renderer plugin registers.
pub(crate) struct TitleModel {
    pub(crate) model: &'static str,
    /// Empty when the agent has no preference.
    pub(crate) effort: &'static str,
}

pub(super) struct OneShotProvider {
    /// Model used when the caller names none.
    pub(super) default_model: Option<&'static str>,
    /// What the host asks for a thread title; `None` leaves it to the catalog.
    pub(super) title: Option<TitleModel>,
    /// The agent chooses a model itself when none is named.
    pub(super) implicit_model: bool,
    pub(super) effort: bool,
    pub(super) fast: bool,
    /// Effort and Fast are part of the model id. A run takes the ones the user
    /// picked; the host adds no effort of its own.
    pub(super) variant_controls: bool,
    pub(super) text_only: bool,
    /// The [`OneShotLane::ReadOnlyWorkspace`] command is enforced by the agent,
    /// so it may be run on a checkout nobody trusts.
    pub(super) read_only_workspace: bool,
    /// The arguments that reopen a saved session, for a prompt about it.
    pub(super) resume: Option<fn(&str) -> Vec<String>>,
    /// The agent cannot be held back from a project it starts in.
    pub(super) detached: bool,
    /// The agent is asked again with a smaller prompt after any failure, not
    /// only when the command line could not carry the prompt.
    pub(super) retries_any_failure: bool,
    pub(super) run: OneShotRun,
}

impl OneShotProvider {
    pub(super) const fn command(
        default_model: Option<&'static str>,
        build: fn(&OneShotCall<'_>) -> Result<OneShotCommand, String>,
    ) -> Self {
        Self {
            default_model,
            title: None,
            implicit_model: false,
            effort: false,
            fast: false,
            variant_controls: false,
            text_only: false,
            read_only_workspace: false,
            resume: None,
            detached: false,
            retries_any_failure: false,
            run: OneShotRun::Command(build),
        }
    }
}

pub(super) struct ServerRun<'a> {
    pub(super) execd: &'a crate::native_supervisor::execd_client::ExecdClient,
    pub(super) kind: &'a str,
    pub(super) command: &'a str,
    pub(super) args: &'a [String],
    pub(super) env: &'a BTreeMap<String, String>,
    pub(super) cwd: &'a str,
    pub(super) wsl: Option<WslTarget>,
    pub(super) model: &'a str,
    pub(super) effort: Option<&'a str>,
    pub(super) prompt: &'a str,
    pub(super) cancel: &'a AtomicBool,
    pub(super) timeout: Duration,
}

fn provider(kind: &str) -> Option<&'static OneShotProvider> {
    Some(match kind {
        "antigravity" => &antigravity::PROVIDER,
        "claude" => &claude::PROVIDER,
        "codex" => &codex::PROVIDER,
        "commandcode" => &commandcode::PROVIDER,
        "copilot" => &copilot::PROVIDER,
        "deepseek" => &deepseek::PROVIDER,
        "devin" => &devin::PROVIDER,
        "factory" => &factory::PROVIDER,
        "fx" => &fx::PROVIDER,
        "gemini" => &gemini::PROVIDER,
        "grok" => &grok::PROVIDER,
        "kimi" => &kimi::PROVIDER,
        "muse" => &muse::PROVIDER,
        "opencode" => &opencode::PROVIDER,
        "pi" => &pi::PROVIDER,
        "qoder" => &qoder::PROVIDER,
        "qwen" => &qwen::PROVIDER,
        _ => return None,
    })
}

/// The title model declared by the agent of `agent_kind` (`kind[:profile]`).
pub(crate) fn title_model(agent_kind: &str) -> Option<&'static TitleModel> {
    provider(base_kind(agent_kind))?.title.as_ref()
}

/// Whether the agent of `agent_kind` can be held to reading its workspace.
pub(crate) fn reads_workspace_only(agent_kind: &str) -> bool {
    provider(base_kind(agent_kind)).is_some_and(|provider| provider.read_only_workspace)
}

/// Whether any failure of the agent of `agent_kind` is worth a smaller prompt.
pub(crate) fn retries_any_failure(agent_kind: &str) -> bool {
    provider(base_kind(agent_kind)).is_some_and(|provider| provider.retries_any_failure)
}

/// Whether a run by the agent of `agent_kind` accepts an effort.
pub(crate) fn takes_effort(agent_kind: &str) -> bool {
    provider(base_kind(agent_kind)).is_some_and(|provider| provider.effort)
}

fn base_kind(agent_kind: &str) -> &str {
    agent_kind
        .split_once(':')
        .map_or(agent_kind, |(kind, _)| kind)
}

/// Run one utility prompt and return the agent's answer.
pub(crate) fn run(
    execd: &crate::native_supervisor::execd_client::ExecdClient,
    request: &OneShotRequest,
    binary: &str,
    cancel: &Arc<AtomicBool>,
    timeout: Duration,
) -> Result<String, String> {
    let kind = request.kind.as_str();
    let label =
        super::super::detection_usage::find_detection_spec(kind).map_or(kind, |spec| spec.label);
    let provider =
        provider(kind).ok_or_else(|| format!("{label} does not support one-shot generation"))?;
    let lane = match request.lane {
        OneShotLane::TextOnly if !provider.text_only => {
            return Err(format!(
                "{label} does not support text-only one-shot generation"
            ));
        }
        OneShotLane::Detached if provider.text_only => OneShotLane::TextOnly,
        lane => lane,
    };

    let selection = &request.selection;
    let effort = selection
        .effort
        .as_deref()
        .filter(|value| !value.is_empty());
    let pinned = request.profile.model.as_deref();
    let chosen = selection
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());
    if let (Some(pinned), Some(chosen)) = (pinned, chosen)
        && pinned != chosen
    {
        return Err(format!(
            "This local profile serves only \"{pinned}\", not \"{chosen}\"."
        ));
    }
    // A single-model profile takes no model controls.
    let takes = |control: bool| (control || provider.variant_controls) && pinned.is_none();
    let unsupported = (effort.is_some() && !takes(provider.effort))
        || (selection.fast == Some(true) && !takes(provider.fast))
        || selection.thinking.is_some()
        || selection
            .context_size
            .as_deref()
            .is_some_and(|value| !value.is_empty());
    if unsupported {
        return Err("The selected model options are not supported here.".to_owned());
    }
    let resume = match &request.resume {
        Some(session) => {
            let reopen = provider
                .resume
                .ok_or_else(|| format!("{label} cannot summarize a saved session"))?;
            Some(reopen(session))
        }
        None => None,
    };
    let model = match pinned.or(chosen).or(provider.default_model) {
        Some(model) => model,
        None if provider.implicit_model => "",
        None => return Err(format!("No default one-shot model configured for {label}")),
    };

    let wsl = WslTarget::select(
        &serde_json::Value::Null,
        &serde_json::Value::Null,
        &request.cwd,
    )?;
    // A saved session is found from the project it was started in.
    let detached = matches!(lane, OneShotLane::Detached | OneShotLane::TextOnly)
        || (provider.detached && resume.is_none() && lane != OneShotLane::ReadOnlyWorkspace);
    let scratch = if detached && wsl.is_none() {
        Some(tempfile::tempdir().map_err(|error| error.to_string())?)
    } else {
        None
    };
    let cwd = match (&wsl, &scratch) {
        (Some(_), _) if detached => "/tmp".to_owned(),
        (Some(target), _) => target.cwd.clone(),
        (None, Some(dir)) => dir.path().to_string_lossy().into_owned(),
        (None, None) => request.cwd.clone(),
    };
    let wsl = wsl.map(|target| WslTarget {
        cwd: cwd.clone(),
        ..target
    });

    // A distribution gets only what the launch adds, not the host environment.
    let mut env = match &wsl {
        Some(_) => BTreeMap::new(),
        None => binary_exec::collect_sanitized_env_with_merged_path(),
    };
    if wsl.is_none() {
        // The project's shell, also when the command runs in a scratch folder.
        super::super::detection::binary::project_env::apply(&mut env, &request.cwd);
    }
    override_env(&mut env, &request.profile.env);
    super::super::detection_usage::apply_base_spawn_env(kind, &mut env);
    let command_name = launch_command(
        kind,
        request
            .profile
            .command
            .as_deref()
            .filter(|command| !command.trim().is_empty())
            .unwrap_or(binary),
        wsl.as_ref(),
    )?;
    let command_name = command_name.as_str();

    let build = match provider.run {
        OneShotRun::Server(run) => {
            binary_exec::bypass_proxy_for_loopback(&mut env);
            return run(&ServerRun {
                execd,
                kind,
                command: command_name,
                args: &request.profile.args,
                env: &env,
                cwd: &cwd,
                wsl,
                model,
                effort,
                prompt: &request.prompt,
                cancel,
                timeout,
            });
        }
        OneShotRun::Command(build) => build,
    };
    let command = build(&OneShotCall {
        model,
        effort,
        fast: selection.fast,
        prompt: &request.prompt,
        lane,
        pinned: pinned.is_some(),
        wsl: wsl.is_some(),
        command: command_name,
        env: &env,
    })?;
    override_env(&mut env, &command.env);
    binary_exec::bypass_proxy_for_loopback(&mut env);
    let mut args = request.profile.args.clone();
    args.extend(resume.into_iter().flatten());
    args.extend(command.args.iter().cloned());

    let prompt_in_args = args.contains(&request.prompt);
    if prompt_in_args
        && cfg!(windows)
        && args.iter().map(|arg| arg.len() + 3).sum::<usize>() > WINDOWS_ARGV_BUDGET
    {
        return Err(PROMPT_TOO_LONG.to_owned());
    }
    let (mut process, is_wsl) = match &wsl {
        Some(target) => {
            let launch = target.process(command_name, &args, &env)?;
            let mut process = binary_exec::hidden_command(&launch.program);
            process
                .args(&launch.args)
                .current_dir(&launch.cwd)
                .envs(&launch.env);
            (process, true)
        }
        None => {
            // Some shims damage arguments; the agent says what to run instead.
            let command_name = match super::terminal_provider(kind)
                .and_then(|terminal| terminal.executable)
                .zip(binary_exec::resolve_binary(command_name))
            {
                Some((executable, path)) => executable(path).to_string_lossy().into_owned(),
                None => command_name.to_owned(),
            };
            let command_name = command_name.as_str();
            // A shell would read the prompt as part of its command line.
            if prompt_in_args && binary_exec::launches_through_shell(command_name) {
                return Err(format!(
                    "{label} is installed as a script that cannot safely receive a prompt. \
                     Point Poracode at the agent's executable."
                ));
            }
            let (program, args) = binary_exec::resolve_launch_command(command_name, &args);
            let mut process = binary_exec::hidden_command(program);
            process.args(args).current_dir(&cwd);
            (process, false)
        }
    };
    if !is_wsl {
        process.env_clear().envs(&env);
    }

    let output = run_cancellable(process, timeout, command.stdin.as_bytes(), cancel)?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stdout = command
        .clean
        .map_or(&*stdout, |clean| clean(&stdout))
        .trim();
    if output.status.success() && !stdout.is_empty() {
        return Ok(stdout.to_owned());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(match stderr.trim() {
        "" => format!(
            "Agent exited with code {}",
            output.status.code().unwrap_or(-1)
        ),
        stderr => stderr.to_owned(),
    })
}

/// Windows reads variable names without regard to case, so an override has to
/// replace every spelling.
fn override_env(env: &mut BTreeMap<String, String>, overrides: &BTreeMap<String, String>) {
    for (key, value) in overrides {
        if cfg!(windows) {
            env.retain(|existing, _| !existing.eq_ignore_ascii_case(key));
        }
        env.insert(key.clone(), value.clone());
    }
}

fn run_cancellable(
    command: std::process::Command,
    timeout: Duration,
    input: &[u8],
    cancel: &AtomicBool,
) -> Result<std::process::Output, String> {
    let notify = tokio::sync::Notify::new();
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(Ordering::Acquire) {
                if cancel.load(Ordering::Acquire) {
                    notify.notify_one();
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        });
        let result = binary_exec::run_command_with_input(command, timeout, input, &notify);
        done.store(true, Ordering::Release);
        result
    })
    .map_err(|error| match error.as_str() {
        "Command cancelled" => "one-shot prompt cancelled".to_owned(),
        "Command timed out" => "Agent timed out".to_owned(),
        _ => error,
    })
}

/// A file a staged command reads, as the agent's own side names it.
pub(super) fn agent_path(path: &Path, wsl: bool) -> Result<String, String> {
    let path = path
        .to_str()
        .ok_or_else(|| "The staged file path is not valid UTF-8.".to_owned())?;
    if wsl {
        super::super::wsl::windows_path_to_wsl_mnt(path)
            .ok_or_else(|| "The staged file is not reachable from WSL.".to_owned())
    } else {
        Ok(path.to_owned())
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests;
