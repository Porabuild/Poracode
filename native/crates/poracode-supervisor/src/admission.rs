//! Execution admission for supervisor-spawned agent processes.
//!
//! Decision 1 of the performance plan makes the supervisor crate the only
//! caller of `execd`'s spawn API. This module enforces that at the type level:
//! [`ExecdSpawnSpec`] has private fields and no public constructor, so the only
//! way to obtain one is through [`SupervisorAdmissionGuard::admit`], which is
//! bound to the custody identity the host holds for its data root.
//!
//! Every admitted spawn receives a strictly increasing
//! [`ExecutionGeneration`]. The generation is the supervisor's monotonic
//! execution counter; a completion callback carrying an older generation is
//! stale and must not mutate the thread that replaced it.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Mutex;

use poracode_custody::{ExecutionGeneration, FencingEpoch, HostRootId};
use serde_json::{Value, json};

/// The custody identity a supervisor holds for one owned host root.
///
/// This is the supervisor-side projection of the host's held owner lease
/// (`poracode_hostd::ownership::CustodyGuard`): the stable root identity plus
/// the durable fencing epoch. No spawn can be admitted without one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CustodyGuard {
    root: HostRootId,
    epoch: FencingEpoch,
}

impl CustodyGuard {
    /// Bind a supervisor to one held host root and fencing epoch.
    pub const fn new(root: HostRootId, epoch: FencingEpoch) -> Self {
        Self { root, epoch }
    }

    /// The stable host root identity.
    pub const fn host_root_id(&self) -> HostRootId {
        self.root
    }

    /// The durable fencing epoch this owner incarnation holds.
    pub const fn fencing_epoch(&self) -> FencingEpoch {
        self.epoch
    }
}

/// A caller-supplied spawn request before admission.
///
/// Unlike [`ExecdSpawnSpec`], this value carries no custody or generation
/// identity; it is only an intention until [`SupervisorAdmissionGuard::admit`]
/// accepts it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpawnRequest {
    /// Thread the execution belongs to.
    pub thread_id: String,
    /// Provider command (or provider-host launcher).
    pub command: String,
    /// Command arguments.
    pub args: Vec<String>,
    /// Working directory for the agent process.
    pub cwd: String,
    /// Extra environment overrides.
    pub env: BTreeMap<String, String>,
    /// Initial terminal columns.
    pub cols: u16,
    /// Initial terminal rows.
    pub rows: u16,
}

impl SpawnRequest {
    /// A request with the conventional 80x24 initial terminal size.
    pub fn new(
        thread_id: impl Into<String>,
        command: impl Into<String>,
        cwd: impl Into<String>,
    ) -> Self {
        Self {
            thread_id: thread_id.into(),
            command: command.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            env: BTreeMap::new(),
            cols: 80,
            rows: 24,
        }
    }

    /// Append command arguments.
    pub fn with_args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.args = args.into_iter().map(Into::into).collect();
        self
    }

    /// Add one environment override.
    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    /// Set the initial terminal size.
    pub const fn with_size(mut self, cols: u16, rows: u16) -> Self {
        self.cols = cols;
        self.rows = rows;
        self
    }
}

/// Why an admission request was refused. A refusal never reaches `execd`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdmissionError {
    /// The thread id is empty or whitespace-only.
    EmptyThreadId,
    /// The command is empty or whitespace-only.
    EmptyCommand,
    /// The working directory is empty or whitespace-only.
    EmptyCwd,
    /// A text field carries an embedded NUL byte.
    NulByte {
        /// Name of the offending field.
        field: &'static str,
    },
    /// An environment key is empty or contains `=`.
    InvalidEnvKey(String),
    /// The terminal size has a zero dimension.
    InvalidDimensions,
    /// The `u64` execution-generation counter is exhausted.
    GenerationExhausted,
}

impl fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyThreadId => write!(f, "thread id must not be empty"),
            Self::EmptyCommand => write!(f, "command must not be empty"),
            Self::EmptyCwd => write!(f, "cwd must not be empty"),
            Self::NulByte { field } => write!(f, "{field} must not contain a NUL byte"),
            Self::InvalidEnvKey(key) => write!(f, "invalid environment key {key:?}"),
            Self::InvalidDimensions => write!(f, "terminal cols and rows must be non-zero"),
            Self::GenerationExhausted => write!(f, "execution generation counter is exhausted"),
        }
    }
}

impl std::error::Error for AdmissionError {}

/// A typed, admitted request to start one `execd` PTY session.
///
/// The fields are private and there is no public constructor: the supervisor
/// admission guard is the sole constructor, which keeps spawn authority inside
/// this crate (decision 1).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExecdSpawnSpec {
    execution: ExecutionGeneration,
    thread_id: String,
    command: String,
    args: Vec<String>,
    cwd: String,
    env: BTreeMap<String, String>,
    cols: u16,
    rows: u16,
}

