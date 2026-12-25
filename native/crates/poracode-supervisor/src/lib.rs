//! The supervisor core embedded in `poracode-hostd` (performance-plan
//! Phase 6.2, decision 1).
//!
//! The supervisor crate owns everything about one agent execution's lifetime
//! up to the process boundary: admission against the host root's held custody
//! identity, the bounded runtime-event queues that feed clients, the
//! sub-agent registry with its retention caps, the MCP tool allow/deny filter,
//! the bounded `SKILL.md` scanner, the declarative Class 1 ACP
//! provider manifest schema, the ACP JSON-RPC client, the Antigravity and Grok
//! ACP wrappers, the codex `app-server` JSON-RPC client, the Pi JSONL client,
//! the OpenCode loopback HTTP/SSE client, the Muse MSP JSONL client, the Devin
//! ACP JSONL client, the Claude CLI stream-json control-protocol spike, the
//! unified provider runtime dispatcher, the active-session registry,
//! provider-neutral CLI hook envelope validation, the provider-neutral
//! cross-agent workflow DAG scheduler, and the on-demand Node sidecar
//! lifecycle contract (Phases 6.2, 6.4, 6.5, and 6.6).
//!
//! It is the **only** constructor of [`ExecdSpawnSpec`], so "only the
//! supervisor runtime spawns agent processes" is enforced by the crate
//! boundary: callers hold a [`SupervisorAdmissionGuard`], and the guard mints
//! the typed request that a future `execd` client consumes. Provider protocol handling stays in the individual client modules.

pub mod acp_client;
pub mod acp_manifest;
pub mod acp_rpc;
pub mod acp_terminal;
pub mod admission;
pub mod antigravity_client;
pub mod claude_stream_client;
pub mod codex_client;
pub mod devin_client;
pub mod dispatcher;
pub mod event_buffer;
pub mod grok_client;
pub mod hook_coordinator;
mod json_lines;
pub mod muse_client;
mod muse_rpc;
pub mod opencode_client;
pub mod pi_client;
mod pi_rpc;
pub mod provider_transport;
pub mod session_registry;
pub mod sidecar;
pub mod skills_scanner;
pub mod subagents;
pub mod tool_filter;
pub mod workflow_dag;

