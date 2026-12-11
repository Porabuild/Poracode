//! The supervisor core embedded in `poracode-hostd` (performance-plan
//! Phase 6.2, decision 1).
//!
//! The supervisor crate owns everything about one agent execution's lifetime
//! up to the process boundary: admission against the host root's held custody
//! identity, the bounded runtime-event queues that feed clients, the
//! sub-agent registry with its retention caps, and the declarative Class 1 ACP
//! provider manifest schema (Phase 6.4).
//!
//! It is the **only** constructor of [`ExecdSpawnSpec`], so "only the
//! supervisor runtime spawns agent processes" is enforced by the crate
//! boundary: callers hold a [`SupervisorAdmissionGuard`], and the guard mints
//! the typed request that a future `execd` client consumes. The crate names no
//! provider and contains no client or presentation logic.

pub mod acp_manifest;
pub mod admission;
pub mod event_buffer;
pub mod subagents;

pub use acp_manifest::{AcpProviderManifest, ManifestError};
pub use admission::{
    AdmissionError, CustodyGuard, ExecdSpawnSpec, SpawnRequest, SupervisorAdmissionGuard,
};
pub use event_buffer::{
    BackpressureScope, DEFAULT_MAX_PENDING_BYTES_GLOBAL, DEFAULT_MAX_PENDING_BYTES_PER_THREAD,
    DEFAULT_MAX_PENDING_EVENTS_GLOBAL, DEFAULT_MAX_PENDING_EVENTS_PER_THREAD, EventBufferError,
    QueuedRuntimeEvent, RuntimeEventBatch, RuntimeEventBuffer, RuntimeEventBufferLimits,
};
pub use subagents::{
    MAX_ACTIVE_CHILDREN_PER_PARENT, MAX_RETAINED_SETTLED_RUNS_PER_PARENT,
    MAX_RETAINED_TRANSCRIPT_CHARS, SubagentError, SubagentRegistry, SubagentRegistryLimits,
    SubagentRun, SubagentRunStatus,
};
