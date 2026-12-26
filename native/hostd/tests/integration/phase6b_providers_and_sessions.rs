#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::path::Path;
use std::sync::{Arc, mpsc};
#[cfg(unix)]
use std::time::{Duration, Instant};

use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::events::{BusMessage, EventBus};
use poracode_hostd::native_supervisor::NativeSupervisor;
use poracode_hostd::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
use poracode_hostd::native_supervisor::providers::default_class1_acp_manifests;
use poracode_hostd::native_supervisor::sidecar_host::SidecarHostConfig;
use poracode_hostd::scrollback::TerminalScrollbackPersistence;
#[cfg(unix)]
use poracode_hostd::supervisor_core::{
    HookCoordinator, SidecarLifecycleState, SidecarPolicy, ThreadAttention, ThreadStatus,
};
use poracode_hostd::supervisor_core::{ProviderRuntimeDispatcher, SupervisorSessionRegistry};
#[cfg(unix)]
use serde_json::{Value, json};
use tempfile::TempDir;

#[cfg(unix)]
fn write_exec_script(dir: &Path, name: &str, body: &str) -> String {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    std::fs::write(&path, body).expect("write script");
    let mut perms = std::fs::metadata(&path).expect("meta").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).expect("chmod");
    path.to_string_lossy().into_owned()
}

#[cfg(unix)]
fn drain_bus_events(rx: &mpsc::Receiver<BusMessage>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok(msg) = rx.try_recv() {
        match msg {
            BusMessage::Shared(_, val)
            | BusMessage::Desktop(_, val)
            | BusMessage::TerminalOutput(val) => out.push(Arc::unwrap_or_clone(val)),
        }
    }
    out
}

#[cfg(unix)]
fn wait_for_bus_event<F>(
    rx: &mpsc::Receiver<BusMessage>,
    timeout: Duration,
    mut pred: F,
) -> Vec<Value>
where
    F: FnMut(&[Value]) -> bool,
{
    let mut collected = drain_bus_events(rx);
    if pred(&collected) {
        return collected;
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(rem.min(Duration::from_millis(50))) {
            Ok(msg) => {
                match msg {
                    BusMessage::Shared(_, val)
                    | BusMessage::Desktop(_, val)
                    | BusMessage::TerminalOutput(val) => {
                        collected.push(Arc::unwrap_or_clone(val));
                    }
                }
                collected.extend(drain_bus_events(rx));
                if pred(&collected) {
                    return collected;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    collected
}

fn make_supervisor_with(
    dir: &Path,
    dispatcher: Option<ProviderRuntimeDispatcher>,
    sidecar_config: Option<SidecarHostConfig>,
) -> (
    Arc<NativeSupervisor>,
    Arc<SupervisorSessionRegistry>,
    mpsc::Receiver<BusMessage>,
) {
    let db = Arc::new(EmbeddedDb::open(&dir.join("host.db")).expect("open db"));
    let events = Arc::new(EventBus::new());
    let (_, rx) = events.subscribe_v3(true);
    let scrollback = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
        &db,
    )));
    let sessions = Arc::new(SupervisorSessionRegistry::new());
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.join("execd-state")))
            .expect("direct execd"),
    );
    let sup = Arc::new(NativeSupervisor::with_components_and_sidecar(
        dir.to_path_buf(),
        db,
        events,
        scrollback,
        Arc::clone(&sessions),
        execd,
        dispatcher.map(Arc::new),
        sidecar_config,
    ));
    sup.set_skill_home(dir.join("home"));
    (sup, sessions, rx)
}