pub use acp_client::MIN_PROTOCOL_VERSION as MIN_ACP_PROTOCOL_VERSION;
pub use acp_client::PROTOCOL_VERSION as ACP_PROTOCOL_VERSION;
pub use acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientError, AcpClientHandler, AcpProcess,
    AgentCapabilities, AgentInfo, ClientInfo, ContentBlock, InitializeResponse, McpCapabilities,
    McpServer, NoopHandler, PromptCapabilities, PromptResponse, ResourceContents, RpcError,
    SessionCapabilities, SessionOpenOutcome, SessionUpdate, SessionUpdateKind,
};
pub use acp_manifest::{AcpProviderManifest, ManifestError};
pub use admission::{
    AdmissionError, CustodyGuard, ExecdSpawnSpec, SpawnRequest, SupervisorAdmissionGuard,
};
pub use antigravity_client::{
    ANTIGRAVITY_ACP_ARGS, ANTIGRAVITY_ACP_COMMAND, ANTIGRAVITY_ACP_DATA_ROOT_NAME,
    ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, ANTIGRAVITY_MIN_AGY_VERSION, AgyVersion, AgyVersionError,
    AntigravityClient, AntigravityClientError, AntigravityLaunchConfig, validate_agy_version,
};
pub use claude_stream_client::{
    CLAUDE_STREAM_PROTOCOL_ARGS, ClaudeAssistant, ClaudeContentBlock, ClaudeControlHandler,
    ClaudeControlRequest, ClaudeControlResponse, ClaudePermissionDecision, ClaudePermissionRequest,
    ClaudeResult, ClaudeStreamClient, ClaudeStreamError, ClaudeStreamFrame, ClaudeSystem,
    ClaudeUsage,
};
pub use codex_client::{
    CodexClient, CodexClientCapabilities, CodexClientError, CodexClientInfo,
    CodexInitializeResponse, CodexInput, CodexItem, CodexItemKind, CodexNotification,
    CodexServerRequestError, CodexServerRequestHandler, CodexThreadResumeParams,
    CodexThreadStartOutcome, CodexThreadStartParams, CodexTurn, CodexTurnOutcome,
    CodexTurnStartParams, NoopServerRequestHandler, serve_codex_transport,
};
pub use devin_client::{
    DEVIN_PROTOCOL_VERSION, DevinClient, DevinClientError, DevinEvent, DevinInitialize,
    DevinRequestError, DevinRpcError, DevinSession, DevinStartSession, DevinStreamError,
    DevinToolCallPhase, DevinToolCallUpdate, DevinTurnCompletion, DevinTurnStatus,
};
pub use dispatcher::{
    DispatcherError, ProviderClass, ProviderRuntimeDispatcher, RuntimeLane, RuntimeLaunchPlan,
};
pub use event_buffer::{
    BackpressureScope, DEFAULT_MAX_PENDING_BYTES_GLOBAL, DEFAULT_MAX_PENDING_BYTES_PER_THREAD,
    DEFAULT_MAX_PENDING_EVENTS_GLOBAL, DEFAULT_MAX_PENDING_EVENTS_PER_THREAD, EventBufferError,
    QueuedRuntimeEvent, RuntimeEventBatch, RuntimeEventBuffer, RuntimeEventBufferLimits,
};
pub use grok_client::{
    GROK_ACP_COMMAND, GROK_ACP_SUBCOMMAND, GrokClient, GrokClientError, GrokLaunchConfig,
};
pub use hook_coordinator::{
    AgentEventAcceptance, AgentEventDisposition, AgentEventEnvelope, AgentEventIntent,
    AgentEventStateChange, HookCoordinator, HookEventRejection, RoutingKey, ThreadAttention,
    ThreadStatus, ValidatedAgentEvent, intent_to_state,
};
pub use hook_coordinator::{
    MIN_PROTOCOL_VERSION as MIN_AGENT_EVENT_PROTOCOL_VERSION,
    PROTOCOL_VERSION as AGENT_EVENT_PROTOCOL_VERSION,
};
pub use json_lines::OobResponseWaiters;
pub use muse_client::{
    MSP_SCHEMA_FINGERPRINT, MSP_SCHEMA_VERSION, MUSE_CONTRIBUTOR_MODE_ENV, MuseApprovalMode,
    MuseClient, MuseClientError, MuseContentDelta, MuseDeltaStream, MuseEvent, MuseInitialize,
    MuseItem, MuseItemPhase, MuseMode, MuseModelAccessFailure, MuseResumeSession, MuseRpcError,
    MuseServerRequest, MuseSession, MuseStartSession, MuseToolCallUpdate, MuseToolStatus,
    MuseTurnCompletion, MuseTurnError, MuseTurnStatus, classify_model_access_failure,
    mint_command_id, muse_standard_base_model_id,
};
pub use opencode_client::{
    ChunkedReader, OpenCodeClient, OpenCodeClientError, OpenCodeCreateSession, OpenCodeEventStream,
    OpenCodeSession, SseEvent, SseReader,
};
pub use pi_client::{
    PiAgentEnd, PiAssistantMessageEvent, PiClient, PiClientError, PiEvent, PiMessageUpdate,
    PiToolExecutionEnd, PiToolExecutionStart,
};
pub use session_registry::{
    SessionRegistryError, SupervisorSession, SupervisorSessionRegistration,
    SupervisorSessionRegistry,
};
pub use sidecar::{
    DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_CONCURRENT_SESSIONS, SIDECAR_PROTOCOL_VERSION,
    SidecarEvent, SidecarLifecycle, SidecarLifecycleError, SidecarLifecycleState, SidecarPolicy,
    SidecarRequest, SidecarWireError,
};
pub use skills_scanner::{
    DiscoveredSkill, MAX_SKILL_FILE_BYTES, MAX_SKILL_SCAN_DEPTH, SKILL_FILE_NAME, scan_skills,
};
pub use subagents::{
    MAX_ACTIVE_CHILDREN_PER_PARENT, MAX_RETAINED_SETTLED_RUNS_PER_PARENT,
    MAX_RETAINED_TRANSCRIPT_CHARS, SubagentError, SubagentRegistry, SubagentRegistryLimits,
    SubagentRun, SubagentRunStatus, splice_tail,
};
pub use tool_filter::McpToolFilterPolicy;
pub use workflow_dag::{
    WorkflowDag, WorkflowDagError, WorkflowExecution, WorkflowExecutionError, WorkflowStageSpec,
    WorkflowStageStatus,
};
