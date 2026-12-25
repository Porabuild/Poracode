//! What the Cursor SDK sidecar is given to sign in.

use super::super::detection::binary::spawn_interactive_probe;
use super::super::detection::capabilities::{ProbedCapabilities, base_cap_json};
use super::super::detection::probe_scope::{self, ProbeDistro};
use super::super::hook_plugins::HookFile;
use super::super::sidecar_host::{SidecarHostConfig, build_sidecar_command};
use super::super::wsl_launch::WslTarget;
use super::{SidecarAccount, SidecarSupport};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

mod presence;
use presence::Machine;

pub(super) const PROVIDER: &str = "grok";
pub(super) const DRIVER: &str = "cursor";

pub(super) const SUPPORT: SidecarSupport = SidecarSupport {
    documents: false,
    wsl_mcp: false,
    context_steers: false,
    slash_commands: &[],
    bare_slash_commands: &["summarize"],
};

/// An earlier host merged status hooks into Cursor's own file. Nothing installs
/// them now; the entry is here so that dead ones are cleared.
pub(super) const LEFTOVER_HOOKS: HookFile = HookFile {
    path: |home, _| home.join(".cursor").join("hooks.json"),
    legacy_file: None,
    required: &[("version", 1)],
    own_file: false,
    keep_empty_hooks: true,
};

pub(super) const ACCOUNT: SidecarAccount = SidecarAccount {
    key_env: "CURSOR_API_KEY",
    aliases: &["GROK_BUILD_API_KEY"],
    key_settings: &[PROVIDER, "grok-sdk", DRIVER],
};

/// What discovery last found of each runtime, by profile kind and distribution.
static FOUND: Mutex<BTreeMap<(String, Option<String>), Found>> = Mutex::new(BTreeMap::new());

struct Found {
    cli: bool,
    sdk_ready: bool,
}

fn found() -> std::sync::MutexGuard<'static, BTreeMap<(String, Option<String>), Found>> {
    FOUND
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn remember(status: &Value) {
    let sdk = &status["runtimeVariants"]["sdk"];
    let Some(kind) = status["kind"].as_str().filter(|_| !sdk.is_null()) else {
        return;
    };
    found().insert(
        (
            kind.to_owned(),
            status["envDistro"].as_str().map(str::to_owned),
        ),
        Found {
            cli: status["runtimeVariants"]["acp"]["installed"] == true,
            sdk_ready: sdk["installed"] == true && sdk["authState"] == "authenticated",
        },
    );
}

/// Whether a new session that names no runtime has only the SDK to run on. A
/// launch does not say where it runs, so a CLI found anywhere keeps ACP.
pub(super) fn is_only_install(instance: Option<&str>) -> bool {
    let kind = instance.map_or_else(|| PROVIDER.to_owned(), |id| format!("{PROVIDER}:{id}"));
    let found = found();
    let mut ready = false;
    for (_, runtimes) in found.iter().filter(|((known, _), _)| *known == kind) {
        if runtimes.cli {
            return false;
        }
        ready |= runtimes.sdk_ready;
    }
    ready
}

pub(super) fn probe(
    status: &mut Value,
    sidecar: &SidecarHostConfig,
    root: &Path,
    settings: &Value,
    profile: Option<&BTreeMap<String, String>>,
) {
    let machine = Machine::probed(probe_scope::current(), root);
    probe_on(&machine, status, sidecar, root, settings, profile);
    remember(status);
}