const EXPECTED_SUPERVISOR_IPC_METHODS: [&str; 262] = [
    "addProjectRepository",
    "addWorktreeRepositories",
    "appThreadRequests",
    "applyNativeMcpSetup",
    "authenticateAcpAgent",
    "beginMcpServerOauth",
    "browseHostDirectory",
    "cancelAgentDiscovery",
    "cancelCrossagentRun",
    "cancelExtractContext",
    "cancelJudgeExperiment",
    "cancelScheduleCompletionEvaluation",
    "captureExperimentSnapshot",
    "clearMcpServerOauth",
    "clearPendingSteer",
    "cloneRepo",
    "closeThread",
    "closeThreadConfirmed",
    "confirmCrossagentRoutingOverride",
    "confirmSupervisorSettingsEdits",
    "connectThreadVoice",
    "controlAcpAuthentication",
    "controlMcpApp",
    "controlMcpAuthentication",
    "controlThreadExecution",
    "controlThreadGoal",
    "controlWorkspaceTerminal",
    "controlledThreadRequest",
    "createExperimentWorktrees",
    "createFileCheckpoint",
    "createProjectEntry",
    "createProjectFromFolders",
    "createRepositoryWorktree",
    "createRevertAnchor",
    "deleteProjectEntry",
    "deleteSkill",
    "detectSetupScript",
    "disconnectThreadVoice",
    "discoverExternalMcpServers",
    "editQueuedThreadFollowUp",
    "ensureThreadRunning",
    "evaluateScheduleCompletion",
    "extractContext",
    "finalizeFileCheckpoint",
    "forgeAttachPrFiles",
    "forgeClosePr",
    "forgeConvertPrToDraft",
    "forgeCreatePr",
    "forgeEditPr",
    "forgeEditPrComment",
    "forgeGetPrChecks",
    "forgeGetPrCommitDiff",
    "forgeGetPrDetails",
    "forgeGetPrDiff",
    "forgeGetPrFiles",
    "forgeGetPrForBranch",
    "forgeGetPrReviewComments",
    "forgeGetPrReviewGuide",
    "forgeGetPrViewedFiles",
    "forgeGetRepository",
    "forgeListPrLabelCandidates",
    "forgeListPrReviewerCandidates",
    "forgeListPrs",
    "forgeListPullRequests",
    "forgeListPullRequestsInState",
    "forgeMarkPrReady",
    "forgeMergePr",
    "forgeMergePrAtHead",
    "forgePostPrComment",
    "forgeReopenPr",
    "forgeRequestPrReviewers",
    "forgeSetPrAutoMerge",
    "forgeSetPrFileViewed",
    "forgeSetPrLabels",
    "forgeSetPrReaction",
    "forgeSubmitPrReview",
    "forgeSubmitPrReviewDraft",
    "forgeUpdatePrBranch",
    "forgeWritePrReviewGuide",
    "generateCommitMessage",
    "generateMemoryText",
    "generatePrSummary",
    "generateTitle",
    "getAgentConfigDefaults",
    "getAgentHookPluginStatuses",
    "getAgentStatuses",
    "getAvailableWindowsShells",
    "getCrossagentRouting",
    "getExperimentCandidateStats",
    "getGitDiff",
    "getGitDiffBatch",
    "getGitFileContent",
    "getGitStatus",
    "getLatestAgentVersion",
    "getMcpOauthStatus",
    "getNativeMcpSetup",
    "getProviderUsage",
    "getResourceAdmissionStatus",
    "getTerminalShellSnapshots",
    "getThreadFollowUpQueue",
    "getThreadSnapshots",
    "ghCancelWorkflowRun",
    "ghCheckAvailable",
    "ghClosePr",
    "ghCreatePr",
    "ghDeleteWorkflowRun",
    "ghDispatchWorkflow",
    "ghGetPrChecks",
    "ghGetPrDetails",
    "ghGetPrDiff",
    "ghGetPrFiles",
    "ghGetPrForBranch",
    "ghGetPrReviewComments",
    "ghGetWorkflowDefinition",
    "ghGetWorkflowRun",
    "ghGetWorkflowRunLog",
    "ghListAccounts",
    "ghListPrs",
    "ghListPullRequests",
    "ghListRepos",
    "ghListWorkflowRuns",
    "ghListWorkflows",
    "ghMarkPrReady",
    "ghMergePr",
    "ghMergePrAtHead",
    "ghPollPullRequests",
    "ghPostPrComment",
    "ghReopenPr",
    "ghRerunWorkflowRun",
    "ghSubmitPrReview",
    "ghUpdatePrBranch",
    "gitAbortMerge",
    "gitAddRemote",
    "gitAddWorktree",
    "gitCommit",
    "gitDeleteBranch",
    "gitFetch",
    "gitFinishMerge",
    "gitGetLog",
    "gitGetRangeDiff",
    "gitGetWorktreeOwner",
    "gitGetWorktreeSourceBranch",
    "gitInit",
    "gitListBranches",
    "gitListWorktrees",
    "gitMergeToSource",
    "gitProjectSnapshot",
    "gitPruneWorktrees",
    "gitPull",
    "gitPullFromSource",
    "gitPullRebase",
    "gitPush",
    "gitReconcileTrackingRef",
    "gitRemoveWorktree",
    "gitRevert",
    "gitRevertAll",
    "gitStage",
    "gitStageAll",
    "gitStagePaths",
    "gitSwitchBranch",
    "gitSync",
    "gitSyncRebase",
    "gitUnstage",
    "gitUnstageAll",
    "gitUnwatchProject",
    "gitWatchProject",
    "gitWatchWorktrees",
    "gitWorktreeSourceBranchBatch",
    "gitWorktreeStatusBatch",
    "hexVoice",
    "importSessionTranscript",
    "importSkills",
    "inspectWorktreeRemoval",
    "installAcpRegistryAgent",
    "installAgentHookPlugin",
    "installMarketplaceSkill",
    "interruptThread",
    "invokeThreadSessionAction",
    "judgeExperimentSnapshot",
    "listAcpRegistry",
    "listFileCheckpoints",
    "listImportableSessions",
    "listPlugins",
    "listProjectRepositories",
    "listProjectTree",
    "listSkillMarketplace",
    "listThreadSessionActions",
    "listWorktreeRepositories",
    "listWslDistros",
    "logoutAcpAgent",
    "lspSendMessage",
    "lspStart",
    "lspStop",
    "manageAgentCredentials",
    "manageAgentPlugins",
    "manageModelProviders",
    "moveProjectEntry",
    "moveThreadToRepositoryWorktree",
    "pauseThreadFollowUps",
    "pluginAccounts",
    "pluginCatalog",
    "probeMcpServer",
    "probeSelectedAgent",
    "queueThreadFollowUp",
    "readAbsoluteFile",
    "readExternalFile",
    "readProjectFile",
    "readTerminalScrollback",
    "readTerminalSize",
    "readTerminalSnapshot",
    "readThreadBackgroundTasks",
    "refreshAgentStatuses",
    "refreshPlugins",
    "refreshProviderUsage",
    "reloadAgentMcpServers",
    "relocateProject",
    "removeAcpRegistryAgent",
    "removeExperimentWorktrees",
    "removeProjectRepository",
    "removeQueuedThreadFollowUp",
    "renameProjectEntry",
    "reorderQueuedThreadFollowUp",
    "reserveThreadExecution",
    "resizeTerminal",
    "resolveAgentAccount",
    "resolveLinkMetadata",
    "resolveMcpSessionIdentity",
    "resolveThreadServerRequest",
    "resolveWslProjectParent",
    "restoreFileCheckpoint",
    "restoreRepositoryBranch",
    "restoreToRevertAnchor",
    "resumeThreadFollowUps",
    "rollbackThreadConversation",
    "scanSkills",
    "searchProjectFiles",
    "searchProjectTree",
    "sendThreadInput",
    "setAcpRegistryAgentAuth",
    "setPendingSteer",
    "setSkillEnabled",
    "stageThreadInput",
    "startShell",
    "startThread",
    "steerQueuedThreadFollowUp",
    "subagentSubscribe",
    "subagentUnsubscribe",
    "threadTransferExportGit",
    "threadTransferGitHaves",
    "threadTransferImportGit",
    "threadTransferInspectGit",
    "threadTransferRepoProbe",
    "uninstallAgentHookPlugin",
    "updateAcpRegistryAgent",
    "updateAgentBinary",
    "updateProjectRepository",
    "waitMcpServerOauth",
    "workflowAgentChat",
    "workflowGetRun",
    "writeExternalFile",
    "writeProjectFile",
    "writeTerminal",
];

