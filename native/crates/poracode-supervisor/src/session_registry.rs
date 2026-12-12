//! Thread-safe registry of active supervisor sessions (performance-plan
//! Phase 6.2).
//!
//! One supervisor host owns at most one live session per thread. The registry
//! is the host's authoritative view of the runtime lane serving a thread, the
//! execution generation that owns it, and the normalized status/attention pair
//! clients project. It is provider-neutral: the dispatcher chooses the lane and
//! this module records it without branching on a provider id.
//!
//! A session is registered when its launch is admitted and removed when its
//! runtime exits. Registering a thread that is already live is refused rather
//! than replacing the incumbent: a replacement must remove the old session
//! first. State updates and removal are fenced by the execution generation, so
//! an asynchronous callback from an exited runtime is refused instead of
//! mutating or removing a replacement generation's session.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Mutex;

use poracode_custody::ExecutionGeneration;

use crate::dispatcher::RuntimeLane;
use crate::hook_coordinator::{ThreadAttention, ThreadStatus};

/// Everything needed to register one live session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SupervisorSessionRegistration {
    /// Thread the session serves. Unique among live sessions.
    pub thread_id: String,
    /// Base provider id (`claude` for a `claude:work` launch).
    pub provider_id: String,
    /// Provider instance from a `provider:instance` launch, when present.
    pub instance_id: Option<String>,
    /// Runtime lane the dispatcher selected for the launch.
    pub runtime_lane: RuntimeLane,
    /// Execution generation that owns the session.
    pub generation: ExecutionGeneration,
    /// Wall-clock start in Unix milliseconds.
    pub started_at_ms: u64,
}

/// One active supervisor session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SupervisorSession {
    thread_id: String,
    provider_id: String,
    instance_id: Option<String>,
    runtime_lane: RuntimeLane,
    generation: ExecutionGeneration,
    status: ThreadStatus,
    attention: ThreadAttention,
    started_at_ms: u64,
    updated_at_ms: u64,
}

impl SupervisorSession {
    /// Thread the session serves.
    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    /// Base provider id.
    pub fn provider_id(&self) -> &str {
        &self.provider_id
    }

    /// Provider instance, when the launch named one.
    pub fn instance_id(&self) -> Option<&str> {
        self.instance_id.as_deref()
    }

    /// Runtime lane serving the session.
    pub const fn runtime_lane(&self) -> RuntimeLane {
        self.runtime_lane
    }

    /// Execution generation that owns the session.
    pub const fn generation(&self) -> ExecutionGeneration {
        self.generation
    }

    /// Latest normalized status.
    pub const fn status(&self) -> ThreadStatus {
        self.status
    }

    /// Latest normalized attention state.
    pub const fn attention(&self) -> ThreadAttention {
        self.attention
    }

    /// Wall-clock start in Unix milliseconds.
    pub const fn started_at_ms(&self) -> u64 {
        self.started_at_ms
    }

    /// Wall-clock time of the latest state update in Unix milliseconds.
    pub const fn updated_at_ms(&self) -> u64 {
        self.updated_at_ms
    }
}

/// A rejected registry operation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SessionRegistryError {
    /// A required identifier is empty or whitespace-only.
    EmptyId {
        /// Name of the offending identifier.
        field: &'static str,
    },
    /// An identifier carries leading or trailing whitespace.
    PaddedId {
        /// Name of the offending identifier.
        field: &'static str,
    },
    /// A live session already serves this thread.
    DuplicateThread(String),
    /// No live session serves this thread.
    UnknownThread(String),
    /// A mutation named a generation that no longer owns the thread's session.
    GenerationMismatch {
        /// Generation the caller expected to own the session.
        expected: ExecutionGeneration,
        /// Generation that currently owns the session.
        actual: ExecutionGeneration,
    },
}

impl fmt::Display for SessionRegistryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyId { field } => write!(f, "{field} must not be empty"),
            Self::PaddedId { field } => {
                write!(f, "{field} must not have leading or trailing whitespace")
            }
            Self::DuplicateThread(thread_id) => {
                write!(f, "thread {thread_id} already has a live session")
            }
            Self::UnknownThread(thread_id) => write!(f, "unknown session thread {thread_id}"),
            Self::GenerationMismatch { expected, actual } => {
                write!(
                    f,
                    "session generation mismatch: expected {expected:?}, actual {actual:?}"
                )
            }
        }
    }
}

impl std::error::Error for SessionRegistryError {}