fn probe_on(
    machine: &Machine,
    status: &mut Value,
    sidecar: &SidecarHostConfig,
    root: &Path,
    settings: &Value,
    profile: Option<&BTreeMap<String, String>>,
) {
    let Some(script) = sidecar.script_path.as_ref() else {
        return;
    };
    let worker = script.with_file_name("cursorSdkWorker.mjs");
    if !worker.is_file() {
        return;
    }
    let key = match profile {
        Some(env) => ACCOUNT.profile_key(env).map(str::to_owned).ok_or(()),
        None => ACCOUNT
            .saved_key(settings)
            .map(|saved| {
                crate::secret_keyring::SecretKeyring::for_root(root)
                    .open(saved)
                    .map_err(|_| ())
            })
            .unwrap_or_else(|| Ok(String::new())),
    };
    let install_only = key.is_err();
    let signs_in = match profile {
        Some(env) => ACCOUNT.profile_key(env).is_some(),
        None => {
            ACCOUNT.saved_key(settings).is_some()
                || std::iter::once(&ACCOUNT.key_env)
                    .chain(ACCOUNT.aliases)
                    .any(|name| machine.var(name).is_some())
        }
    };
    // A record names a path of this host.
    let recorded = probe_scope::current()
        .is_none()
        .then(|| presence::recorded_install(root))
        .flatten();
    // Without a key, a record or a package there is nothing to start a worker for.
    if !signs_in && recorded.is_none() && !machine.has_package() {
        let missing = json!({"ok":false,"error":{"code":"package_missing"}});
        apply_probe(status, &missing, install_only);
        return;
    }
    // Set while a distribution is probed: the SDK is the one installed there.
    let distro = probe_scope::current();
    let mut params = json!({"sdk":{},"nativeDiscovery":true,"projectCwd":root});
    if let Some(distro) = &distro {
        params["projectCwd"] = json!(distro.env.get("HOME"));
    }
    if install_only {
        params["installOnly"] = json!(true);
    }
    if let Ok(key) = key
        && !key.trim().is_empty()
    {
        params["apiKey"] = json!(key);
    }
    let (cmd, boot) = match &distro {
        None => (
            host_worker(&sidecar.clone().with_script_path(worker), root, &params),
            Duration::from_secs(15),
        ),
        // Starting a stopped distribution takes far longer than Node does.
        Some(distro) => (distro_worker(distro, &worker), Duration::from_secs(30)),
    };
    let Some(cmd) = cmd else {
        return;
    };
    let answer = request_models(cmd, boot, &params);
    let booted = answer.is_some();
    let response = match answer.flatten() {
        Some(response) => response,
        // Silence does not say the package is gone.
        None if booted || recorded.is_some() => {
            json!({"ok":false,"error":{"code":"probe_unanswered","sdk":recorded}})
        }
        None => return,
    };
    apply_probe(status, &response, install_only);
}

fn host_worker(sidecar: &SidecarHostConfig, root: &Path, params: &Value) -> Option<Command> {
    let mut cmd = build_sidecar_command(sidecar).ok()?;
    // The worker keeps the SDK's install location there, to find it again when
    // `npm` is not on this process's `PATH`.
    cmd.current_dir(root).env("PORACODE_DATA_DIR", root);
    if params["installOnly"] == true || params["apiKey"].is_string() {
        cmd.env_remove("CURSOR_API_KEY")
            .env_remove("GROK_BUILD_API_KEY");
    }
    Some(cmd)
}

/// The worker under the distribution's own Node. None of this machine's
/// environment crosses over.
fn distro_worker(distro: &ProbeDistro, worker: &Path) -> Option<Command> {
    let target = WslTarget {
        distro: distro.name.clone(),
        cwd: probe_scope::PROBE_CWD.to_owned(),
    };
    let script = target.linux_path(worker.to_str()?).ok()?;
    // An install location is only good on the machine that recorded it, so the
    // worker gets a data folder it can neither read nor create.
    let env = BTreeMap::from([("PORACODE_DATA_DIR".to_owned(), "/dev/null".to_owned())]);
    Some(probe_scope::distro_command(
        distro,
        Path::new("node"),
        &[&script],
        &env,
    ))
}