#[test]
fn native_supervisor_handles_all_260_ipc_procedures_without_bridge() {
    let dir = TempDir::new().expect("tempdir");
    let dispatcher = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
        .expect("manifests");
    let (sup, _, _) = make_supervisor_with(dir.path(), Some(dispatcher), None);

    let unhandled: Vec<&str> = EXPECTED_SUPERVISOR_IPC_METHODS
        .into_iter()
        .filter(|m| !sup.handles_method(m))
        .collect();
    assert!(
        unhandled.is_empty(),
        "unhandled supervisor IPC procedures in NativeSupervisor: {unhandled:?}"
    );
    sup.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn codex_start_and_resume_persist_only_the_owned_provider_thread() {
    let dir = TempDir::new().expect("tempdir");
    let script = write_exec_script(
        dir.path(),
        "codex-history.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"fixture","codexHome":"/tmp","platformFamily":"unix","platformOs":"linux"}}'
      ;;
    *'"method":"thread/resume"'*)
      if [ "$FIXTURE_MODE" = missing ]; then
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"thread not found"}}'
      else
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"foreign-thread"}}}'
      fi
      ;;
    *'"method":"thread/start"'*)
      if [ "$FIXTURE_MODE" = missing ]; then
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"thread":{"id":"replacement-thread"}}}'
      else
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"original-thread"}}}'
      fi
      ;;
  esac
