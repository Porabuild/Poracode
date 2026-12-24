//! What the Cursor SDK sidecar is given to sign in.

use super::super::detection::binary::spawn_interactive_probe;
use super::super::detection::capabilities::{ProbedCapabilities, base_cap_json};
use super::super::detection::probe_scope::{self, ProbeDistro};
use super::super::hook_plugins::HookFile;
use super::super::sidecar_host::{SidecarHostConfig, build_sidecar_command};
use super::super::wsl_launch::WslTarget;
use super::SidecarAccount;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

pub(super) const PROVIDER: &str = "grok";
pub(super) const DRIVER: &str = "cursor";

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

pub(super) fn probe(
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
            Duration::from_secs(5),
        ),
        // Starting a stopped distribution takes far longer than Node does.
        Some(distro) => (distro_worker(distro, &worker), Duration::from_secs(30)),
    };
    if let Some(response) = cmd.and_then(|cmd| request_models(cmd, boot, &params)) {
        apply_probe(status, &response, install_only);
    }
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

fn request_models(mut cmd: Command, boot: Duration, params: &Value) -> Option<Value> {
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
    worker.send(
        &json!({"type":"request","id":"probe","method":"models.list","params":params}).to_string(),
    )?;
    worker.rx.recv_timeout(Duration::from_secs(20)).ok()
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
    } else if install_only || missing_key {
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
    use super::*;

    #[test]
    fn passive_discovery_retains_only_the_matching_sdk_profile() {
        let mut status = json!({"kind":"grok:work","installed":true,"runtimeVariants":{"acp":{"installed":true}}});
        let mut cached = status.clone();
        apply_probe(
            &mut cached,
            &json!({"ok":true,"result":{"sdkVersion":"1.7.0"}}),
            false,
        );
        restore_variant(&mut status, &[cached]);
        assert_eq!(status["runtimeVariants"]["sdk"]["version"], "1.7.0");
        let mut other = json!({"kind":"grok"});
        restore_variant(&mut other, &[status]);
        assert!(other["runtimeVariants"].is_null());
    }

    #[test]
    fn a_distribution_keeps_only_its_own_sdk_runtime() {
        let row = |distro: &str| json!({"kind":"grok","envKind":"wsl","envDistro":distro});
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
}