/// Tracks the host's live sessions, keyed by thread id.
pub struct SupervisorSessionRegistry {
    sessions: Mutex<BTreeMap<String, SupervisorSession>>,
}

impl Default for SupervisorSessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SupervisorSessionRegistry {
    /// An empty registry.
    pub const fn new() -> Self {
        Self {
            sessions: Mutex::new(BTreeMap::new()),
        }
    }

    /// Register one new live session.
    ///
    /// New sessions start [`ThreadStatus::Launching`] with
    /// [`ThreadAttention::None`]; callers report later transitions through
    /// [`Self::update_state`]. A thread that is already live is refused with
    /// [`SessionRegistryError::DuplicateThread`].
    ///
    /// The registered snapshot is returned while the registry lock is still
    /// held, so callers never need a follow-up read that another thread could
    /// race with a removal.
    pub fn register(
        &self,
        registration: SupervisorSessionRegistration,
    ) -> Result<SupervisorSession, SessionRegistryError> {
        validate_identifier("thread id", &registration.thread_id)?;
        validate_identifier("provider id", &registration.provider_id)?;
        if let Some(instance_id) = registration.instance_id.as_deref() {
            validate_identifier("instance id", instance_id)?;
        }
        let mut sessions = self.lock();
        if sessions.contains_key(&registration.thread_id) {
            return Err(SessionRegistryError::DuplicateThread(
                registration.thread_id,
            ));
        }
        let session = SupervisorSession {
            thread_id: registration.thread_id,
            provider_id: registration.provider_id,
            instance_id: registration.instance_id,
            runtime_lane: registration.runtime_lane,
            generation: registration.generation,
            status: ThreadStatus::Launching,
            attention: ThreadAttention::None,
            started_at_ms: registration.started_at_ms,
            updated_at_ms: registration.started_at_ms,
        };
        let thread_id = session.thread_id.clone();
        let snapshot = session.clone();
        sessions.insert(thread_id, session);
        Ok(snapshot)
    }

    /// Apply a status/attention transition to a live session.
    ///
    /// The update is fenced by `expected_generation`: when the live session is
    /// owned by another generation it is left untouched and
    /// [`SessionRegistryError::GenerationMismatch`] is returned, so a stale
    /// callback from an exited runtime cannot write into its replacement.
    ///
    /// The recorded `updated_at_ms` never moves backwards, so an update that
    /// raced an earlier timestamp cannot make the projection look stale.
    ///
    /// The updated snapshot is returned while the registry lock is still
    /// held, so callers never need a follow-up read that another thread could
    /// race with a removal.
    pub fn update_state(
        &self,
        thread_id: &str,
        expected_generation: ExecutionGeneration,
        status: ThreadStatus,
        attention: ThreadAttention,
        updated_at_ms: u64,
    ) -> Result<SupervisorSession, SessionRegistryError> {
        let mut sessions = self.lock();
        let Some(session) = sessions.get_mut(thread_id) else {
            return Err(SessionRegistryError::UnknownThread(thread_id.to_owned()));
        };
        if session.generation != expected_generation {
            return Err(SessionRegistryError::GenerationMismatch {
                expected: expected_generation,
                actual: session.generation,
            });
        }
        session.status = status;
        session.attention = attention;
        session.updated_at_ms = session.updated_at_ms.max(updated_at_ms);
        Ok(session.clone())
    }

    /// One session snapshot.
    pub fn get(&self, thread_id: &str) -> Option<SupervisorSession> {
        self.lock().get(thread_id).cloned()
    }

    /// Every live session, ordered by thread id.
    pub fn list(&self) -> Vec<SupervisorSession> {
        self.lock().values().cloned().collect()
    }

    /// Drop a session and return its final snapshot.
    ///
    /// Removal is fenced by `expected_generation`: a stale runtime exit whose
    /// generation no longer owns the session is refused with
    /// [`SessionRegistryError::GenerationMismatch`], leaving the replacement
    /// generation in place.
    pub fn remove(
        &self,
        thread_id: &str,
        expected_generation: ExecutionGeneration,
    ) -> Result<SupervisorSession, SessionRegistryError> {
        let mut sessions = self.lock();
        let Some(session) = sessions.get(thread_id) else {
            return Err(SessionRegistryError::UnknownThread(thread_id.to_owned()));
        };
        if session.generation != expected_generation {
            return Err(SessionRegistryError::GenerationMismatch {
                expected: expected_generation,
                actual: session.generation,
            });
        }
        let Some(session) = sessions.remove(thread_id) else {
            return Err(SessionRegistryError::UnknownThread(thread_id.to_owned()));
        };
        Ok(session)
    }