done
"#,
    );
    let db = EmbeddedDb::open(&dir.path().join("host.db")).expect("open fixture db");
    let events = EventBus::new();
    db.upsert_project(
        &json!({"id":"project","name":"Project","location":{"kind":"posix","path":dir.path()},
            "createdAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({"id":"thread","projectId":"project","title":"Thread","agentKind":"codex",
            "config":{},"status":"idle","attention":"none",
            "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &events,
    )
    .expect("thread");
    let (sup, _, _) = make_supervisor_with(dir.path(), None, None);
    let start = |mode: &str, session_ref: Option<&str>| {
        sup.try_dispatch(
            "startThread",
            &json!({
                "threadId":"thread", "projectLocation":{"kind":"posix","path":dir.path()},
                "agentKind":"codex", "presentationMode":"gui", "config":{},
                "commandOverride":script, "env":{"FIXTURE_MODE":mode}, "prompt":"",
                "sessionRef":session_ref.map(|id| json!({"providerSessionId":id,
                    "discoveredAt":"2026-01-01T00:00:00.000Z"}))
            }),
        )
        .expect("handled")
    };
    let saved_id = || {
        db.execute_op("read_thread", &json!({"id":"thread"}))
            .expect("read thread")["sessionRef"]["providerSessionId"]
            .as_str()
            .map(str::to_owned)
    };
    start("new", None).expect("start");
    assert_eq!(saved_id().as_deref(), Some("original-thread"));
    sup.try_dispatch("closeThreadConfirmed", &json!({"threadId":"thread"}))
        .expect("handled")
        .expect("close");
    start("missing", Some("original-thread")).expect("fallback");
    assert_eq!(saved_id().as_deref(), Some("replacement-thread"));
    sup.try_dispatch("closeThreadConfirmed", &json!({"threadId":"thread"}))
        .expect("handled")
        .expect("close");
    assert!(start("mismatch", Some("replacement-thread")).is_err());
    assert_eq!(saved_id().as_deref(), Some("replacement-thread"));
    sup.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn class1_acp_and_class2_codex_and_claude_spike_end_to_end_via_sessions() {
    let dir = TempDir::new().expect("tempdir");
    let acp_script = write_exec_script(
        dir.path(),
        "fake-acp.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"fake-acp","version":"1.0.0"}}}'
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-sess-1","configOptions":[{"id":"model","category":"model","currentValue":"qwen-coder(openai)","options":[{"value":"qwen-coder(openai)"}]},{"id":"reasoning_effort","category":"thought_level","currentValue":"max","options":[{"value":"none"},{"value":"max"}]}]}}'
      ;;
    *'"method":"session/set_config_option"'*)
      case "$line" in *'"configId":"reasoning_effort"'*) ;; *) exit 1;; esac
      case "$line" in *'"value":"none"'*) ;; *) exit 1;; esac
      configured=yes
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"configOptions":[{"id":"model","category":"model","currentValue":"qwen-coder(openai)","options":[{"value":"qwen-coder(openai)"}]},{"id":"reasoning_effort","category":"thought_level","currentValue":"none","options":[{"value":"none"},{"value":"max"}]}]}}'
      ;;
    *'"method":"session/set_model"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{}}'
      ;;
    *'"method":"session/prompt"'*)
      test "${configured:-}" = yes
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"acp-ok"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
      ;;
  esac
