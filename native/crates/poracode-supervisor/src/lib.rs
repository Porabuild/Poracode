//! The supervisor core embedded in `poracode-hostd` (performance-plan
//! Phase 6.2, decision 1).
//!
//! The supervisor crate owns everything about one agent execution's lifetime
//! up to the process boundary: admission against the host root's held custody
//! identity, the bounded runtime-event queues that feed clients, the
//! sub-agent registry with its retention caps, the declarative Class 1 ACP
//! provider manifest schema, the ACP JSON-RPC client, the Codex `app-server`
//! JSON-RPC client, the Pi JSONL client, the OpenCode loopback HTTP/SSE
//! client, and provider-neutral CLI hook envelope validation (Phases 6.2,
//! 6.4, and 6.5).
//!
//! It is the **only** constructor of [`ExecdSpawnSpec`], so "only the
//! supervisor runtime spawns agent processes" is enforced by the crate
//! boundary: callers hold a [`SupervisorAdmissionGuard`], and the guard mints
//! the typed request that a future `execd` client consumes. The crate names no
//! provider and contains no client or presentation logic.

pub mod acp_client;
pub mod acp_manifest;
pub mod admission;
pub mod codex_client;
pub mod event_buffer;
pub mod hook_coordinator;
pub mod opencode_client;
pub mod pi_client;
pub mod subagents;

pub use acp_client::MIN_PROTOCOL_VERSION as MIN_ACP_PROTOCOL_VERSION;
pub use acp_client::PROTOCOL_VERSION as ACP_PROTOCOL_VERSION;
pub use acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientError, AcpClientHandler, AcpProcess,
    AgentCapabilities, AgentInfo, ClientInfo, ContentBlock, InitializeResponse, McpCapabilities,
    McpServer, NoopHandler, PromptCapabilities, PromptResponse, RpcError, SessionUpdate,
    SessionUpdateKind,
};
pub use acp_manifest::{AcpProviderManifest, ManifestError};
pub use admission::{
    AdmissionError, CustodyGuard, ExecdSpawnSpec, SpawnRequest, SupervisorAdmissionGuard,
};
pub use codex_client::{
    CodexClient, CodexClientCapabilities, CodexClientError, CodexClientInfo,
    CodexInitializeResponse, CodexInput, CodexItem, CodexItemKind, CodexNotification,
    CodexServerRequestError, CodexServerRequestHandler, CodexThreadStartOutcome,
    CodexThreadStartParams, CodexTurn, CodexTurnOutcome, CodexTurnStartParams,
    NoopServerRequestHandler,
};
pub use event_buffer::{
    BackpressureScope, DEFAULT_MAX_PENDING_BYTES_GLOBAL, DEFAULT_MAX_PENDING_BYTES_PER_THREAD,
    DEFAULT_MAX_PENDING_EVENTS_GLOBAL, DEFAULT_MAX_PENDING_EVENTS_PER_THREAD, EventBufferError,
    QueuedRuntimeEvent, RuntimeEventBatch, RuntimeEventBuffer, RuntimeEventBufferLimits,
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
pub use opencode_client::{
    ChunkedReader, OpenCodeClient, OpenCodeClientError, OpenCodeCreateSession, OpenCodeEventStream,
    OpenCodeSession, SseEvent, SseReader,
};
pub use pi_client::{
    PiAgentEnd, PiAssistantMessageEvent, PiClient, PiClientError, PiEvent, PiMessageUpdate,
    PiToolExecutionEnd, PiToolExecutionStart,
};
pub use subagents::{
    MAX_ACTIVE_CHILDREN_PER_PARENT, MAX_RETAINED_SETTLED_RUNS_PER_PARENT,
    MAX_RETAINED_TRANSCRIPT_CHARS, SubagentError, SubagentRegistry, SubagentRegistryLimits,
    SubagentRun, SubagentRunStatus,
};
