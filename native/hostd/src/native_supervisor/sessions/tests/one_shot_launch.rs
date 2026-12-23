//! Utility runs against a fake CLI, with the profile read from settings.

use super::super::super::generation::GenerationService;
use super::super::super::providers::ProviderExecutor;
use super::super::super::sidecar_host::{SidecarHostConfig, SidecarManager};
use super::terminal_launch::FakeCli;
use super::*;
use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
use poracode_supervisor::dispatcher::ProviderRuntimeDispatcher;

#[test]
fn a_utility_run_uses_the_selected_profile_and_a_print_command() {
    let cli = FakeCli::new(
        "echo %CLAUDE_CONFIG_DIR%",
        "cat >/dev/null\nprintf %s \"$CLAUDE_CONFIG_DIR\"",
    );
    let h = Harness::new(vec![]);
    let root = h._dir.path();
    let home = root.join("account");
    std::fs::write(
        root.join("settings.json"),
        json!({"agentInstances":{"work":{"driver":"claude",
            "config":{"configDir":home,"binary":cli.path}}}})
        .to_string(),
    )
    .expect("settings");
    let settings = crate::settings_authority::SettingsAuthority::open(root).expect("settings");
    let profiles = ThreadSessionService::with_backend_and_settings(
        root.to_path_buf(),
        Arc::clone(&h.db),
        Some(Arc::new(settings)),
        Arc::clone(&h.events),
        Arc::clone(&h.scrollback),
        Arc::clone(&h.registry),
        Arc::new(HookCoordinator::new()),
        Arc::clone(&h.backend) as Arc<dyn ProviderBackend>,
    );
    let execd =
        ExecdClient::new(ExecdClientConfig::direct_only(root.join("execd"))).expect("direct execd");
    let executor = ProviderExecutor::new(
        Arc::new(execd),
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(ProviderRuntimeDispatcher::from_manifests(Vec::new()).expect("dispatcher")),
    );
    let generation = GenerationService::new(Arc::new(executor), Arc::clone(&h.scrollback))
        .with_profiles(Arc::new(profiles));
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let generate = |agent: &str| {
        generation.dispatch(
            "generateMemoryText",
            &json!({"projectLocation":{"kind":kind,"path":root},
                "agentKind":agent,"prompt":"remember this"}),
        )
    };

    let answer = generate("claude:work").expect("generate");
    assert_eq!(answer["text"], home.to_string_lossy().into_owned());
    let args = cli.args();
    assert!(args.contains("--model haiku"), "{args}");
    assert!(args.contains("--safe-mode"), "{args}");
    assert!(!args.contains("bypassPermissions"), "{args}");

    let error = generate("claude:gone").expect_err("unknown profile");
    assert!(error.contains("unavailable"), "{error}");
}