done
"#,
    );

    let codex_script = write_exec_script(
        dir.path(),
        "fake-codex.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex-test","codexHome":"/tmp","platformFamily":"unix","platformOs":"macos"}}'
      ;;
    *'"method":"thread/start"'*)
      case "$line" in *'"model_reasoning_effort":"low"'*) ;; *) exit 1 ;; esac
      case "$line" in *'"sandbox":"read-only"'*) ;; *) exit 1 ;; esac
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"codex-th-e2e"}}}'
      ;;
    *'"method":"turn/start"'*)
      case "$line" in *'"effort":"low"'*) ;; *) exit 1 ;; esac
      case "$line" in *'"model":"gpt-5.6-terra"'*) ;; *) exit 1 ;; esac
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"t-1","status":"inProgress"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"codex-th-e2e","turn":{"id":"t-1","status":"inProgress"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"codex-th-e2e","turnId":"t-1","itemId":"msg-1","delta":"codex-e2e-ok"}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"codex-th-e2e","turn":{"id":"t-1","status":"completed"}}}'
      ;;
  esac
done
"#,
    );

    let claude_script = write_exec_script(
        dir.path(),
        "fake-claude.sh",
        r#"#!/bin/sh
set -eu
printf '%s\n' '{"type":"system","subtype":"init","session_id":"claude-spike-1"}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*)
      printf '%s\n' '{"type":"assistant","message":{"id":"m1","model":"claude-sonnet","content":[{"type":"text","text":"claude-spike-ok"}]}}'
      printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"claude-spike-ok"}'
      ;;
  esac