impl ExecdSpawnSpec {
    fn construct(execution: ExecutionGeneration, request: SpawnRequest) -> Self {
        Self {
            execution,
            thread_id: request.thread_id,
            command: request.command,
            args: request.args,
            cwd: request.cwd,
            env: request.env,
            cols: request.cols,
            rows: request.rows,
        }
    }

    /// The monotonic execution generation assigned at admission.
    pub const fn execution_generation(&self) -> ExecutionGeneration {
        self.execution
    }

    /// Lowercase hex encoding of the execution generation.
    pub fn execution_generation_hex(&self) -> String {
        generation_hex(self.execution)
    }

    /// The thread this execution belongs to.
    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    /// The provider command.
    pub fn command(&self) -> &str {
        &self.command
    }

    /// Command arguments.
    pub fn args(&self) -> &[String] {
        &self.args
    }

    /// Working directory.
    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    /// Environment overrides.
    pub fn env(&self) -> &BTreeMap<String, String> {
        &self.env
    }

    /// Initial terminal columns.
    pub const fn cols(&self) -> u16 {
        self.cols
    }

    /// Initial terminal rows.
    pub const fn rows(&self) -> u16 {
        self.rows
    }

    /// The `start` request body in `execd`'s wire shape.
    pub fn to_exec_json(&self) -> Value {
        json!({
            "command": self.command,
            "args": self.args,
            "cwd": self.cwd,
            "env": self.env,
            "cols": self.cols,
            "rows": self.rows,
        })
    }
}

struct AdmissionState {
    issued: u64,
    current: ExecutionGeneration,
}

/// The sole admission point between supervisor threads and `execd`.
pub struct SupervisorAdmissionGuard {
    custody: CustodyGuard,
    state: Mutex<AdmissionState>,
}

impl SupervisorAdmissionGuard {
    /// A guard bound to `custody`; no execution has been admitted yet.
    pub fn new(custody: CustodyGuard) -> Self {
        Self {
            custody,
            state: Mutex::new(AdmissionState {
                issued: 0,
                current: ExecutionGeneration([0; 16]),
            }),
        }
    }

    /// The custody identity this guard admits against.
    pub const fn custody(&self) -> CustodyGuard {
        self.custody
    }

    /// The most recently admitted execution generation.
    pub fn current_generation(&self) -> ExecutionGeneration {
        self.lock().current
    }

    /// How many executions this guard has admitted.
    pub fn issued(&self) -> u64 {
        self.lock().issued
    }

    /// Whether `generation` is still the newest admitted generation.
    ///
    /// A completion, timeout, or hook report that is not current belongs to a
    /// replaced execution and must be ignored.
    pub fn is_current(&self, generation: ExecutionGeneration) -> bool {
        self.lock().current == generation
    }

