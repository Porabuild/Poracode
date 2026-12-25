//! Shared session worker plumbing.

use super::*;

pub(super) enum WorkerCommand {
    Prompt {
        turn_id: String,
        prompt: String,
        segments: Option<Value>,
        settings: Option<Box<CodexPromptSettings>>,
        turn_config: Option<Box<Value>>,
        claude_mcp: Option<Value>,
    },
    Rollback {
        revert: Revert,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    HydrateGoal {
        goal: Value,
    },
    PipeReady,
    Close,
}

/// One step of reverting a provider conversation.
pub(super) enum Revert {
    /// Drop the newest turns.
    Turns(u64),
    /// Describe dropping the newest turns without applying it.
    Plan(u64),
    /// Apply a planned drop.
    Anchor(Value),
}

pub(super) fn wake_pipe_worker(tx: &mpsc::Sender<WorkerCommand>, pending: &AtomicBool) {
    if !pending.swap(true, Ordering::AcqRel) {
        let _ = tx.send(WorkerCommand::PipeReady);
    }
}

pub(super) fn install_pipe_wake(
    core: &PipeStreamCore,
    tx: mpsc::Sender<WorkerCommand>,
) -> Arc<AtomicBool> {
    let pending = Arc::new(AtomicBool::new(false));
    let signal = Arc::clone(&pending);
    let _ = core
        .wake
        .set(Box::new(move || wake_pipe_worker(&tx, &signal)));
    pending
}

pub(super) fn pipe_has_data(core: &PipeStreamCore) -> bool {
    let state = lock_unpoisoned(&core.state);
    state.newlines > 0 || state.eof || state.error.is_some()
}

pub(super) type CancelSessionFn =
    Box<dyn Fn(&ExecdPipeWriter, Option<&str>, Option<&str>) -> Result<(), String> + Send + Sync>;

pub(super) type SteerSessionFn = Box<
    dyn Fn(
            &ExecdPipeWriter,
            Option<&str>,
            &str,
            &str,
            Option<&Value>,
            Option<&Value>,
        ) -> Result<(), String>
        + Send
        + Sync,
>;

pub(super) type RollbackSessionFn = Box<dyn Fn(u64) -> Result<(), String> + Send + Sync>;

pub(super) type CreateAnchorFn = Box<dyn Fn(u64) -> Result<Option<Value>, String> + Send + Sync>;

pub(super) type RestoreAnchorFn = Box<dyn Fn(&Value) -> Result<(), String> + Send + Sync>;

pub(super) type GoalSessionFn = Box<dyn Fn(&str, Option<&str>) -> Result<(), String> + Send + Sync>;

/// The version of the CLI a launch is about to run, inside the distribution
/// when it runs in one. `None` when it cannot be read.
pub(crate) fn launch_cli_version(
    command: &str,
    env: &BTreeMap<String, String>,
    wsl: Option<&super::super::wsl_launch::WslTarget>,
) -> Option<String> {
    use super::super::binary_exec;

    let args = vec!["--version".to_owned()];
    let (program, args, cwd, env) = match wsl {
        Some(target) => {
            let launch = target.process(command, &args, env).ok()?;
            (launch.program, launch.args, Some(launch.cwd), launch.env)
        }
        None => {
            let (program, args) = binary_exec::resolve_launch_command(command, &args);
            (program, args, None, env.clone())
        }
    };
    let mut probe = binary_exec::hidden_command(program);
    probe.args(args).envs(env);
    if let Some(cwd) = cwd {
        probe.current_dir(cwd);
    }
    let output = binary_exec::run_command_with_timeout(probe, Duration::from_secs(10)).ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
        .and_then(|text| super::super::detection::binary::extract_semver_like(&text))
}

pub(super) fn spawn_pipe_for_config(
    execd: &ExecdClient,
    scope_prefix: &str,
    command: &str,
    args: Vec<String>,
    config: &ProviderSessionConfig,
    extra_env: BTreeMap<String, String>,
) -> Result<ExecdPipeIo, String> {
    let params = pipe_params_for_config(scope_prefix, command, args, config, extra_env)?;
    ExecdPipeIo::open(execd, params)
}

/// The launch [`spawn_pipe_for_config`] opens, for a lane that asks for more
/// than the protocol pipes.
pub(super) fn pipe_params_for_config(
    scope_prefix: &str,
    command: &str,
    args: Vec<String>,
    config: &ProviderSessionConfig,
    extra_env: BTreeMap<String, String>,
) -> Result<ExecdStartParams, String> {
    // A distribution gets only what the launch adds, not the host environment.
    let mut env = match &config.wsl {
        Some(_) => BTreeMap::new(),
        None => super::super::binary_exec::collect_sanitized_env_with_merged_path(),
    };
    for (k, v) in &config.env {
        // Windows reads names without regard to case, so an inherited spelling
        // would otherwise survive the override.
        if cfg!(windows) {
            env.retain(|key, _| !key.eq_ignore_ascii_case(k));
        }
        env.insert(k.clone(), v.clone());
    }
    super::super::detection_usage::apply_base_spawn_env(&config.provider_id, &mut env);
    for (k, v) in extra_env {
        env.retain(|key, _| !key.eq_ignore_ascii_case(&k));
        env.insert(k, v);
    }
    super::super::binary_exec::bypass_proxy_for_loopback(&mut env);
    let args = [config.args_prefix.clone(), args, config.args_suffix.clone()].concat();
    let (program, args, cwd, env) = match &config.wsl {
        Some(target) => {
            let launch = target.process(command, &args, &env)?;
            (launch.program, launch.args, launch.cwd, launch.env)
        }
        None => {
            let (program, args) = super::super::binary_exec::resolve_launch_command(command, &args);
            (program, args, config.cwd.clone(), env)
        }
    };
    let mut params =
        ExecdStartParams::new(format!("{scope_prefix}:{}", config.thread_id), program, cwd);
    params.mode = StartMode::Pipe;
    params.args = args;
    params.env = env;
    Ok(params)
}