done
"#,
    );

    let dispatcher = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
        .expect("manifests")
        .with_claude_rust_spike(true);
    let (sup, sessions, rx) = make_supervisor_with(dir.path(), Some(dispatcher), None);

    // 1. Class 1 ACP (`qwen`)
    let start_acp = sup
        .try_dispatch(
            "startThread",
            &json!({
                "threadId": "th-acp-1",
                "projectLocation": { "kind": "posix", "path": dir.path().to_string_lossy() },
                "agentKind": "qwen",
                "presentationMode": "gui",
                "config": { "model": "qwen-coder", "effort": "none" },
                "commandOverride": acp_script,
                "argsOverride": [],
                "prompt": "hello acp",
                "initialSize": { "cols": 100, "rows": 30 },
            }),
        )
        .expect("handled")
        .expect("start ACP");
    assert_eq!(start_acp["threadId"], json!("th-acp-1"));

    let snapshots = sup
        .try_dispatch("getThreadSnapshots", &json!({}))
        .expect("handled")
        .expect("snapshots");
    let snapshot = snapshots
        .as_array()
        .expect("snapshot list")
        .iter()
        .find(|snapshot| snapshot["threadId"] == "th-acp-1")
        .expect("ACP snapshot");
    assert_eq!(
        snapshot["sessionRef"]["providerSessionId"],
        json!("acp-sess-1")
    );
    assert_eq!(snapshot["canResumeWithConfig"], json!(true));

    let acp_events = wait_for_bus_event(&rx, Duration::from_secs(5), |evs| {
        evs.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|inner| inner["type"] == "turn.completed"))
        })
    });
    assert!(
        acp_events.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"].as_array().is_some_and(|arr| {
                    arr.iter()
                        .any(|inner| inner["type"] == "content.delta" && inner["delta"] == "acp-ok")
                })
        }),
        "expected ACP content.delta in {acp_events:?}"
    );
    assert!(sessions.get("th-acp-1").is_some());

    // 2. Hook ingress updates SupervisorSessionRegistry + emits thread-state
    let acceptance = HookCoordinator::new()
        .accept(
            json!({
                "protocolVersion": 1,
                "agentKind": "qwen",
                "pluginVersion": "1.0.0",
                "sessionId": "acp-sess-1",
                "threadId": "th-acp-1",
                "ts": 1_700_000_000_123u64,
                "intent": "session.turn_started",
            })
            .to_string()
            .as_bytes(),
        )
        .expect("valid hook");
    sup.observe_hook_acceptance(&acceptance);
    let reg = sessions.get("th-acp-1").expect("registered session");
    assert_eq!(reg.status(), ThreadStatus::Working);
    assert_eq!(reg.attention(), ThreadAttention::Working);

    let close_acp = sup
        .try_dispatch("closeThreadConfirmed", &json!({ "threadId": "th-acp-1" }))
        .expect("handled")
        .expect("close ACP");
    assert_eq!(close_acp["confirmed"], json!(true));
    assert!(sessions.get("th-acp-1").is_none());

    // 3. Class 2 Open-Protocol (`codex`)
    let _ = drain_bus_events(&rx);
    sup.try_dispatch(
        "startThread",
        &json!({
            "threadId": "th-codex-1",
            "projectLocation": { "kind": "posix", "path": dir.path().to_string_lossy() },
            "agentKind": "codex",
            "presentationMode": "gui",
            "config": { "model": "gpt-5.6-terra", "effort": "low", "sandboxMode": "read-only" },
            "commandOverride": codex_script,
            "argsOverride": [],
            "prompt": "hello codex",
            "initialSize": { "cols": 100, "rows": 30 },
        }),
    )
    .expect("handled")
    .expect("start codex");
    let codex_events = wait_for_bus_event(&rx, Duration::from_secs(5), |evs| {
        evs.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|inner| inner["type"] == "turn.completed"))
        })
    });
    assert!(codex_events.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-runtime-events"))
            && ev["events"].as_array().is_some_and(|arr| {
                arr.iter().any(|inner| {
                    inner["type"] == "content.delta" && inner["delta"] == "codex-e2e-ok"
                })
            })
    }));
    sup.try_dispatch("closeThreadConfirmed", &json!({ "threadId": "th-codex-1" }))
        .expect("handled")
        .expect("close codex");

    // 4. Decision 9 Opt-In Claude stream-json spike (`claude` with spike enabled)
    let _ = drain_bus_events(&rx);
    sup.try_dispatch(
        "startThread",
        &json!({
            "threadId": "th-claude-spike",
            "projectLocation": { "kind": "posix", "path": dir.path().to_string_lossy() },
            "agentKind": "claude",
            "presentationMode": "gui",
            "config": { "model": "claude-sonnet" },
            "commandOverride": claude_script,
            "argsOverride": [],
            "prompt": "hello spike",
            "initialSize": { "cols": 100, "rows": 30 },
        }),
    )
    .expect("handled")
    .expect("start claude spike");
    let spike_events = wait_for_bus_event(&rx, Duration::from_secs(5), |evs| {
        evs.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|inner| inner["type"] == "turn.completed"))
        })
    });
    assert!(spike_events.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-runtime-events"))
            && ev["events"].as_array().is_some_and(|arr| {
                arr.iter().any(|inner| {
                    inner["type"] == "content.delta" && inner["delta"] == "claude-spike-ok"
                })
            })
    }));

    // 5. Generation & cancel RPCs dispatch cleanly
    let cancel_res = sup
        .try_dispatch(
            "cancelExtractContext",
            &json!({ "threadId": "th-claude-spike" }),
        )
        .expect("handled")
        .expect("cancel extract context");
    assert_eq!(cancel_res, Value::Null);

    sup.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn class3_on_demand_sidecar_spawns_lazily_and_reaps_back_to_stopped_when_idle() {
    let dir = TempDir::new().expect("tempdir");
    let sidecar_script = write_exec_script(
        dir.path(),
        "fake-sidecar.sh",
        r#"#!/bin/sh
set -eu
printf '%s\n' '{"type":"hello","protocolVersion":6,"sidecarVersion":"test"}'
while IFS= read -r line; do
  case "$line" in
    *'"type":"hello"'*)
      ;;
    *'"type":"start_session"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      printf '{"type":"session_started","sessionId":"%s"}\n' "$sid"
      ;;
    *'"type":"send_prompt"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      tid=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      printf '{"type":"runtime_event","sessionId":"%s","event":{"type":"content.delta","itemId":"a","stream":"assistant_text","delta":"sidecar-e2e-ok"}}\n' "$sid"
      printf '{"type":"turn_completed","sessionId":"%s","turnId":"%s","stopReason":"end_turn"}\n' "$sid" "$tid"
      ;;
    *'"type":"shutdown"'*)
      exit 0
      ;;
  esac