    /// Number of live sessions.
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    /// Whether no session is live.
    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, SupervisorSession>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn validate_identifier(field: &'static str, value: &str) -> Result<(), SessionRegistryError> {
    if value.trim().is_empty() {
        return Err(SessionRegistryError::EmptyId { field });
    }
    if value.trim() != value {
        return Err(SessionRegistryError::PaddedId { field });
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    const GENERATION: ExecutionGeneration = ExecutionGeneration([7; 16]);
    const REPLACEMENT_GENERATION: ExecutionGeneration = ExecutionGeneration([9; 16]);

    fn registration(thread_id: &str) -> SupervisorSessionRegistration {
        SupervisorSessionRegistration {
            thread_id: thread_id.to_owned(),
            provider_id: "claude".to_owned(),
            instance_id: Some("work".to_owned()),
            runtime_lane: RuntimeLane::NodeSidecar,
            generation: GENERATION,
            started_at_ms: 1_000,
        }
    }

    #[test]
    fn registration_records_every_field_and_starts_launching() {
        let registry = SupervisorSessionRegistry::new();
        assert!(registry.is_empty());
        let registered = registry
            .register(registration("thread-1"))
            .expect("register");
        assert_eq!(registry.len(), 1);
        assert!(!registry.is_empty());

        let session = registry.get("thread-1").expect("registered session");
        assert_eq!(session, registered);
        assert_eq!(session.thread_id(), "thread-1");
        assert_eq!(session.provider_id(), "claude");
        assert_eq!(session.instance_id(), Some("work"));
        assert_eq!(session.runtime_lane(), RuntimeLane::NodeSidecar);
        assert_eq!(session.generation(), GENERATION);
        assert_eq!(session.status(), ThreadStatus::Launching);
        assert_eq!(session.attention(), ThreadAttention::None);
        assert_eq!(session.started_at_ms(), 1_000);
        assert_eq!(session.updated_at_ms(), 1_000);
        assert!(registry.get("missing").is_none());
    }

    #[test]
    fn status_and_attention_updates_advance_without_touching_the_start() {
        let registry = SupervisorSessionRegistry::new();
        registry
            .register(registration("thread-1"))
            .expect("register");
        for (status, attention, updated_at_ms) in [
            (ThreadStatus::Working, ThreadAttention::Working, 1_500),
            (
                ThreadStatus::NeedsApproval,
                ThreadAttention::NeedsApproval,
                2_000,
            ),
            (ThreadStatus::Idle, ThreadAttention::None, 2_500),
            (ThreadStatus::Finished, ThreadAttention::None, 3_000),
        ] {
            let updated = registry
                .update_state("thread-1", GENERATION, status, attention, updated_at_ms)
                .expect("update");
            let session = registry.get("thread-1").expect("session");
            assert_eq!(session, updated);
            assert_eq!(session.status(), status);
            assert_eq!(session.attention(), attention);
            assert_eq!(session.updated_at_ms(), updated_at_ms);
            assert_eq!(session.started_at_ms(), 1_000);
        }
    }

    #[test]
    fn the_update_timestamp_never_moves_backwards() {
        let registry = SupervisorSessionRegistry::new();
        registry
            .register(registration("thread-1"))
            .expect("register");
        registry
            .update_state(
                "thread-1",
                GENERATION,
                ThreadStatus::Working,
                ThreadAttention::Working,
                500,
            )
            .expect("stale update still applies its state");
        let session = registry.get("thread-1").expect("session");
        assert_eq!(session.status(), ThreadStatus::Working);
        assert_eq!(session.updated_at_ms(), 1_000);

        registry
            .update_state(
                "thread-1",
                GENERATION,
                ThreadStatus::Idle,
                ThreadAttention::None,
                1_750,
            )
            .expect("newer update");
        assert_eq!(
            registry.get("thread-1").expect("session").updated_at_ms(),
            1_750
        );
    }

    #[test]
    fn duplicate_threads_are_refused_until_the_live_session_is_removed() {
        let registry = SupervisorSessionRegistry::new();
        registry
            .register(registration("thread-1"))
            .expect("register");

        let mut replacement = registration("thread-1");
        replacement.generation = REPLACEMENT_GENERATION;
        replacement.runtime_lane = RuntimeLane::Acp;
        assert_eq!(
            registry.register(replacement),
            Err(SessionRegistryError::DuplicateThread("thread-1".to_owned()))
        );
        let session = registry.get("thread-1").expect("incumbent session");
        assert_eq!(session.generation(), GENERATION);
        assert_eq!(session.runtime_lane(), RuntimeLane::NodeSidecar);

        let removed = registry
            .remove("thread-1", GENERATION)
            .expect("removed session");
        assert_eq!(removed.generation(), GENERATION);
        assert!(registry.get("thread-1").is_none());
        assert!(registry.is_empty());

        let mut replacement = registration("thread-1");
        replacement.generation = REPLACEMENT_GENERATION;
        registry
            .register(replacement)
            .expect("register a fresh generation after removal");
        assert_eq!(
            registry.get("thread-1").expect("new session").generation(),
            REPLACEMENT_GENERATION
        );
    }

    #[test]
    fn a_stale_generation_cannot_update_or_remove_its_replacement() {
        let registry = SupervisorSessionRegistry::new();
        registry
            .register(registration("thread-1"))
            .expect("register first generation");
        assert_eq!(
            registry
                .remove("thread-1", GENERATION)
                .expect("retire first generation")
                .generation(),
            GENERATION
        );

        let mut replacement = registration("thread-1");
        replacement.generation = REPLACEMENT_GENERATION;
        registry
            .register(replacement)
            .expect("register replacement generation");

        let mismatch = SessionRegistryError::GenerationMismatch {
            expected: GENERATION,
            actual: REPLACEMENT_GENERATION,
        };
        assert_eq!(
            registry.update_state(
                "thread-1",
                GENERATION,
                ThreadStatus::Error,
                ThreadAttention::Error,
                2_000,
            ),
            Err(mismatch.clone())
        );
        let session = registry.get("thread-1").expect("replacement session");
        assert_eq!(session.generation(), REPLACEMENT_GENERATION);
        assert_eq!(session.status(), ThreadStatus::Launching);
        assert_eq!(session.attention(), ThreadAttention::None);
        assert_eq!(session.updated_at_ms(), 1_000);

        assert_eq!(registry.remove("thread-1", GENERATION), Err(mismatch));
        let session = registry
            .get("thread-1")
            .expect("replacement session survives stale removal");
        assert_eq!(session.generation(), REPLACEMENT_GENERATION);

        registry
            .update_state(
                "thread-1",
                REPLACEMENT_GENERATION,
                ThreadStatus::Working,
                ThreadAttention::Working,
                2_000,
            )
            .expect("current generation update");
        assert_eq!(
            registry
                .remove("thread-1", REPLACEMENT_GENERATION)
                .expect("current generation removal")
                .generation(),
            REPLACEMENT_GENERATION
        );
        assert!(registry.get("thread-1").is_none());
    }

    #[test]
    fn updates_and_removals_for_unknown_threads_do_not_mutate_the_registry() {
        let registry = SupervisorSessionRegistry::new();
        assert_eq!(
            registry.update_state(
                "missing",
                GENERATION,
                ThreadStatus::Working,
                ThreadAttention::Working,
                2_000,
            ),
            Err(SessionRegistryError::UnknownThread("missing".to_owned()))
        );
        assert_eq!(
            registry.remove("missing", GENERATION),
            Err(SessionRegistryError::UnknownThread("missing".to_owned()))
        );
        assert!(registry.is_empty());

        registry.register(registration("kept")).expect("register");
        assert_eq!(
            registry.update_state(
                "missing",
                GENERATION,
                ThreadStatus::Error,
                ThreadAttention::Error,
                2_000,
            ),
            Err(SessionRegistryError::UnknownThread("missing".to_owned()))
        );
        assert_eq!(registry.len(), 1);
        assert_eq!(
            registry.get("kept").expect("kept session").status(),
            ThreadStatus::Launching
        );
    }

    #[test]
    fn list_returns_thread_sorted_snapshots() {
        let registry = SupervisorSessionRegistry::new();
        for thread_id in ["c", "a", "b"] {
            registry
                .register(registration(thread_id))
                .expect("register");
        }
        let sessions = registry.list();
        let ids: Vec<&str> = sessions.iter().map(SupervisorSession::thread_id).collect();
        assert_eq!(ids, ["a", "b", "c"]);

        let before = registry.get("a").expect("a");
        registry
            .update_state(
                "a",
                GENERATION,
                ThreadStatus::Working,
                ThreadAttention::Working,
                2_000,
            )
            .expect("update a");
        assert_eq!(before.status(), ThreadStatus::Launching);
        assert_eq!(
            registry.get("a").expect("a after update").status(),
            ThreadStatus::Working
        );
    }

    #[test]
    fn blank_or_padded_identifiers_are_refused() {
        let registry = SupervisorSessionRegistry::new();

        for thread_id in ["", "  ", " thread-1", "thread-1 "] {
            let candidate = registration(thread_id);
            let expected = if thread_id.trim().is_empty() {
                SessionRegistryError::EmptyId { field: "thread id" }
            } else {
                SessionRegistryError::PaddedId { field: "thread id" }
            };
            assert_eq!(registry.register(candidate), Err(expected), "{thread_id:?}");
        }

        for provider_id in ["", "  ", " claude", "claude "] {
            let mut candidate = registration("thread-1");
            candidate.provider_id = provider_id.to_owned();
            let expected = if provider_id.trim().is_empty() {
                SessionRegistryError::EmptyId {
                    field: "provider id",
                }
            } else {
                SessionRegistryError::PaddedId {
                    field: "provider id",
                }
            };
            assert_eq!(
                registry.register(candidate),
                Err(expected),
                "{provider_id:?}"
            );
        }

        for instance_id in ["", "  ", " work", "work "] {
            let mut candidate = registration("thread-1");
            candidate.instance_id = Some(instance_id.to_owned());
            let expected = if instance_id.trim().is_empty() {
                SessionRegistryError::EmptyId {
                    field: "instance id",
                }
            } else {
                SessionRegistryError::PaddedId {
                    field: "instance id",
                }
            };
            assert_eq!(
                registry.register(candidate),
                Err(expected),
                "{instance_id:?}"
            );
        }
        assert!(registry.is_empty());

        let mut no_instance = registration("thread-1");
        no_instance.instance_id = None;
        registry
            .register(no_instance)
            .expect("register without instance");
        assert_eq!(
            registry.get("thread-1").expect("session").instance_id(),
            None
        );
    }

    #[test]
    fn every_runtime_lane_round_trips() {
        let lanes = [
            RuntimeLane::Acp,
            RuntimeLane::CodexJsonRpc,
            RuntimeLane::OpenCodeHttpSse,
            RuntimeLane::MuseMsp,
            RuntimeLane::PiJsonl,
            RuntimeLane::DevinAcp,
            RuntimeLane::AntigravityAcp,
            RuntimeLane::GrokAcp,
            RuntimeLane::ClaudeStreamJson,
            RuntimeLane::NodeSidecar,
        ];
        let registry = SupervisorSessionRegistry::new();
        for (index, lane) in lanes.into_iter().enumerate() {
            let thread_id = format!("thread-{index}");
            let mut candidate = registration(&thread_id);
            candidate.runtime_lane = lane;
            registry.register(candidate).expect("register lane");
            assert_eq!(
                registry
                    .get(&thread_id)
                    .expect("lane session")
                    .runtime_lane(),
                lane
            );
        }
        assert_eq!(registry.len(), lanes.len());
    }

    #[test]
    fn concurrent_registrations_are_thread_safe() {
        const WORKERS: usize = 8;
        const PER_WORKER: usize = 25;
        let registry = SupervisorSessionRegistry::new();
        std::thread::scope(|scope| {
            for worker in 0..WORKERS {
                let registry = &registry;
                scope.spawn(move || {
                    for index in 0..PER_WORKER {
                        let thread_id = format!("thread-{worker}-{index}");
                        registry
                            .register(registration(&thread_id))
                            .expect("register");
                    }
                });
            }
        });
        assert_eq!(registry.len(), WORKERS * PER_WORKER);
        for worker in 0..WORKERS {
            for index in 0..PER_WORKER {
                assert!(
                    registry.get(&format!("thread-{worker}-{index}")).is_some(),
                    "worker {worker} registration {index} is missing"
                );
            }
        }
    }

    #[test]
    fn concurrent_duplicate_registration_admits_one_writer() {
        const WORKERS: usize = 8;
        let registry = SupervisorSessionRegistry::new();
        let results = Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..WORKERS {
                let registry = &registry;
                let results = &results;
                scope.spawn(move || {
                    results
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(registry.register(registration("contested")));
                });
            }
        });
        let results = results
            .into_inner()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let successes = results.iter().filter(|result| result.is_ok()).count();
        let duplicates = results
            .iter()
            .filter(|result| {
                matches!(
                    result,
                    Err(SessionRegistryError::DuplicateThread(thread_id))
                        if thread_id.as_str() == "contested"
                )
            })
            .count();
        assert_eq!((successes, duplicates), (1, WORKERS - 1));
        assert_eq!(registry.len(), 1);
    }
}