/// `None` when the worker never started talking, `Some(None)` when it did and
/// then gave no answer. Dropping it ends its whole process tree.
fn request_models(mut cmd: Command, boot: Duration, params: &Value) -> Option<Option<Value>> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let worker = spawn_interactive_probe(cmd, "sdk-models", |line| {
        let msg = serde_json::from_str::<Value>(line).ok()?;
        (msg["type"] == "ready" || (msg["type"] == "response" && msg["id"] == "probe"))
            .then_some(msg)
    })?;
    let ready = worker.rx.recv_timeout(boot).ok()?;
    // Only v9 guarantees installOnly won't use the host's credentials.
    if ready["type"] != "ready" || ready["protocolVersion"] != 9 {
        return None;
    }
    let request = json!({"type":"request","id":"probe","method":"models.list","params":params});
    Some(
        worker
            .send(&request.to_string())
            .and_then(|()| worker.rx.recv_timeout(Duration::from_secs(20)).ok()),
    )
}

fn apply_probe(status: &mut Value, response: &Value, install_only: bool) {
    let ok = response["ok"] == true;
    let metadata = if ok {
        &response["result"]
    } else {
        &response["error"]["sdk"]
    };
    let code = response["error"]["code"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let missing_key = matches!(
        code.as_str(),
        "auth_invalid"
            | "auth_missing"
            | "401"
            | "403"
            | "unauthenticated"
            | "bad_api_key"
            | "bad_user_api_key"
    );
    // Once the worker booted, an account/catalog failure is not an uninstall.
    let installed = ok
        || !matches!(
            code.as_str(),
            "configured_path_invalid"
                | "module_api_incompatible"
                | "module_load_failed"
                | "node_incompatible"
                | "package_invalid"
                | "package_missing"
                | "platform_helper_incompatible"
                | "platform_helper_missing"
                | "platform_unsupported"
                | "version_incompatible"
        );
    let auth = if !installed {
        "unknown"
    } else if (install_only && ok) || missing_key {
        "missing"
    } else if ok {
        "authenticated"
    } else {
        "unknown"
    };
    let mut caps = base_cap_json(&ProbedCapabilities {
        supports_direct_input: Some(false),
        live_input_mode: Some("server".into()),
        ..ProbedCapabilities::default()
    });
    if let Some(fields) = metadata["capabilities"].as_object() {
        for (field, value) in fields {
            caps[field] = value.clone();
        }
    }
    if !metadata["capabilities"]["models"].is_array() {
        let models = metadata["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let id = m["id"].as_str()?;
                Some(json!({"id":id, "label":m["displayName"].as_str().unwrap_or(id)}))
            })
            .collect::<Vec<_>>();
        caps["models"] = json!(models);
    }
    caps["runtimeLabel"] = json!("SDK");
    caps["presentationMode"] = json!("gui");
    caps["presentationModes"] = json!(["gui"]);
    caps["supportsOneShot"] = json!(false);
    caps["mcpScope"] = json!({"gui":"always"});
    let mut sdk = json!({"installed":installed,"authState":auth,"presentationMode":"gui",
        "authUsesProviderLogin":false,"capabilities":caps});
    if let Some(version) = metadata["sdkVersion"].as_str() {
        sdk["version"] = json!(version);
    }
    if let Some(source) = metadata["source"].as_str() {
        sdk["installationSource"] = json!(source);
    }
    if auth == "authenticated"
        && let Some(account) = metadata["authenticatedAs"].as_str()
    {
        sdk["providerMetadata"] = json!({"authenticatedAs":account});
    }
    apply_variant(status, sdk);
}

pub(super) fn restore_variant(status: &mut Value, previous: &[Value]) {
    // A probe that reached a verdict outranks the cache. One that found the
    // package but could not ask about the account keeps what was last learned.
    let fresh = &status["runtimeVariants"]["sdk"];
    if !fresh.is_null() && !(fresh["installed"] == true && fresh["authState"] == "unknown") {
        return;
    }
    if let Some(sdk) = previous
        .iter()
        .find(|row| {
            ["kind", "envKind", "envDistro"]
                .iter()
                .all(|key| row[key] == status[key])
        })
        .map(|row| &row["runtimeVariants"]["sdk"])
        && sdk["installed"] == true
        && sdk["capabilities"].is_object()
    {
        apply_variant(status, sdk.clone());
        remember(status);
    }
}