done
"#,
    );

    let dispatcher = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
        .expect("manifests"); // Decision 9 default: claude -> RuntimeLane::NodeSidecar
    let sidecar_cfg = SidecarHostConfig::new()
        .with_script_path(&sidecar_script)
        .with_node_executable("/bin/sh")
        .with_policy(SidecarPolicy::new(60, 4));
    let (sup, _sessions, rx) =
        make_supervisor_with(dir.path(), Some(dispatcher), Some(sidecar_cfg));

    // Before any Class 3 thread launches, zero sidecar processes exist.
    assert_eq!(sup.sidecar().state(), SidecarLifecycleState::Stopped);
    assert_eq!(sup.sidecar().active_session_count(), 0);

    sup.try_dispatch(
        "startThread",
        &json!({
            "threadId": "th-claude-sidecar",
            "projectLocation": { "kind": "posix", "path": dir.path().to_string_lossy() },
            "agentKind": "claude",
            "presentationMode": "gui",
            "config": { "model": "claude-sonnet" },
            "prompt": "hello sidecar",
            "initialSize": { "cols": 100, "rows": 30 },
        }),
    )
    .expect("handled")
    .expect("start class 3 thread");

    assert_eq!(
        sup.sidecar().state(),
        SidecarLifecycleState::Running { active_sessions: 1 }
    );
    assert_eq!(sup.sidecar().active_session_count(), 1);

    let events = wait_for_bus_event(&rx, Duration::from_secs(5), |evs| {
        evs.iter().any(|ev| {
            ev.get("type") == Some(&json!("thread-runtime-events"))
                && ev["events"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|inner| inner["type"] == "turn.completed"))
        })
    });
    assert!(events.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-runtime-events"))
            && ev["events"].as_array().is_some_and(|arr| {
                arr.iter().any(|inner| {
                    inner["type"] == "content.delta" && inner["delta"] == "sidecar-e2e-ok"
                })
            })
    }));

    // Close thread -> active sessions drop to 0 -> idle reaper stops sidecar back to Stopped
    sup.try_dispatch(
        "closeThreadConfirmed",
        &json!({ "threadId": "th-claude-sidecar" }),
    )
    .expect("handled")
    .expect("close sidecar thread");
    assert_eq!(sup.sidecar().active_session_count(), 0);

    let deadline = Instant::now() + Duration::from_secs(3);
    while sup.sidecar().state() != SidecarLifecycleState::Stopped && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(sup.sidecar().state(), SidecarLifecycleState::Stopped);

    sup.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn codex_delayed_turn_start_can_be_interrupted_and_followed_by_another_turn() {
    let dir = TempDir::new().expect("tempdir");
    let script = write_exec_script(
        dir.path(),
        "delayed-codex.sh",
        r#"#!/bin/sh
set -eu
turn=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> requests.jsonl
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\("[^"]*"\).*/\1/p; s/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"userAgent":"fixture","codexHome":"/tmp","platformFamily":"unix","platformOs":"linux"}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"thread":{"id":"fixture-thread"}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      turn=$((turn + 1))
      if [ "$turn" -eq 1 ]; then
        : > start-received
        count=0
        while [ ! -f release-start ]; do
          count=$((count + 1))
          [ "$count" -lt 1000 ] || exit 1
          sleep 0.01
        done
      fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"turn":{"id":"remote-%s","status":"inProgress"}}}\n' "$id" "$turn"
      printf '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"fixture-thread","turn":{"id":"remote-%s","status":"inProgress"}}}\n' "$turn"
      if [ "$turn" -eq 2 ]; then
        printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":"remote-2","itemId":"msg-2","delta":"resumed-ok"}}'
        printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"remote-2","status":"completed"}}}'
      fi
      ;;
    *'"method":"turn/interrupt"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"remote-1","status":"interrupted"}}}'
      : > interrupt-received
      ;;
  esac