    /// Validate `request`, assign the next monotonic execution generation, and
    /// mint the typed `execd` spawn request.
    pub fn admit(&self, request: SpawnRequest) -> Result<ExecdSpawnSpec, AdmissionError> {
        validate(&request)?;
        let mut state = self.lock();
        let next = state
            .issued
            .checked_add(1)
            .ok_or(AdmissionError::GenerationExhausted)?;
        let execution = generation_from_counter(next);
        state.issued = next;
        state.current = execution;
        Ok(ExecdSpawnSpec::construct(execution, request))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, AdmissionState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn validate(request: &SpawnRequest) -> Result<(), AdmissionError> {
    if request.thread_id.trim().is_empty() {
        return Err(AdmissionError::EmptyThreadId);
    }
    if request.command.trim().is_empty() {
        return Err(AdmissionError::EmptyCommand);
    }
    if request.cwd.trim().is_empty() {
        return Err(AdmissionError::EmptyCwd);
    }
    for (field, value) in [
        ("thread id", request.thread_id.as_str()),
        ("command", request.command.as_str()),
        ("cwd", request.cwd.as_str()),
    ] {
        if value.contains('\0') {
            return Err(AdmissionError::NulByte { field });
        }
    }
    if request.args.iter().any(|arg| arg.contains('\0')) {
        return Err(AdmissionError::NulByte { field: "argument" });
    }
    for (key, value) in &request.env {
        if key.is_empty() || key.contains('=') || key.contains('\0') {
            return Err(AdmissionError::InvalidEnvKey(key.clone()));
        }
        if value.contains('\0') {
            return Err(AdmissionError::NulByte {
                field: "environment value",
            });
        }
    }
    if request.cols == 0 || request.rows == 0 {
        return Err(AdmissionError::InvalidDimensions);
    }
    Ok(())
}

fn generation_from_counter(counter: u64) -> ExecutionGeneration {
    let mut bytes = [0u8; 16];
    bytes[8..].copy_from_slice(&counter.to_be_bytes());
    ExecutionGeneration(bytes)
}

fn generation_hex(generation: ExecutionGeneration) -> String {
    use std::fmt::Write;

    let mut hex = String::with_capacity(32);
    for byte in generation.0 {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn custody() -> CustodyGuard {
        CustodyGuard::new(HostRootId([7; 32]), FencingEpoch(3))
    }

    fn request() -> SpawnRequest {
        SpawnRequest::new("thread-1", "node", "/tmp/project")
            .with_args(["provider.js", "--acp"])
            .with_env("PORACODE_MODE", "test")
            .with_size(100, 40)
    }

    #[test]
    fn admission_assigns_strictly_increasing_generations() {
        let guard = SupervisorAdmissionGuard::new(custody());
        assert_eq!(guard.issued(), 0);
        assert_eq!(guard.current_generation(), ExecutionGeneration([0; 16]));

        let first = guard.admit(request()).expect("first admission");
        let second = guard.admit(request()).expect("second admission");

        assert_eq!(guard.issued(), 2);
        assert_ne!(
            first.execution_generation(),
            second.execution_generation(),
            "every admission gets a fresh generation"
        );
        assert!(
            first.execution_generation().0 < second.execution_generation().0,
            "generations must be strictly increasing"
        );
        assert!(!guard.is_current(first.execution_generation()));
        assert!(guard.is_current(second.execution_generation()));
    }

    #[test]
    fn admitted_spec_carries_the_request_and_exec_wire_shape() {
        let guard = SupervisorAdmissionGuard::new(custody());
        let spec = guard.admit(request()).expect("admission");

        assert_eq!(spec.thread_id(), "thread-1");
        assert_eq!(spec.command(), "node");
        assert_eq!(spec.args(), ["provider.js", "--acp"]);
        assert_eq!(spec.cwd(), "/tmp/project");
        assert_eq!(
            spec.env().get("PORACODE_MODE").map(String::as_str),
            Some("test")
        );
        assert_eq!((spec.cols(), spec.rows()), (100, 40));
        assert_eq!(spec.execution_generation_hex().len(), 32);

        let wire = spec.to_exec_json();
        assert_eq!(wire["command"], json!("node"));
        assert_eq!(wire["args"], json!(["provider.js", "--acp"]));
        assert_eq!(wire["cwd"], json!("/tmp/project"));
        assert_eq!(wire["env"]["PORACODE_MODE"], json!("test"));
        assert_eq!(wire["cols"], json!(100));
        assert_eq!(wire["rows"], json!(40));
        assert!(wire.get("executionGeneration").is_none());
    }

    #[test]
    fn admission_refuses_invalid_text_and_dimensions_without_consuming_a_generation() {
        let guard = SupervisorAdmissionGuard::new(custody());
        let cases = [
            (
                SpawnRequest::new(" ", "node", "/tmp"),
                AdmissionError::EmptyThreadId,
            ),
            (
                SpawnRequest::new("t", "  ", "/tmp"),
                AdmissionError::EmptyCommand,
            ),
            (SpawnRequest::new("t", "node", ""), AdmissionError::EmptyCwd),
            (
                SpawnRequest::new("t", "node", "/tmp").with_size(0, 24),
                AdmissionError::InvalidDimensions,
            ),
            (
                SpawnRequest::new("t", "node", "/tmp").with_size(80, 0),
                AdmissionError::InvalidDimensions,
            ),
            (
                SpawnRequest::new("t\0hread", "node", "/tmp"),
                AdmissionError::NulByte { field: "thread id" },
            ),
            (
                SpawnRequest::new("t", "node", "/tmp").with_args(["a\0b"]),
                AdmissionError::NulByte { field: "argument" },
            ),
        ];
        for (request, expected) in cases {
            assert_eq!(guard.admit(request), Err(expected));
        }
        assert_eq!(
            guard.admit(SpawnRequest::new("t", "node", "/tmp").with_env("A=B", "1")),
            Err(AdmissionError::InvalidEnvKey("A=B".to_owned()))
        );
        assert_eq!(
            guard.admit(SpawnRequest::new("t", "node", "/tmp").with_env("A", "1\0")),
            Err(AdmissionError::NulByte {
                field: "environment value"
            })
        );
        assert_eq!(guard.issued(), 0);
        assert_eq!(guard.current_generation(), ExecutionGeneration([0; 16]));
    }

    #[test]
    fn custody_binding_is_preserved_for_the_guard_lifetime() {
        let guard = SupervisorAdmissionGuard::new(custody());
        assert_eq!(guard.custody().host_root_id(), HostRootId([7; 32]));
        assert_eq!(guard.custody().fencing_epoch(), FencingEpoch(3));
    }
}