fn apply_variant(status: &mut Value, sdk: Value) {
    let auth = sdk["authState"].as_str().unwrap_or("unknown");
    let installed = sdk["installed"] == true;
    let caps = &sdk["capabilities"];
    status["sessionRuntimeRouting"] = json!({"prefixes":{"sdk:":"sdk"},"fallbackRuntime":"acp"});
    if status["runtimeVariants"]["acp"]["installed"] != true {
        status["presentationAuthStates"]["gui"] = json!(auth);
        status["presentationAuthUsesProviderLogin"]["gui"] = json!(false);
        if status["installed"] != true {
            status["installed"] = json!(installed);
            status["authState"] = json!(auth);
            status["capabilities"] = caps.clone();
            if auth != "authenticated" {
                status["capabilities"]["presentationModes"] = json!([]);
            }
        }
        status["capabilities"]["presentationCapabilities"]["gui"] = caps.clone();
    }
    status["runtimeVariants"]["sdk"] = sdk;
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::super::structured_session_plan;
    use super::*;
    use poracode_supervisor::dispatcher::{ProviderRuntimeDispatcher, RuntimeLane};

    #[test]
    fn passive_discovery_retains_only_the_matching_sdk_profile() {
        let mut status = json!({"kind":"grok:passive","installed":true,"runtimeVariants":{"acp":{"installed":true}}});
        let mut cached = status.clone();
        apply_probe(
            &mut cached,
            &json!({"ok":true,"result":{"sdkVersion":"1.7.0"}}),
            false,
        );
        restore_variant(&mut status, &[cached]);
        assert_eq!(status["runtimeVariants"]["sdk"]["version"], "1.7.0");
        let mut other = json!({"kind":"grok:passive-other"});
        restore_variant(&mut other, &[status]);
        assert!(other["runtimeVariants"].is_null());
    }

    #[test]
    fn a_distribution_keeps_only_its_own_sdk_runtime() {
        let row = |distro: &str| json!({"kind":"grok:distros","envKind":"wsl","envDistro":distro});
        let mut cached = row("Ubuntu");
        apply_probe(
            &mut cached,
            &json!({"ok":true,"result":{"sdkVersion":"1.7.0"}}),
            false,
        );
        let mut other = row("Debian");
        restore_variant(&mut other, std::slice::from_ref(&cached));
        assert!(other["runtimeVariants"].is_null());
        let mut same = row("Ubuntu");
        restore_variant(&mut same, &[cached]);
        assert_eq!(same["runtimeVariants"]["sdk"]["version"], "1.7.0");
    }

    #[test]
    fn the_worker_is_given_the_data_root_it_records_the_sdk_location_in() {
        let root = tempfile::tempdir().expect("root");
        let sidecar =
            SidecarHostConfig::default().with_script_path(root.path().join("cursorSdkWorker.mjs"));
        std::fs::write(root.path().join("cursorSdkWorker.mjs"), "").expect("worker");
        let cmd = host_worker(&sidecar, root.path(), &json!({})).expect("command");
        assert!(cmd.get_envs().any(|(key, value)| {
            key == "PORACODE_DATA_DIR" && value == Some(root.path().as_os_str())
        }));
    }

    #[test]
    fn sdk_catalog_failures_do_not_erase_a_working_installation() {
        for (code, installed) in [
            ("network_error", true),
            ("platform_helper_missing", false),
            ("version_incompatible", false),
        ] {
            let mut status = json!({"runtimeVariants":{"acp":{"installed":true}}});
            apply_probe(
                &mut status,
                &json!({"ok":false,"error":{"code":code}}),
                false,
            );
            assert_eq!(status["runtimeVariants"]["sdk"]["installed"], installed);
            assert_eq!(status["runtimeVariants"]["sdk"]["authState"], "unknown");
        }
    }

    #[test]
    fn sdk_and_cli_sign_in_are_independent() {
        let mut status = json!({"installed":true,"authState":"authenticated","runtimeVariants":{"acp":{"installed":true}}});
        apply_probe(
            &mut status,
            &json!({"ok":false,"error":{"code":"auth_missing","message":"private","sdk":{"sdkVersion":"1.7.0","packageRoot":"private"}}}),
            false,
        );
        assert_eq!(status["authState"], "authenticated");
        assert_eq!(status["runtimeVariants"]["sdk"]["authState"], "missing");
        assert_eq!(status["runtimeVariants"]["sdk"]["version"], "1.7.0");
        let caps = &status["runtimeVariants"]["sdk"]["capabilities"];
        assert_eq!(caps["models"], json!([]));
        assert_eq!(caps["modes"], json!(["agent", "plan"]));
        assert_eq!(caps["liveInputMode"], "server");
        assert_eq!(caps["supportsDirectInput"], false);
        assert_eq!(caps["settingDefs"], json!([]));
        assert!(!status.to_string().contains("private"));
    }

    #[test]
    fn sdk_only_uses_worker_catalog_and_does_not_inherit_login() {
        let mut status = json!({"installed":false,"runtimeVariants":{"acp":{"installed":false}}});
        apply_probe(
            &mut status,
            &json!({"ok":true,"result":{"capabilities":{"models":[{"id":"test","label":"Test"}],"modelEfforts":{"test":["high"]}}}}),
            false,
        );
        assert_eq!(status["installed"], true);
        assert_eq!(status["capabilities"]["modelEfforts"]["test"][0], "high");
        assert_eq!(status["presentationAuthUsesProviderLogin"]["gui"], false);
        assert_eq!(status["sessionRuntimeRouting"]["prefixes"]["sdk:"], "sdk");
    }

    /// Answers as the real worker does, leaving what it was asked beside it.
    const ANSWERS: &str = r#"
import fs from "node:fs";
const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
say({ type: "ready", protocolVersion: 9 });
process.stdin.once("data", (data) => {
  const { params } = JSON.parse(data.toString().split("\n")[0]);
  fs.writeFileSync(new URL("./request.json", import.meta.url), JSON.stringify(params));
  say({ type: "response", id: "probe", ok: true, result: {
    sdkVersion: "1.7.0", capabilities: { models: [{ id: "m", label: "M" }] } } });
});
"#;
    const DIES: &str = r#"
process.stdout.write('{"type":"ready","protocolVersion":9}\n');
process.stdin.once("data", () => process.exit(1));
"#;

    struct Probed {
        status: Value,
        /// What the worker was asked, when one was started.
        asked: Option<Value>,
    }

    fn probed(
        kind: &str,
        script: &str,
        installed: bool,
        cli: bool,
        profile: &[(&str, &str)],
    ) -> Probed {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("cursorSdkWorker.mjs"), script).expect("worker");
        if installed {
            std::fs::create_dir_all(root.path().join("set/@cursor/sdk")).expect("package");
        }
        let set = root.path().join("set");
        let machine = Machine::fake(cfg!(windows), root.path(), &[("NODE_PATH", &set)]);
        let profile = profile
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        let sidecar =
            SidecarHostConfig::default().with_script_path(root.path().join("cursorSdkWorker.mjs"));
        let mut status = json!({"kind":kind,"installed":cli,"authState":"unknown",
            "runtimeVariants":{"acp":{"installed":cli}}});
        probe_on(
            &machine,
            &mut status,
            &sidecar,
            root.path(),
            &json!({}),
            Some(&profile),
        );
        remember(&status);
        let asked = std::fs::read(root.path().join("request.json"))
            .ok()
            .and_then(|text| serde_json::from_slice(&text).ok());
        Probed { status, asked }
    }

    fn lane(instance: &str, variant: Option<&str>, session: Option<&str>) -> RuntimeLane {
        let plan = ProviderRuntimeDispatcher::from_manifests(Vec::new())
            .expect("dispatcher")
            .resolve(&format!("grok:{instance}"))
            .expect("plan");
        structured_session_plan(plan, variant, session).lane
    }

    #[test]
    fn no_worker_is_started_on_a_machine_without_the_sdk_or_a_key() {
        let probe = probed("grok:absent", ANSWERS, false, true, &[]);
        assert_eq!(probe.asked, None);
        let sdk = &probe.status["runtimeVariants"]["sdk"];
        assert_eq!(sdk["installed"], false);
        assert_eq!(sdk["authState"], "unknown");
        assert_eq!(probe.status["installed"], true);
    }

    #[test]
    fn an_installed_sdk_without_a_key_is_probed_for_its_package_only() {
        let probe = probed("grok:keyless", ANSWERS, true, false, &[]);
        let asked = probe.asked.expect("worker");
        assert_eq!(asked["installOnly"], true);
        assert!(asked["apiKey"].is_null());
        let sdk = &probe.status["runtimeVariants"]["sdk"];
        assert_eq!(sdk["installed"], true);
        assert_eq!(sdk["authState"], "missing");
        // Not signed in, so it is not what an unnamed session runs on.
        assert_eq!(lane("keyless", None, None), RuntimeLane::GrokAcp);
    }

    #[test]
    fn a_signed_in_sdk_alone_is_what_an_unnamed_session_runs_on() {
        let key = [("CURSOR_API_KEY", "synthetic-key")];
        let probe = probed("grok:solo", ANSWERS, false, false, &key);
        assert_eq!(probe.asked.expect("worker")["apiKey"], "synthetic-key");
        assert_eq!(
            probe.status["runtimeVariants"]["sdk"]["authState"],
            "authenticated"
        );
        assert!(!probe.status.to_string().contains("synthetic-key"));
        assert_eq!(lane("solo", None, None), RuntimeLane::NodeSidecar);
        // A named runtime or a saved ACP session is left where it is.
        assert_eq!(lane("solo", Some("acp"), None), RuntimeLane::GrokAcp);
        assert_eq!(lane("solo", None, Some("old")), RuntimeLane::GrokAcp);
        assert_eq!(lane("solo-other", None, None), RuntimeLane::GrokAcp);

        probed("grok:both", ANSWERS, true, true, &key);
        assert_eq!(lane("both", None, None), RuntimeLane::GrokAcp);
        assert_eq!(lane("both", Some("sdk"), None), RuntimeLane::NodeSidecar);
    }

    #[test]
    fn a_worker_that_gives_no_answer_does_not_report_the_sdk_as_gone() {
        let probe = probed("grok:silent", DIES, true, false, &[]);
        let sdk = &probe.status["runtimeVariants"]["sdk"];
        assert_eq!(sdk["installed"], true);
        assert_eq!(sdk["authState"], "unknown");
    }

    #[test]
    fn the_cache_does_not_overrule_a_probe_that_reached_a_verdict() {
        let cached = probed(
            "grok:stale",
            ANSWERS,
            false,
            false,
            &[("CURSOR_API_KEY", "k")],
        )
        .status;
        let mut removed = probed("grok:stale", ANSWERS, false, false, &[]).status;
        restore_variant(&mut removed, std::slice::from_ref(&cached));
        assert_eq!(removed["runtimeVariants"]["sdk"]["installed"], false);
        let mut unanswered = probed("grok:stale", DIES, true, false, &[]).status;
        restore_variant(&mut unanswered, &[cached]);
        assert_eq!(
            unanswered["runtimeVariants"]["sdk"]["authState"],
            "authenticated"
        );
    }
}
