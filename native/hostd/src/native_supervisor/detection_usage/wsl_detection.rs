//! Agent detection inside WSL distributions: one script per distribution finds
//! every agent, reads its version and checks its credentials.

use std::sync::Arc;

use super::super::detection::probe_scope::{self, ProbeDistro};
use super::*;

/// A stopped distro boots before its first command answers.
#[cfg(windows)]
const WSL_START_ALLOWANCE: Duration = Duration::from_secs(15);

/// The user's login shell environment in a distribution. A CLI installed by a
/// version or package manager is only on that `PATH`.
pub(super) type LoginEnv = BTreeMap<String, String>;

/// Runs a POSIX script in a distribution and returns what it printed.
pub(super) type ScriptRunner<'a> = dyn Fn(&str, &str) -> Option<String> + 'a;

#[cfg(windows)]
pub(in crate::native_supervisor) fn run_wsl_script(distro: &str, script: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    let system = super::super::binary_exec::wsl_system_directory().ok()?;
    let mut cmd = Command::new(system.join("wsl.exe"));
    // The script travels on stdin: many agents overrun a Windows command line.
    cmd.args(["-d", distro, "--exec", "/bin/sh", "-s"])
        .env_remove("WSLENV")
        .env_remove("PATH")
        .current_dir(&system);
    cmd.creation_flags(super::super::binary_exec::CREATE_NO_WINDOW);
    let output = super::super::binary_exec::run_command_with_input(
        cmd,
        VERSION_PROBE_TIMEOUT + WSL_START_ALLOWANCE,
        script.as_bytes(),
        &tokio::sync::Notify::new(),
    )
    .ok()?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// One agent to look for in a distribution.
pub(super) struct WslAgent {
    pub(super) spec: Option<&'static AgentDetectionSpec>,
    /// A profile or custom agent, configured as this distribution runs it.
    instance: Option<ConfiguredAgentInstance>,
}

impl WslAgent {
    pub(super) fn builtin(spec: &'static AgentDetectionSpec) -> Self {
        Self {
            spec: Some(spec),
            instance: None,
        }
    }

    pub(super) fn kind(&self) -> &str {
        match (&self.instance, self.spec) {
            (Some(instance), _) => &instance.kind,
            (None, Some(spec)) => spec.kind,
            (None, None) => "",
        }
    }

    fn label(&self) -> &str {
        match (&self.instance, self.spec) {
            (Some(instance), _) => &instance.label,
            (None, Some(spec)) => spec.label,
            (None, None) => "",
        }
    }
}

/// Everything detection looks for in one distribution, narrowed to `scope`.
pub(super) fn wsl_agents(
    specs: &[&'static AgentDetectionSpec],
    instances: Vec<ConfiguredAgentInstance>,
    scope: Option<&BTreeSet<String>>,
) -> Vec<WslAgent> {
    let mut agents: Vec<WslAgent> = specs.iter().map(|spec| WslAgent::builtin(spec)).collect();
    for instance in instances {
        if scope.is_some_and(|filter| !filter.contains(&instance.kind))
            || super::super::claude_profile::lacks_wsl_support(&instance.driver)
        {
            continue;
        }
        let spec = find_detection_spec(&instance.driver);
        if spec.is_some() || instance.driver == "acp-generic" {
            agents.push(WslAgent {
                spec,
                instance: Some(instance),
            });
        }
    }
    agents
}

pub(in crate::native_supervisor) fn quote_posix_sh(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

pub(super) fn is_wsl_provider_path(path: &str) -> bool {
    path.starts_with('/') && !path.starts_with("/mnt/") && !path.chars().any(char::is_control)
}

/// The script block that reports one agent as `__PORA_<idx>|found|path|version|auth`.
/// Blocks run side by side, so a slow CLI does not add its wait to the others.
fn agent_block(idx: usize, agent: &WslAgent) -> String {
    let mut script = String::from("( p=\"\"; v=\"\"; a=\"unknown\";\n");
    let mut lookup = |bin: &str| {
        let q = quote_posix_sh(bin);
        script.push_str(&format!(
            "if [ -z \"$p\" ]; then p=$(command -v {q} 2>/dev/null || true); fi\n"
        ));
    };
    if let Some(bin) = agent.instance.as_ref().and_then(|i| i.binary.as_deref())
        && !bin.starts_with('-')
    {
        lookup(bin);
    }
    if let Some(spec) = agent.spec {
        for managed in managed_install(spec.kind).map_or(&[][..], |install| install.wsl_home) {
            let q = quote_posix_sh(managed);
            script.push_str(&format!(
                "if [ -z \"$p\" ] && [ -x \"$HOME\"/{q} ]; then p=\"$HOME\"/{q}; fi\n"
            ));
        }
        for bin in spec.binaries {
            let q = quote_posix_sh(bin);
            script.push_str(&format!(
                "if [ -z \"$p\" ]; then p=$(command -v {q} 2>/dev/null || true); fi\n"
            ));
        }
    }
    script.push_str("case \"$p\" in \"\"|/mnt/*) p=\"\" ;; /*) [ -f \"$p\" ] && [ -x \"$p\" ] || p=\"\" ;; *) p=\"\" ;; esac\n");
    script.push_str("if [ -n \"$p\" ]; then\n");
    if let Some(spec) = agent.spec {
        let env_prefix: String = spec
            .base_spawn_env
            .iter()
            .map(|(k, v)| format!("{k}={} ", quote_posix_sh(v)))
            .collect();
        let ver_args: String = spec
            .version_args
            .iter()
            .map(|a| quote_posix_sh(a))
            .collect::<Vec<_>>()
            .join(" ");
        let limit = VERSION_PROBE_TIMEOUT.as_secs();
        script.push_str(&format!(
            "  if command -v timeout >/dev/null 2>&1; then raw=$({env_prefix}timeout {limit} \"$p\" {ver_args} 2>&1 </dev/null || true); else raw=$({env_prefix}\"$p\" {ver_args} 2>&1 </dev/null || true); fi\n"
        ));
        script.push_str("  v=$(printf '%s' \"$raw\" | tr '\\r\\n|' '   ' | cut -c1-120)\n");
    }
    // A profile signs in under its own home, so the default account's files and
    // variables say nothing about it.
    if let Some(spec) = agent.spec.filter(|_| agent.instance.is_none()) {
        for var in spec.auth_env_vars {
            script.push_str(&format!(
                "  if [ -n \"${{{var}:-}}\" ]; then a=\"authenticated\"; fi\n"
            ));
        }
        for file in spec.auth_files {
            let qf = quote_posix_sh(file);
            script.push_str(&format!(
                "  if [ \"$a\" != \"authenticated\" ] && [ -f \"$HOME\"/{qf} ] && [ -s \"$HOME\"/{qf} ]; then a=\"authenticated\"; fi\n"
            ));
        }
    }
    script.push_str(&format!(
        "  printf '__PORA_{idx}|1|%s|%s|%s\\n' \"$p\" \"$v\" \"$a\"\nelse\n  printf '__PORA_{idx}|0|||missing\\n'\nfi ) &\n"
    ));
    script
}

struct Found {
    path: Option<String>,
    version: Option<String>,
    auth_state: String,
}

fn parse_batch(text: &str) -> HashMap<usize, Found> {
    let mut rows = HashMap::new();
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("__PORA_") else {
            continue;
        };
        let mut parts = rest.splitn(5, '|');
        let Some(idx) = parts.next().and_then(|s| s.parse::<usize>().ok()) else {
            continue;
        };
        let installed = parts.next() == Some("1");
        let path = parts
            .next()
            .map(str::trim)
            .filter(|s| installed && is_wsl_provider_path(s))
            .map(str::to_owned);
        let version = parts.next().and_then(extract_semver_like);
        let auth_state = parts
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown")
            .to_owned();
        rows.insert(
            idx,
            Found {
                path,
                version,
                auth_state,
            },
        );
    }
    rows
}

/// Put the login shell's Linux directories ahead of the fixed fallbacks. Windows
/// drive entries hold Windows shims, which would hide a Linux install.
pub(in crate::native_supervisor) fn login_path_prefix(login_env: &LoginEnv) -> String {
    let linux: Vec<&str> = login_env.get("PATH").map_or_else(Vec::new, |path| {
        path.split(':')
            .filter(|dir| dir.starts_with('/') && !dir.starts_with("/mnt/"))
            .collect()
    });
    if linux.is_empty() {
        String::new()
    } else {
        format!(
            "PATH={}:\"$PATH\"\nexport PATH\n",
            quote_posix_sh(&linux.join(":"))
        )
    }
}

/// Read once per detection: an install can change what the shell exports.
#[cfg(windows)]
pub(super) fn read_login_env(distro: &str) -> LoginEnv {
    super::super::git_workspace::wsl_full_login_env(distro).unwrap_or_default()
}

pub(super) fn probe_wsl_distro_batch(
    distro: &str,
    agents: &[WslAgent],
    disabled_agents: &BTreeSet<String>,
    login_env: &LoginEnv,
    run: &ScriptRunner<'_>,
) -> Vec<Value> {
    if agents.is_empty() || super::super::wsl::validate_distro_name(distro).is_err() {
        return Vec::new();
    }
    let mut script = String::from(super::super::wsl::WSL_PROVIDER_PATH);
    script.push_str(&login_path_prefix(login_env));
    let mut searched = false;
    for (idx, agent) in agents.iter().enumerate() {
        if !disabled_agents.contains(agent.kind()) {
            script.push_str(&agent_block(idx, agent));
            searched = true;
        }
    }
    script.push_str("wait\nexit 0\n");
    let mut found = if searched {
        run(distro, &script).map_or_else(HashMap::new, |text| parse_batch(&text))
    } else {
        HashMap::new()
    };
    agents
        .iter()
        .enumerate()
        .map(|(idx, agent)| {
            let mut status = if disabled_agents.contains(agent.kind()) {
                let mut status = json!({
                    "kind": agent.kind(),
                    "label": agent.label(),
                    "installed": true,
                    "authState": "unknown",
                });
                if let Some(spec) = agent.spec {
                    status["capabilities"] = build_spec_capabilities(spec);
                } else if let Some(instance) = &agent.instance {
                    status["capabilities"] = custom_agent_status(instance)["capabilities"].take();
                }
                status
            } else {
                let mut found = found.remove(&idx);
                if let (Some(found), Some(spec)) = (&mut found, agent.spec)
                    && agent.instance.is_none()
                    && found.path.is_some()
                    && spec.auth_env_vars.iter().any(|var| {
                        login_env
                            .get(*var)
                            .is_some_and(|value| !value.trim().is_empty())
                    })
                {
                    // The value stays on this side of the command line.
                    "authenticated".clone_into(&mut found.auth_state);
                }
                found_status(agent, found)
            };
            status["envKind"] = json!("wsl");
            status["envDistro"] = json!(distro);
            status
        })
        .collect()
}

/// A custom agent's static description, before anything runs it.
fn custom_agent_status(instance: &ConfiguredAgentInstance) -> Value {
    let mut unprobed = instance.clone();
    unprobed.binary = None;
    probe_acp_generic(&unprobed)
}

fn found_status(agent: &WslAgent, found: Option<Found>) -> Value {
    let (path, version, auth_state) = found.map_or((None, None, "missing".to_owned()), |found| {
        (found.path, found.version, found.auth_state)
    });
    let installed = path.is_some();
    let mut status = match (agent.spec, &agent.instance) {
        (Some(spec), _) => {
            let mut caps = build_spec_capabilities(spec);
            if let Some(wsl_modes) = spec.wsl_presentation_modes {
                caps["presentationModes"] = json!(wsl_modes);
            }
            let mut status = json!({
                "kind": agent.kind(),
                "label": agent.label(),
                "authState": auth_state,
                "capabilities": caps,
            });
            if spec.auth_logout_supported {
                status["authLogoutSupported"] = json!(true);
            }
            if let Some(login) = spec.login_command {
                status["loginCommand"] = json!(login);
            }
            let update = build_update_value(spec);
            if update.as_object().is_some_and(|m| !m.is_empty()) {
                status["update"] = update;
            }
            status
        }
        (None, Some(instance)) => {
            let mut status = custom_agent_status(instance);
            status["authState"] = json!(if installed { "unknown" } else { "missing" });
            status
        }
        (None, None) => json!({}),
    };
    status["installed"] = json!(installed);
    if let Some(path) = path {
        status["executablePath"] = json!(path);
    }
    if let Some(version) = version {
        status["version"] = json!(version);
    }
    status
}

/// What later probes need to run inside `distro`. Without its login environment
/// they could not tell where the user's files are.
pub(super) fn probe_distro(distro: &str, login_env: LoginEnv) -> Option<Arc<ProbeDistro>> {
    let home = super::super::wsl::to_wsl_unc_path(distro, login_env.get("HOME")?).ok()?;
    Some(Arc::new(ProbeDistro {
        name: distro.to_owned(),
        env: login_env,
        home: PathBuf::from(home),
    }))
}

/// Finish every row side by side. `rows` lines up with `agents`.
#[cfg(windows)]
pub(super) fn finish_rows(
    rows: Vec<Value>,
    agents: &[WslAgent],
    finish: impl Fn(&WslAgent, Value) -> Option<Value> + Sync,
) -> Vec<Value> {
    let finish = &finish;
    thread::scope(|scope| {
        let running: Vec<_> = rows
            .into_iter()
            .zip(agents)
            .map(|(row, agent)| scope.spawn(move || finish(agent, row)))
            .collect();
        running
            .into_iter()
            .filter_map(|handle| handle.join().ok().flatten())
            .collect()
    })
}

pub(super) fn needs_probe(
    agent: &WslAgent,
    row: &Value,
    disabled_agents: &BTreeSet<String>,
) -> bool {
    row["installed"] == true && !disabled_agents.contains(agent.kind())
}

/// Run an installed agent's own probe inside the distribution, so its models,
/// account and sign-in state are the distribution's.
#[cfg(windows)]
pub(super) fn probe_installed(
    agent: &WslAgent,
    row: &mut Value,
    distro: &Arc<ProbeDistro>,
    base_dir: &Path,
    passive_startup: bool,
) {
    probe_installed_with(
        agent,
        row,
        distro,
        base_dir,
        |spec, bin, version, env, instance_env| {
            provider_overlay(spec, bin, version, env, instance_env, passive_startup)
        },
    );
}

pub(super) fn probe_installed_with(
    agent: &WslAgent,
    row: &mut Value,
    distro: &Arc<ProbeDistro>,
    base_dir: &Path,
    probe: impl FnOnce(
        &AgentDetectionSpec,
        Option<&Path>,
        Option<&str>,
        &BTreeMap<String, String>,
        Option<&BTreeMap<String, String>>,
    ) -> Option<ProviderStatusOverlay>,
) {
    let path = row["executablePath"].as_str().map(PathBuf::from);
    let version = row["version"].as_str().map(str::to_owned);
    let instance = agent.instance.as_ref();
    let Some(spec) = agent.spec else {
        if let Some(instance) = instance {
            let probed = probe_scope::run_in(Some(distro.clone()), || probe_acp_generic(instance));
            merge_custom_probe(row, probed);
        }
        return;
    };
    let (instance_env, local_model) = match instance {
        Some(instance) if instance.codex_home.is_some() || instance.codex_local => {
            let Ok(env) = codex_probe_env_in(instance, base_dir, Some(&distro.name)) else {
                return;
            };
            let model = instance
                .codex_local_model
                .clone()
                .filter(|_| instance.codex_local);
            (Some(env), model)
        }
        Some(instance) => (Some(instance.env.clone()), None),
        None => (None, None),
    };
    let mut probe_env = instance_env.clone().unwrap_or_default();
    apply_base_spawn_env(spec.kind, &mut probe_env);
    let overlay = probe_scope::run_in(Some(distro.clone()), || {
        probe(
            spec,
            path.as_deref(),
            version.as_deref(),
            &probe_env,
            instance_env.as_ref(),
        )
    });
    if let Some(overlay) = overlay {
        apply_probe_overlay(row, overlay, instance);
        if let Some(wsl_modes) = spec.wsl_presentation_modes {
            row["capabilities"]["presentationModes"] = json!(wsl_modes);
        }
    }
    apply_local_profile(row, instance, local_model.as_deref());
}

/// An SDK installs apart from its CLI, so every agent's row is offered,
/// installed or not. `probe` is given the agent's kind and profile variables.
pub(super) fn probe_sdk(
    agent: &WslAgent,
    row: &mut Value,
    distro: &Arc<ProbeDistro>,
    probe: impl FnOnce(&str, &mut Value, Option<&BTreeMap<String, String>>),
) {
    let Some(spec) = agent.spec else {
        return;
    };
    let profile = agent.instance.as_ref().map(|instance| &instance.env);
    probe_scope::run_in(Some(distro.clone()), || probe(spec.kind, row, profile));
}

/// A custom agent's probe describes this host; keep where the batch found it.
fn merge_custom_probe(row: &mut Value, mut probed: Value) {
    for key in ["installed", "executablePath", "envKind", "envDistro"] {
        probed[key] = row[key].take();
    }
    if probed["version"].is_null() && !row["version"].is_null() {
        probed["version"] = row["version"].take();
    }
    *row = probed;
}

/// Detect these agents again, after an update.
#[cfg(windows)]
pub(super) fn reprobe(distro: &str, agents: &[WslAgent], base_dir: &Path) -> Vec<Value> {
    let login_env = read_login_env(distro);
    let mut rows = probe_wsl_distro_batch(
        distro,
        agents,
        &BTreeSet::new(),
        &login_env,
        &run_wsl_script,
    );
    if let Some(in_distro) = probe_distro(distro, login_env) {
        for (agent, row) in agents.iter().zip(&mut rows) {
            if row["installed"] == true {
                probe_installed(agent, row, &in_distro, base_dir, false);
            }
        }
    }
    rows
}