done
"#,
    );
    let dispatcher = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
        .expect("manifests");
    let (sup, _, rx) = make_supervisor_with(dir.path(), Some(dispatcher), None);
    sup.try_dispatch(
        "startThread",
        &json!({
            "threadId": "delayed-codex",
            "projectLocation": { "kind": "posix", "path": dir.path().to_string_lossy() },
            "agentKind": "codex", "presentationMode": "gui", "config": {},
            "commandOverride": script, "argsOverride": [], "prompt": "first turn",
            "initialSize": { "cols": 100, "rows": 30 }
        }),
    )
    .expect("handled")
    .expect("start Codex");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !dir.path().join("start-received").exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(dir.path().join("start-received").exists());
    let interrupt_sup = Arc::clone(&sup);
    let (tx, result_rx) = mpsc::channel();
    let interrupt = std::thread::spawn(move || {
        let result =
            interrupt_sup.try_dispatch("interruptThread", &json!({ "threadId": "delayed-codex" }));
        let _ = tx.send(result);
    });
    let result = result_rx.recv_timeout(Duration::from_secs(2));
    if result.is_err() {
        std::fs::write(dir.path().join("release-start"), "").expect("release start");
    }
    interrupt.join().expect("interrupt thread");
    result
        .expect("interrupt should not wait for turn/start")
        .expect("handled")
        .expect("interrupt");
    let resume_sup = Arc::clone(&sup);
    let (tx, result_rx) = mpsc::channel();
    let resume = std::thread::spawn(move || {
        let result = resume_sup.try_dispatch(
            "sendThreadInput",
            &json!({ "threadId": "delayed-codex", "prompt": "second turn", "config": {} }),
        );
        let _ = tx.send(result);
    });
    let result = result_rx.recv_timeout(Duration::from_secs(2));
    std::fs::write(dir.path().join("release-start"), "").expect("release start");
    resume.join().expect("resume thread");
    result
        .expect("resume should not wait for turn/start")
        .expect("handled")
        .expect("resume Codex");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !dir.path().join("interrupt-received").exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(dir.path().join("interrupt-received").exists());
    let events = wait_for_bus_event(&rx, Duration::from_secs(5), |events| {
        events.iter().any(|event| {
            event["type"] == "thread-runtime-events"
                && event["events"].as_array().is_some_and(|events| {
                    events.iter().any(|event| {
                        event["type"] == "content.delta" && event["delta"] == "resumed-ok"
                    })
                })
        })
    });
    assert!(events.iter().any(|event| {
        event["type"] == "thread-runtime-events"
            && event["events"].as_array().is_some_and(|events| {
                events
                    .iter()
                    .any(|event| event["type"] == "content.delta" && event["delta"] == "resumed-ok")
            })
    }));
    let requests = std::fs::read_to_string(dir.path().join("requests.jsonl")).expect("requests");
    let requests: Vec<Value> = requests
        .lines()
        .map(|line| serde_json::from_str(line).expect("request"))
        .collect();
    let interrupts: Vec<_> = requests
        .iter()
        .filter(|request| request["method"] == "turn/interrupt")
        .collect();
    assert_eq!(interrupts.len(), 1);
    assert_eq!(interrupts[0]["params"]["turnId"], "remote-1");
    assert_eq!(
        requests
            .iter()
            .filter(|request| request["method"] == "turn/start")
            .count(),
        2
    );
    sup.try_dispatch(
        "closeThreadConfirmed",
        &json!({ "threadId": "delayed-codex" }),
    )
    .expect("handled")
    .expect("close Codex");
    sup.clean_shutdown();
}
