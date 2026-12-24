//! Remote-access auth for `poracode-hostd` (`remote-access-auth.json`).
//!
//! Mirrors the TypeScript host's concepts (`src/host/remote/auth.ts`): pairing
//! credentials are SHA-256 hashed and single-use with a 10-minute TTL, the
//! `pairing-token` grant rotates into 24-hour bearer access plus a rotating
//! single-use refresh token on a 90-day sliding window, refresh reuse outside
//! a 24-hour undelivered-response replay grace revokes the whole session
//! family, and WebSocket tickets are 30-second single-use grants bound to the
//! minting session. Persisted sessions keep the TS file
//! shape (`accessSessions`, `revokedTokenHashes`, `rotatedRefreshHashes`);
//! pairing credentials ride along in an extra array the TS reader ignores
//! (its schema strips unknown keys). The file is written atomically with
//! `0o600` permissions (same-directory temp file + rename).

use crate::remote_audit::RemoteAudit;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Pairing credential TTL (10 minutes).
pub const PAIRING_TTL_MS: u64 = 10 * 60 * 1000;
/// Access bearer TTL (24 hours).
pub const ACCESS_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Refresh-token sliding inactivity window (90 days).
pub const REFRESH_TTL_MS: u64 = 90 * 24 * 60 * 60 * 1000;
/// How long a rotated-out refresh token may re-rotate while its successor is
/// untouched (24 hours). Mirrors `REFRESH_REPLAY_GRACE_MS` in the TS store.
pub const REFRESH_REPLAY_GRACE_MS: u64 = 24 * 60 * 60 * 1000;
/// WebSocket ticket TTL (30 seconds).
pub const WS_TICKET_TTL_MS: u64 = 30 * 1000;

/// The operator scope preset: the full historical grant set.
pub const OPERATOR_SCOPES: [&str; 7] = [
    "session:read",
    "session:operate",
    "terminal:read",
    "terminal:operate",
    "requests:resolve",
    "projects:manage",
    "ports:forward",
];
pub const ALL_SCOPES: [&str; 7] = OPERATOR_SCOPES;
/// The viewer preset: watch sessions and terminals, change nothing.
pub const VIEWER_SCOPES: [&str; 2] = ["session:read", "terminal:read"];

/// Parameters for a single-use pairing grant. `session_ttl_ms` applies to the
/// access leg produced by exchange; refresh remains available for persisted
/// grants and follows the normal inactivity window.
#[derive(Debug, Clone)]
pub struct PairingOptions {
    pub scopes: Vec<String>,
    pub label: Option<String>,
    pub ttl_ms: u64,
    pub ephemeral: bool,
    pub session_ttl_ms: Option<u64>,
}

/// An auth failure carrying the wire error code and HTTP status.
#[derive(Debug, Clone)]
pub struct AuthError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl AuthError {
    fn new(status: u16, code: &'static str, message: &str) -> Self {
        AuthError {
            status,
            code,
            message: message.to_owned(),
            details: None,
        }
    }

    fn invalid_pairing() -> Self {
        Self::new(401, "invalid_pairing_token", "Invalid pairing token.")
    }

    fn invalid_refresh() -> Self {
        Self::new(401, "invalid_refresh_token", "Invalid refresh token.")
    }

    fn invalid_access() -> Self {
        Self::new(401, "invalid_access_token", "Invalid access token.")
    }

    fn internal(error: String) -> Self {
        AuthError {
            status: 500,
            code: "internal_error",
            message: error,
            details: None,
        }
    }
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AuthError {}

/// A bearer-authenticated session (as returned to the HTTP layer).
#[derive(Debug, Clone)]
pub struct AuthenticatedSession {
    pub session_id: String,
    pub scopes: Vec<String>,
    ephemeral: bool,
}

impl AuthenticatedSession {
    /// Only the desktop app's own window gets a session that is never saved. A
    /// restart or reconnect replaces it.
    pub fn is_app_window(&self) -> bool {
        self.ephemeral
    }
}

/// One paired-session row for the session-management routes, shaped like the
/// TypeScript `remoteAccessSessionSchema` (`src/shared/remote/protocol/core.ts`):
/// `id`, `scopes`, `client`, `issuedAt`, `expiresAt`, `connected`, and the
/// optional `lastConnectedAt`. Token hashes never leave the auth store; the
/// client metadata is the schema-valid pairing payload it was created with.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<Value>,
    pub issued_at: String,
    pub expires_at: String,
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingRecord {
    #[serde(skip)]
    transient: bool,
    id: String,
    token_hash: String,
    scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    expires_at_ms: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    ephemeral: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccessSession {
    id: String,
    token_hash: String,
    scopes: Vec<String>,
    /// Client metadata echoed from the pairing exchange. Kept as raw JSON so
    /// schema-valid fields this host does not model survive a rewrite (the TS
    /// reader accepts the same additive shape).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client: Option<Value>,
    issued_at_ms: u64,
    expires_at_ms: u64,
    /// Last successful session connection, tracked like the TS host's
    /// `markSessionConnected`: every authenticated API call refreshes it in
    /// memory, and a WebSocket upgrade (`mark_session_connected`) persists it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_connected_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    ephemeral: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokedToken {
    token_hash: String,
    expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RotatedRefresh {
    token_hash: String,
    session_id: String,
    expires_at_ms: u64,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedFile {
    #[serde(default)]
    access_sessions: Vec<AccessSession>,
    #[serde(default)]
    revoked_token_hashes: Vec<RevokedToken>,
    #[serde(default)]
    rotated_refresh_hashes: Vec<RotatedRefresh>,
    #[serde(default)]
    pairing_credentials: Vec<PairingRecord>,
}

#[derive(Debug, Clone)]
struct WsTicket {
    session_id: String,
    expires_at_ms: u64,
}

#[derive(Debug, Clone)]
struct EnvironmentWsTicket {
    session_id: String,
    environment_id: String,
    expires_at_ms: u64,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// One in-memory replay grace: a rotated-out refresh hash mapped to the
/// untouched successor its rotation produced. Never persisted, so a restart
/// treats a replay as reuse, matching the TS store.
#[derive(Debug, Clone)]
struct ReplayGrace {
    session_id: String,
    successor_token_hash: String,
    successor_refresh_hash: String,
    rotated_at_ms: u64,
}

struct AuthState {
    file: PersistedFile,
    /// Failed durable revocations remain in the persisted-shaped state for
    /// management retries, but their credentials are denied in this owner.
    denied_sessions: HashSet<String>,
    tickets: HashMap<String, WsTicket>,
    environment_tickets: HashMap<String, EnvironmentWsTicket>,
    /// Presented refresh hash -> untouched successor pair.
    refresh_replay_grace: HashMap<String, ReplayGrace>,
    /// Successor access-token hash -> the presented hash whose grace it holds.
    replay_grace_by_successor_token: HashMap<String, String>,
    media_lifetimes: HashMap<String, Vec<(u64, crate::forward_registry::ForwardLifetime)>>,
}

/// The persisted remote-access auth store (`<root>/remote-access-auth.json`).
pub struct AuthStore {
    path: PathBuf,
    state: std::sync::Mutex<AuthState>,
    /// Live connections by session. Held here so that every way of revoking a
    /// session also ends its open WebSockets.
    connections: crate::ws::WsRevocationRegistry,
    audit: RemoteAudit,
    pairing_consumed: std::sync::OnceLock<PairingConsumed>,
}

/// Told which pairing credential an exchange just consumed.
type PairingConsumed = Box<dyn Fn(&str) + Send + Sync>;

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub(crate) fn iso(ms: u64) -> String {
    poracode_hostdb_writer::writer::format_iso8601(i64::try_from(ms).unwrap_or(i64::MAX))
}

pub(crate) fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `<prefix>_<64 lowercase hex chars>` from 32 bytes of UUIDv4 entropy.
fn random_token(prefix: &str) -> Result<String, AuthError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| AuthError::internal("Credential generation failed".into()))?;
    Ok(format!("{prefix}_{}", hex(&bytes)))
}

fn has_scopes(granted: &[String], required: &[&str]) -> bool {
    required
        .iter()
        .all(|scope| granted.iter().any(|g| g == scope))
}

fn retention_deadline(session: &AccessSession) -> u64 {
    let mut deadline = session.expires_at_ms;
    if session.refresh_token_hash.is_some() {
        deadline = deadline.max(session.refresh_expires_at_ms.unwrap_or(0));
    }
    deadline
}

fn validate_pairing_options(options: &PairingOptions) -> Result<(), AuthError> {
    if options.ttl_ms == 0 || options.session_ttl_ms == Some(0) {
        return Err(AuthError::new(
            400,
            "invalid_pairing_options",
            "Pairing and session lifetimes must be positive.",
        ));
    }
    if options
        .scopes
        .iter()
        .any(|scope| !ALL_SCOPES.contains(&scope.as_str()))
        || options
            .scopes
            .iter()
            .enumerate()
            .any(|(i, scope)| options.scopes[..i].contains(scope))
    {
        return Err(AuthError::new(
            400,
            "invalid_scopes",
            "The pairing grant contains an unknown or duplicate scope.",
        ));
    }
    if options
        .label
        .as_ref()
        .is_some_and(|label| label.trim().is_empty() || label.encode_utf16().count() > 256)
    {
        return Err(AuthError::new(
            400,
            "invalid_pairing_options",
            "Pairing label must contain 1 to 256 characters.",
        ));
    }
    Ok(())
}

impl AuthStore {
    /// Open the store at `path`, loading any persisted state. A missing or
    /// unparseable file starts empty (the TS reader's behavior).
    pub fn open(path: &Path) -> Self {
        Self::from_file(path, read_file(path))
    }

    pub(crate) fn open_managed(path: &Path) -> Result<Self, String> {
        let file = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                "Invalid stored remote sessions; refusing to overwrite them.".to_owned()
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => PersistedFile::default(),
            Err(error) => return Err(format!("Cannot read stored remote sessions: {error}")),
        };
        Ok(Self::from_file(path, file))
    }

    fn from_file(path: &Path, file: PersistedFile) -> Self {
        AuthStore {
            path: path.to_path_buf(),
            state: std::sync::Mutex::new(AuthState {
                file,
                denied_sessions: HashSet::new(),
                tickets: HashMap::new(),
                environment_tickets: HashMap::new(),
                refresh_replay_grace: HashMap::new(),
                replay_grace_by_successor_token: HashMap::new(),
                media_lifetimes: HashMap::new(),
            }),
            connections: Default::default(),
            audit: RemoteAudit::new(path.parent().unwrap_or(Path::new(".")).to_path_buf()),
            pairing_consumed: Default::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, AuthState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn audit(&self) -> &RemoteAudit {
        &self.audit
    }

    /// Wait for queued audit lines before the process exits.
    pub fn flush_audit(&self) {
        self.audit.flush();
    }

    fn audit_pairing(&self, id: &str, scopes: &[String], label: Option<&str>) {
        let mut detail = json!({ "pairingId": id, "scopes": scopes.join(" ") });
        if let Some(label) = label {
            detail["label"] = json!(label);
        }
        self.audit.record("pair", None, detail);
    }

    /// The auth file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn persist(state: &AuthState, path: &Path) -> Result<(), AuthError> {
        let mut persisted = state.file.clone();
        persisted
            .access_sessions
            .retain(|session| !session.ephemeral);
        persisted
            .pairing_credentials
            .retain(|pairing| !pairing.ephemeral && !pairing.transient);
        persisted.rotated_refresh_hashes.retain(|entry| {
            !state
                .file
                .access_sessions
                .iter()
                .any(|s| s.ephemeral && s.id == entry.session_id)
        });
        let text = serde_json::to_string_pretty(&persisted)
            .map_err(|e| AuthError::internal(e.to_string()))?;
        crate::private_file::replace(path, &format!("{text}\n"))
            .map_err(|e| AuthError::internal(e.to_string()))
    }

    fn prune(state: &mut AuthState, now: u64) {
        state
            .file
            .pairing_credentials
            .retain(|p| p.expires_at_ms > now);
        state
            .file
            .access_sessions
            .retain(|s| retention_deadline(s) > now);
        state
            .file
            .revoked_token_hashes
            .retain(|r| r.expires_at_ms > now);
        state
            .file
            .rotated_refresh_hashes
            .retain(|r| r.expires_at_ms > now);
        state.tickets.retain(|_, t| t.expires_at_ms > now);
        state
            .environment_tickets
            .retain(|_, t| t.expires_at_ms > now);
        let stale: Vec<String> = state
            .refresh_replay_grace
            .iter()
            .filter(|(_, grace)| now.saturating_sub(grace.rotated_at_ms) > REFRESH_REPLAY_GRACE_MS)
            .map(|(hash, _)| hash.clone())
            .collect();
        for hash in stale {
            Self::close_replay_grace(state, &hash);
        }
    }

    fn is_revoked(state: &AuthState, token_hash: &str, now: u64) -> bool {
        state
            .file
            .revoked_token_hashes
            .iter()
            .any(|r| r.token_hash == token_hash && r.expires_at_ms > now)
    }

    fn is_managed_denied(state: &AuthState, session_id: &str) -> bool {
        state.denied_sessions.contains(session_id)
    }

    /// Close one presented hash's replay grace and its successor index entry.
    fn close_replay_grace(state: &mut AuthState, presented_hash: &str) {
        let Some(grace) = state.refresh_replay_grace.remove(presented_hash) else {
            return;
        };
        if state
            .replay_grace_by_successor_token
            .get(&grace.successor_token_hash)
            .map(String::as_str)
            == Some(presented_hash)
        {
            state
                .replay_grace_by_successor_token
                .remove(&grace.successor_token_hash);
        }
    }

    /// Open (or replace) the grace for a presented hash. Repeated unused
    /// replays pass the first rotation's clock so the window never stretches.
    fn open_replay_grace(
        state: &mut AuthState,
        presented_hash: &str,
        successor: &AccessSession,
        rotated_at_ms: u64,
    ) {
        Self::close_replay_grace(state, presented_hash);
        let Some(successor_refresh_hash) = successor.refresh_token_hash.clone() else {
            return;
        };
        state.refresh_replay_grace.insert(
            presented_hash.to_owned(),
            ReplayGrace {
                session_id: successor.id.clone(),
                successor_token_hash: successor.token_hash.clone(),
                successor_refresh_hash,
                rotated_at_ms,
            },
        );
        state
            .replay_grace_by_successor_token
            .insert(successor.token_hash.clone(), presented_hash.to_owned());
    }

    /// Rotating the successor refresh token closes its predecessor's window.
    fn close_replay_grace_for_successor_refresh(
        state: &mut AuthState,
        successor_refresh_hash: &str,
    ) {
        let presented: Vec<String> = state
            .refresh_replay_grace
            .iter()
            .filter(|(_, grace)| grace.successor_refresh_hash == successor_refresh_hash)
            .map(|(hash, _)| hash.clone())
            .collect();
        for hash in presented {
            Self::close_replay_grace(state, &hash);
        }
    }

    fn close_replay_graces_for_session(state: &mut AuthState, session_id: &str) {
        let presented: Vec<String> = state
            .refresh_replay_grace
            .iter()
            .filter(|(_, grace)| grace.session_id == session_id)
            .map(|(hash, _)| hash.clone())
            .collect();
        for hash in presented {
            Self::close_replay_grace(state, &hash);
        }
    }

    /// The current session when `presented_hash` was rotated into a successor
    /// that is still untouched and inside the grace window; otherwise `None`
    /// (the presentation is reuse).
    fn replayable_successor(
        state: &mut AuthState,
        presented_hash: &str,
        now: u64,
    ) -> Option<usize> {
        let grace = state.refresh_replay_grace.get(presented_hash).cloned()?;
        if now.saturating_sub(grace.rotated_at_ms) > REFRESH_REPLAY_GRACE_MS {
            Self::close_replay_grace(state, presented_hash);
            return None;
        }
        let index = state
            .file
            .access_sessions
            .iter()
            .position(|session| session.token_hash == grace.successor_token_hash);
        let Some(index) = index else {
            Self::close_replay_grace(state, presented_hash);
            return None;
        };
        let invalid = {
            let session = &state.file.access_sessions[index];
            session.id != grace.session_id
                || session.refresh_token_hash.as_deref()
                    != Some(grace.successor_refresh_hash.as_str())
                || Self::is_revoked(state, &session.token_hash, now)
        };
        if invalid {
            Self::close_replay_grace(state, presented_hash);
            return None;
        }
        Some(index)
    }

    /// Register only the digest supplied by the owner that displayed the
    /// invitation. Never persist a managed invitation or extend its deadline.
    pub fn register_invitation(
        &self,
        id: String,
        hash: String,
        expires_at_ms: u64,
        options: PairingOptions,
    ) -> Result<(), AuthError> {
        validate_pairing_options(&options)?;
        let now = now_ms();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) || expires_at_ms <= now
        {
            return Err(AuthError::invalid_pairing());
        }
        let mut state = self.lock();
        Self::prune(&mut state, now);
        if state
            .file
            .pairing_credentials
            .iter()
            .any(|p| p.token_hash == hash || p.id == id)
        {
            return Err(AuthError::invalid_pairing());
        }
        self.audit_pairing(&id, &options.scopes, options.label.as_deref());
        state.file.pairing_credentials.push(PairingRecord {
            transient: true,
            id,
            token_hash: hash,
            scopes: options.scopes,
            label: options.label,
            expires_at_ms,
            ephemeral: options.ephemeral,
            session_ttl_ms: options.session_ttl_ms,
        });
        Ok(())
    }

    pub fn forget_invitation(&self, id: &str) {
        self.lock()
            .file
            .pairing_credentials
            .retain(|p| !p.transient || p.id != id);
    }

    pub fn mint_pairing_with_options(
        &self,
        options: PairingOptions,
        transient: bool,
    ) -> Result<(String, String, String), AuthError> {
        validate_pairing_options(&options)?;
        let now = now_ms();
        let credential = random_token("lc_pair")?;
        let id = uuid::Uuid::new_v4().to_string();
        let expires_at_ms = now.checked_add(options.ttl_ms).ok_or_else(|| {
            AuthError::new(
                400,
                "invalid_pairing_options",
                "Pairing lifetime is out of range.",
            )
        })?;
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let (scopes, label) = (options.scopes.clone(), options.label.clone());
        state.file.pairing_credentials.push(PairingRecord {
            transient,
            id: id.clone(),
            token_hash: sha256_hex(&credential),
            scopes: options.scopes,
            label: options.label,
            expires_at_ms,
            ephemeral: options.ephemeral,
            session_ttl_ms: options.session_ttl_ms,
        });
        if !transient && !options.ephemeral {
            Self::persist(&state, &self.path)?;
        }
        self.audit_pairing(&id, &scopes, label.as_deref());
        Ok((credential, iso(expires_at_ms), id))
    }

    /// Mint a single-use default operator pairing credential.
    pub fn mint_pairing(&self) -> Result<(String, String, String), AuthError> {
        self.mint_pairing_with_options(
            PairingOptions {
                scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                label: None,
                ttl_ms: PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
    }

    /// Exchange a pairing credential for an access + refresh token pair.
    /// The credential is single-use; requested scopes may narrow but never
    /// widen the grant. `client` is the (optional) pairing-exchange client
    /// metadata persisted on the session.
    pub fn exchange_pairing(
        &self,
        credential: &str,
        requested_scopes: Option<&[String]>,
        client: Option<Value>,
    ) -> Result<Value, AuthError> {
        self.exchange_pairing_with_ttl(credential, requested_scopes, client, None)
    }

    pub fn exchange_pairing_with_ttl(
        &self,
        credential: &str,
        requested_scopes: Option<&[String]>,
        client: Option<Value>,
        requested_ttl_ms: Option<u64>,
    ) -> Result<Value, AuthError> {
        let now = now_ms();
        let token_hash = sha256_hex(credential);
        let access_token = random_token("lc_access")?;
        let refresh_token = random_token("lc_refresh")?;
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let Some(index) = state
            .file
            .pairing_credentials
            .iter()
            .position(|p| p.token_hash == token_hash)
        else {
            return Err(AuthError::invalid_pairing());
        };
        let grant = state.file.pairing_credentials[index].clone();
        let scopes: Vec<String> = match requested_scopes {
            Some(requested) => {
                let required: Vec<&str> = requested.iter().map(String::as_str).collect();
                if !has_scopes(&grant.scopes, &required) {
                    return Err(AuthError::new(
                        403,
                        "scope_not_granted",
                        "Pairing token does not grant the requested scopes.",
                    ));
                }
                requested.to_vec()
            }
            None => grant.scopes.clone(),
        };
        if let Some(scopes) = requested_scopes
            && (scopes
                .iter()
                .any(|scope| !ALL_SCOPES.contains(&scope.as_str()))
                || scopes
                    .iter()
                    .enumerate()
                    .any(|(i, scope)| scopes[..i].contains(scope)))
        {
            return Err(AuthError::new(
                400,
                "invalid_scopes",
                "The requested scope list contains an unknown or duplicate scope.",
            ));
        }
        let session_ttl_ms = requested_ttl_ms.or(grant.session_ttl_ms);
        if session_ttl_ms == Some(0) {
            return Err(AuthError::new(
                400,
                "invalid_session_ttl",
                "Session lifetime must be positive.",
            ));
        }
        let access_ttl_ms = session_ttl_ms.unwrap_or(ACCESS_TTL_MS);
        let expires_at_ms = now.checked_add(access_ttl_ms).ok_or_else(|| {
            AuthError::new(
                400,
                "invalid_session_ttl",
                "Session lifetime is out of range.",
            )
        })?;
        let refresh_expires_at_ms = now + REFRESH_TTL_MS;
        let session = AccessSession {
            id: uuid::Uuid::new_v4().to_string(),
            token_hash: sha256_hex(&access_token),
            scopes: scopes.clone(),
            client,
            issued_at_ms: now,
            expires_at_ms,
            last_connected_at_ms: None,
            refresh_token_hash: Some(sha256_hex(&refresh_token)),
            refresh_expires_at_ms: Some(refresh_expires_at_ms),
            ephemeral: grant.ephemeral,
            session_ttl_ms,
        };
        let session_id = session.id.clone();
        let mut exchange = json!({ "grant": "pairing-token", "scopes": scopes.join(" ") });
        for (field, key) in [("label", "clientLabel"), ("deviceType", "deviceType")] {
            if let Some(value) = session.client.as_ref().and_then(|c| c[field].as_str()) {
                exchange[key] = json!(value);
            }
        }
        state.file.pairing_credentials.remove(index);
        state.file.access_sessions.push(session);
        if !grant.ephemeral
            && let Err(error) = Self::persist(&state, &self.path)
        {
            // The caller never receives the tokens, so a session the file does
            // not hold must not stand, and the single-use credential must be
            // restored at its original position for the client's retry.
            state.file.access_sessions.retain(|s| s.id != session_id);
            state.file.pairing_credentials.insert(index, grant);
            return Err(error);
        }
        drop(state);
        self.audit
            .record("token_exchange", Some(&session_id), exchange);
        if let Some(hook) = self.pairing_consumed.get() {
            hook(credential);
        }
        Ok(token_result(
            &access_token,
            &refresh_token,
            expires_at_ms,
            refresh_expires_at_ms,
            &scopes,
            &session_id,
        ))
    }

    /// Rotate a refresh token. The presented token is single-use, with the
    /// TS store's 24-hour replay grace: while its successor pair is untouched,
    /// presenting a rotated-out token again re-rotates instead of revoking.
    /// Any use of the successor (bearer or refresh) closes that window; reuse
    /// after closure/expiry revokes the whole session family.
    pub fn refresh(&self, refresh_token: &str) -> Result<Value, AuthError> {
        let now = now_ms();
        let presented_hash = sha256_hex(refresh_token);
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let rotated_index = state
            .file
            .rotated_refresh_hashes
            .iter()
            .position(|r| r.token_hash == presented_hash);
        let session_index = match rotated_index {
            Some(rotated_index) => {
                match Self::replayable_successor(&mut state, &presented_hash, now) {
                    Some(index) => index,
                    None => {
                        let session_id = state.file.rotated_refresh_hashes[rotated_index]
                            .session_id
                            .clone();
                        if Self::is_managed_denied(&state, &session_id) {
                            return Err(AuthError::invalid_refresh());
                        }
                        let ephemeral = state
                            .file
                            .access_sessions
                            .iter()
                            .any(|session| session.id == session_id && session.ephemeral);
                        self.audit.record(
                            "refresh_reuse",
                            Some(&session_id),
                            json!({ "grant": "refresh_token" }),
                        );
                        revoke_family(&mut state, &session_id);
                        crate::ws::revoke_ws_session(&self.connections, &session_id);
                        if !ephemeral && let Err(error) = Self::persist(&state, &self.path) {
                            eprintln!(
                                "poracode-hostd: failed to persist refresh-reuse revocation: {error}"
                            );
                        }
                        let mut error = AuthError::new(
                            401,
                            "refresh_token_reused",
                            "Refresh token reuse detected; the session family was revoked.",
                        );
                        error.details = Some(json!({"sessionId": session_id}));
                        return Err(error);
                    }
                }
            }
            None => {
                let Some(index) =
                    state.file.access_sessions.iter().position(|s| {
                        s.refresh_token_hash.as_deref() == Some(presented_hash.as_str())
                    })
                else {
                    return Err(AuthError::invalid_refresh());
                };
                // Rotating the successor is its use: its predecessor's replay
                // window closes before the successor pair is replaced.
                Self::close_replay_grace_for_successor_refresh(&mut state, &presented_hash);
                index
            }
        };
        let session = state.file.access_sessions[session_index].clone();
        if Self::is_managed_denied(&state, &session.id) {
            return Err(AuthError::invalid_refresh());
        }
        if session.refresh_expires_at_ms.unwrap_or(0) <= now
            || Self::is_revoked(&state, &presented_hash, now)
            || Self::is_revoked(&state, &session.token_hash, now)
        {
            return Err(AuthError::invalid_refresh());
        }
        let old_refresh_hash = session.refresh_token_hash.clone();
        let access_token = random_token("lc_access")?;
        let refresh_token = random_token("lc_refresh")?;
        let access_ttl_ms = session.session_ttl_ms.unwrap_or(ACCESS_TTL_MS);
        let expires_at_ms = now.checked_add(access_ttl_ms).ok_or_else(|| {
            AuthError::new(
                400,
                "invalid_session_ttl",
                "Session lifetime is out of range.",
            )
        })?;
        let refresh_expires_at_ms = now + REFRESH_TTL_MS;
        let mut rotated = session.clone();
        rotated.token_hash = sha256_hex(&access_token);
        rotated.refresh_token_hash = Some(sha256_hex(&refresh_token));
        rotated.expires_at_ms = expires_at_ms;
        rotated.refresh_expires_at_ms = Some(refresh_expires_at_ms);

        let prior_grace = state.refresh_replay_grace.get(&presented_hash).cloned();
        // The hash this rotation marks rotated is the session's CURRENT refresh
        // hash, which on a replay differs from `presented_hash`. Rollback must
        // restore/remove exactly that entry and leave any pre-existing entry
        // for the presented predecessor untouched (TS delete(prior refresh)).
        let prior_rotated = old_refresh_hash.as_ref().and_then(|old_hash| {
            state
                .file
                .rotated_refresh_hashes
                .iter()
                .find(|entry| &entry.token_hash == old_hash)
                .cloned()
        });
        state.file.access_sessions[session_index] = rotated.clone();
        if let Some(old_hash) = old_refresh_hash.clone() {
            match state
                .file
                .rotated_refresh_hashes
                .iter_mut()
                .find(|entry| entry.token_hash == old_hash)
            {
                Some(entry) => {
                    entry.session_id = session.id.clone();
                    entry.expires_at_ms = refresh_expires_at_ms;
                }
                None => state.file.rotated_refresh_hashes.push(RotatedRefresh {
                    token_hash: old_hash.clone(),
                    session_id: session.id.clone(),
                    expires_at_ms: refresh_expires_at_ms,
                }),
            }
        }
        // A replay keeps its first rotation's clock, so repeated unused
        // replays never stretch the 24-hour window.
        Self::open_replay_grace(
            &mut state,
            &presented_hash,
            &rotated,
            prior_grace
                .as_ref()
                .map_or(now, |grace| grace.rotated_at_ms),
        );

        if !rotated.ephemeral
            && let Err(error) = Self::persist(&state, &self.path)
        {
            // The caller never receives the successor, so a rotation the file
            // does not hold must not stand: restore the presented pair and the
            // rotated entry this rotation added/updated, or the client's retry
            // would be misread as reuse.
            state.file.access_sessions[session_index] = session;
            if let Some(old_hash) = old_refresh_hash {
                if let Some(prior) = prior_rotated {
                    if let Some(entry) = state
                        .file
                        .rotated_refresh_hashes
                        .iter_mut()
                        .find(|entry| entry.token_hash == prior.token_hash)
                    {
                        *entry = prior;
                    } else {
                        state.file.rotated_refresh_hashes.push(prior);
                    }
                } else {
                    state
                        .file
                        .rotated_refresh_hashes
                        .retain(|entry| entry.token_hash != old_hash);
                }
            }
            Self::close_replay_grace(&mut state, &presented_hash);
            if let Some(grace) = prior_grace {
                state
                    .refresh_replay_grace
                    .insert(presented_hash.clone(), grace.clone());
                state
                    .replay_grace_by_successor_token
                    .insert(grace.successor_token_hash, presented_hash.clone());
            }
            return Err(error);
        }
        drop(state);
        self.audit.record(
            "token_exchange",
            Some(&rotated.id),
            json!({ "grant": "refresh_token", "scopes": rotated.scopes.join(" ") }),
        );
        Ok(token_result(
            &access_token,
            &refresh_token,
            expires_at_ms,
            refresh_expires_at_ms,
            &rotated.scopes,
            &rotated.id,
        ))
    }

    /// Verify a bearer access token and (optionally) required scopes.
    pub fn authenticate(
        &self,
        access_token: &str,
        required_scopes: &[&str],
    ) -> Result<AuthenticatedSession, AuthError> {
        let now = now_ms();
        let token_hash = sha256_hex(access_token);
        let mut state = self.lock();
        Self::prune(&mut state, now);
        if Self::is_revoked(&state, &token_hash, now) {
            return Err(AuthError::invalid_access());
        }
        let Some(index) = state
            .file
            .access_sessions
            .iter()
            .position(|s| s.token_hash == token_hash)
        else {
            return Err(AuthError::invalid_access());
        };
        if state.file.access_sessions[index].expires_at_ms <= now {
            return Err(AuthError::invalid_access());
        }
        if Self::is_managed_denied(&state, &state.file.access_sessions[index].id) {
            return Err(AuthError::invalid_access());
        }
        if !has_scopes(&state.file.access_sessions[index].scopes, required_scopes) {
            return Err(AuthError::new(
                403,
                "missing_scope",
                "Access token does not grant this operation.",
            ));
        }
        let result = AuthenticatedSession {
            session_id: state.file.access_sessions[index].id.clone(),
            scopes: state.file.access_sessions[index].scopes.clone(),
            ephemeral: state.file.access_sessions[index].ephemeral,
        };
        // Any authenticated API activity is a connection, so the session list
        // reports a live `lastConnectedAt`. The timestamp stays in memory for
        // this request and is written by the next store persist (a WS upgrade
        // persists it immediately via `mark_session_connected`).
        state.file.access_sessions[index].last_connected_at_ms = Some(now);
        // The successor's bearer is in use: the client has the new pair, so a
        // later replay of its predecessor is reuse again.
        let graced_predecessor = state
            .replay_grace_by_successor_token
            .get(&token_hash)
            .cloned();
        if let Some(presented_hash) = graced_predecessor {
            Self::close_replay_grace(&mut state, &presented_hash);
        }
        Ok(result)
    }

    /// Paired-session summaries, newest first, in the wire shape of the
    /// TypeScript `remoteAccessSessionSchema`. `is_connected` reports whether a
    /// session has a live upgraded WebSocket (the caller snapshots
    /// `WsRevocationRegistry`); an expired access token is never connected even
    /// while its row is retained for the refresh window. The list is otherwise
    /// read-only (pruning expired rows in memory only, like `authenticate`)
    /// and never exposes token hashes.
    pub fn list_sessions(&self, is_connected: impl Fn(&str) -> bool) -> Vec<SessionSummary> {
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let mut sessions: Vec<&AccessSession> = state.file.access_sessions.iter().collect();
        sessions.sort_by_key(|session| std::cmp::Reverse(session.issued_at_ms));
        sessions
            .into_iter()
            .map(|session| SessionSummary {
                id: session.id.clone(),
                scopes: session.scopes.clone(),
                client: session.client.clone(),
                issued_at: iso(session.issued_at_ms),
                expires_at: iso(session.expires_at_ms),
                connected: session.expires_at_ms > now && is_connected(&session.id),
                last_connected_at: session.last_connected_at_ms.map(iso),
            })
            .collect()
    }

    /// Native projection used by managed callers. It deliberately omits every
    /// refresh-token hash and includes volatile grant markers only in memory.
    pub fn projection(&self) -> Vec<Value> {
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let mut sessions: Vec<&AccessSession> = state.file.access_sessions.iter().collect();
        sessions.sort_by_key(|session| std::cmp::Reverse(session.issued_at_ms));
        sessions
            .into_iter()
            .filter(|session| !Self::is_revoked(&state, &session.token_hash, now))
            .map(|session| {
                let mut row = json!({
                    "id": session.id,
                    "tokenHash": session.token_hash,
                    "scopes": session.scopes,
                    "issuedAtMs": session.issued_at_ms,
                    "expiresAtMs": session.expires_at_ms,
                    "ephemeral": session.ephemeral,
                });
                if let Some(client) = &session.client {
                    row["client"] = client.clone();
                }
                if let Some(last_connected) = session.last_connected_at_ms {
                    row["lastConnectedAtMs"] = json!(last_connected);
                }
                if let Some(refresh_expires) = session.refresh_expires_at_ms {
                    row["refreshExpiresAtMs"] = json!(refresh_expires);
                }
                if Self::is_managed_denied(&state, &session.id) {
                    row["revocationPending"] = json!(true);
                    // Synchronous projection consumers cannot authenticate a
                    // deny-listed bearer even before they understand the flag.
                    row.as_object_mut().map(|object| object.remove("tokenHash"));
                }
                row
            })
            .collect()
    }

    pub(crate) fn register_media_lifetime(
        &self,
        session_id: &str,
        lifetime: &crate::forward_registry::ForwardLifetime,
        expires_ms: u64,
    ) -> bool {
        let now = now_ms();
        let mut state = self.lock();
        if Self::is_managed_denied(&state, session_id)
            || !state
                .file
                .access_sessions
                .iter()
                .any(|session| session.id == session_id && session.expires_at_ms > now)
        {
            return false;
        }
        state.media_lifetimes.retain(|_, entries| {
            entries.retain(|(expiry, life)| {
                if *expiry <= now {
                    life.revoke();
                }
                *expiry > now && !life.is_revoked()
            });
            !entries.is_empty()
        });
        let entries = state
            .media_lifetimes
            .entry(session_id.to_owned())
            .or_default();
        if let Some((expiry, _)) = entries
            .iter_mut()
            .find(|(_, life)| life.same_instance(lifetime))
        {
            *expiry = expires_ms;
        } else {
            entries.push((expires_ms, lifetime.clone()));
        }
        true
    }

    pub(crate) fn session_expiry_ms(&self, session_id: &str) -> Option<u64> {
        let now = now_ms();
        let state = self.lock();
        if Self::is_managed_denied(&state, session_id) {
            return None;
        }
        state
            .file
            .access_sessions
            .iter()
            .find(|session| session.id == session_id && session.expires_at_ms > now)
            .map(|session| session.expires_at_ms)
    }

    /// Authenticate a session id used by temporary playback grants.
    pub fn authenticate_session(
        &self,
        session_id: &str,
        required_scopes: &[&str],
    ) -> Result<AuthenticatedSession, AuthError> {
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let Some(session) = state
            .file
            .access_sessions
            .iter()
            .find(|session| session.id == session_id && session.expires_at_ms > now)
        else {
            return Err(AuthError::new(
                401,
                "invalid_access_token",
                "Invalid access session.",
            ));
        };
        if Self::is_managed_denied(&state, &session.id) {
            return Err(AuthError::new(
                401,
                "invalid_access_token",
                "Invalid access session.",
            ));
        }
        if !has_scopes(&session.scopes, required_scopes) {
            return Err(AuthError::new(
                403,
                "missing_scope",
                "Access session does not grant this operation.",
            ));
        }
        Ok(AuthenticatedSession {
            session_id: session.id.clone(),
            scopes: session.scopes.clone(),
            ephemeral: session.ephemeral,
        })
    }

    /// Record a successful client connection for `session_id` and persist it.
    /// WebSocket upgrades call this so `lastConnectedAt` survives a restart,
    /// mirroring the TS store's `markSessionConnected`; a failed write leaves
    /// the in-memory timestamp in place, like the TS caller's caught error.
    pub fn mark_session_connected(&self, session_id: &str) -> Result<(), AuthError> {
        let now = now_ms();
        let mut state = self.lock();
        let Some(session) = state
            .file
            .access_sessions
            .iter_mut()
            .find(|session| session.id == session_id)
        else {
            return Ok(());
        };
        let ephemeral = session.ephemeral;
        session.last_connected_at_ms = Some(now);
        if ephemeral {
            Ok(())
        } else {
            Self::persist(&state, &self.path)
        }
    }

    /// Revoke one paired session: drop its access-session row, mark its bearer
    /// and refresh hashes revoked until their deadlines, and remove its
    /// tickets, rotated entries, and replay graces. Returns `Ok(true)` only
    /// when the session existed and the revocation reached disk, `Ok(false)`
    /// when a session with this id was already absent, and an error when the
    /// write failed; a failed write keeps the session listed but denies it, so
    /// the device is cut off and a retry can still save the revocation.
    ///
    /// Open WebSockets of the session are closed as well.
    pub fn revoke_session(&self, session_id: &str) -> Result<bool, AuthError> {
        let revoked = self.revoke_stored_session(session_id).inspect_err(|_| {
            crate::ws::revoke_ws_session(&self.connections, session_id);
        })?;
        if revoked {
            self.audit.record(
                "revoke",
                Some(session_id),
                json!({ "sessionId": session_id }),
            );
            crate::ws::revoke_ws_session(&self.connections, session_id);
        }
        Ok(revoked)
    }

    pub(crate) fn connections(&self) -> &crate::ws::WsRevocationRegistry {
        &self.connections
    }

    fn revoke_stored_session(&self, session_id: &str) -> Result<bool, AuthError> {
        if session_id.trim().is_empty() {
            return Ok(false);
        }
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        if !state
            .file
            .access_sessions
            .iter()
            .any(|session| session.id == session_id)
        {
            return Ok(false);
        }
        let ephemeral = state
            .file
            .access_sessions
            .iter()
            .any(|session| session.id == session_id && session.ephemeral);
        let prior_file = state.file.clone();
        let prior_tickets = state.tickets.clone();
        let prior_grace = state.refresh_replay_grace.clone();
        let prior_successors = state.replay_grace_by_successor_token.clone();
        revoke_family(&mut state, session_id);
        if !ephemeral && let Err(error) = Self::persist(&state, &self.path) {
            eprintln!("poracode-hostd: failed to persist session revocation: {error}");
            state.file = prior_file;
            state.tickets = prior_tickets;
            state.refresh_replay_grace = prior_grace;
            state.replay_grace_by_successor_token = prior_successors;
            // The device loses access now; the kept row lets a retry save it.
            state.denied_sessions.insert(session_id.to_owned());
            return Err(error);
        }
        state.denied_sessions.remove(session_id);
        Ok(true)
    }

    pub(crate) fn on_pairing_consumed(&self, hook: impl Fn(&str) + Send + Sync + 'static) {
        let _ = self.pairing_consumed.set(Box::new(hook));
    }

    /// Revoke the unused pairing credential `credential`, if it is still held.
    pub(crate) fn revoke_pairing_credential(&self, credential: &str) -> Result<(), AuthError> {
        let hash = sha256_hex(credential);
        let id = self
            .lock()
            .file
            .pairing_credentials
            .iter()
            .find(|entry| entry.token_hash == hash)
            .map(|entry| entry.id.clone());
        if let Some(id) = id {
            self.revoke_pairing_by_id(&id)?;
        }
        Ok(())
    }

    /// Revoke a minted pairing credential by `pairing_id` in both memory and
    /// disk state, rolling back the in-memory removal if persistence fails.
    pub fn revoke_pairing_by_id(&self, pairing_id: &str) -> Result<bool, AuthError> {
        if pairing_id.trim().is_empty() {
            return Ok(false);
        }
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let Some(pos) = state
            .file
            .pairing_credentials
            .iter()
            .position(|entry| entry.id == pairing_id)
        else {
            return Ok(false);
        };
        let prior_file = state.file.clone();
        let removed = state.file.pairing_credentials.remove(pos);
        if !removed.ephemeral
            && !removed.transient
            && let Err(error) = Self::persist(&state, &self.path)
        {
            state.file = prior_file;
            return Err(error);
        }
        self.audit
            .record("revoke", None, json!({ "pairingId": pairing_id }));
        Ok(true)
    }

    /// Whether `session_id` is still a live paired session. Used by the WS
    /// upgrade path to close the window between ticket consumption and latch
    /// registration racing a session revocation.
    pub fn session_exists(&self, session_id: &str) -> bool {
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        state
            .file
            .access_sessions
            .iter()
            .any(|session| session.id == session_id && session.expires_at_ms > now)
            && !Self::is_managed_denied(&state, session_id)
    }

    /// Scopes held by an active session, or empty if absent/expired.
    pub fn session_scopes(&self, session_id: &str) -> Vec<String> {
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        state
            .file
            .access_sessions
            .iter()
            .find(|session| session.id == session_id && session.expires_at_ms > now)
            .map(|session| session.scopes.clone())
            .unwrap_or_default()
    }

    /// Issue a 30-second single-use WebSocket ticket (`lc_ws_<hex>`) for a
    /// bearer holding `session:read`. Returns `(ticket, expiresAt ISO)`.
    pub fn issue_ws_ticket(&self, access_token: &str) -> Result<(String, String), AuthError> {
        self.issue_ws_ticket_with_ttl(access_token, WS_TICKET_TTL_MS)
    }

    pub fn issue_ws_ticket_with_ttl(
        &self,
        access_token: &str,
        ttl_ms: u64,
    ) -> Result<(String, String), AuthError> {
        if ttl_ms == 0 {
            return Err(AuthError::new(
                400,
                "invalid_ticket_ttl",
                "Ticket lifetime must be positive.",
            ));
        }
        let session = self.authenticate(access_token, &["session:read"])?;
        let ticket = random_token("lc_ws")?;
        let expires_at_ms = now_ms().checked_add(ttl_ms).ok_or_else(|| {
            AuthError::new(
                400,
                "invalid_ticket_ttl",
                "Ticket lifetime is out of range.",
            )
        })?;
        {
            let mut state = self.lock();
            state.tickets.insert(
                sha256_hex(&ticket),
                WsTicket {
                    session_id: session.session_id,
                    expires_at_ms,
                },
            );
        }
        Ok((ticket, iso(expires_at_ms)))
    }

    /// Issue a one-shot environment upgrade ticket bound to the requested
    /// environment and the caller's required scope set.
    pub fn issue_environment_ws_ticket(
        &self,
        access_token: &str,
        environment_id: &str,
        scopes: &[String],
        ttl_ms: u64,
    ) -> Result<(String, String), AuthError> {
        if environment_id.trim().is_empty()
            || ttl_ms == 0
            || scopes
                .iter()
                .any(|scope| !ALL_SCOPES.contains(&scope.as_str()))
        {
            return Err(AuthError::new(
                400,
                "invalid_websocket_ticket",
                "Environment, scopes, or ticket lifetime is invalid.",
            ));
        }
        let required: Vec<&str> = scopes.iter().map(String::as_str).collect();
        let session = self.authenticate(access_token, &required)?;
        let ticket = random_token("lc_envws")?;
        let expires_at_ms = now_ms().checked_add(ttl_ms).ok_or_else(|| {
            AuthError::new(
                400,
                "invalid_ticket_ttl",
                "Ticket lifetime is out of range.",
            )
        })?;
        self.lock().environment_tickets.insert(
            sha256_hex(&ticket),
            EnvironmentWsTicket {
                session_id: session.session_id,
                environment_id: environment_id.to_owned(),
                expires_at_ms,
            },
        );
        Ok((ticket, iso(expires_at_ms)))
    }

    /// Consume even a misbound ticket, preserving single-use semantics.
    pub fn consume_environment_ws_ticket(
        &self,
        ticket: &str,
        environment_id: &str,
    ) -> Result<AuthenticatedSession, AuthError> {
        let now = now_ms();
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let Some(stored) = state.environment_tickets.remove(&sha256_hex(ticket)) else {
            return Err(AuthError::new(
                401,
                "invalid_websocket_ticket",
                "Invalid WebSocket ticket.",
            ));
        };
        if stored.environment_id != environment_id {
            return Err(AuthError::new(
                401,
                "invalid_websocket_ticket",
                "This WebSocket ticket is not valid for this environment.",
            ));
        }
        let Some(session) = state
            .file
            .access_sessions
            .iter()
            .find(|session| session.id == stored.session_id && session.expires_at_ms > now)
        else {
            return Err(AuthError::invalid_access());
        };
        if Self::is_managed_denied(&state, &session.id) {
            return Err(AuthError::invalid_access());
        }
        Ok(AuthenticatedSession {
            session_id: session.id.clone(),
            scopes: session.scopes.clone(),
            ephemeral: session.ephemeral,
        })
    }

    /// Consume a WebSocket ticket (single-use). Returns the session id.
    pub fn consume_ws_ticket(&self, ticket: &str) -> Result<String, AuthError> {
        let now = now_ms();
        let ticket_hash = sha256_hex(ticket);
        let mut state = self.lock();
        Self::prune(&mut state, now);
        let Some(stored) = state.tickets.remove(&ticket_hash) else {
            return Err(AuthError::new(
                401,
                "invalid_websocket_ticket",
                "Invalid WebSocket ticket.",
            ));
        };
        let valid = state
            .file
            .access_sessions
            .iter()
            .any(|s| s.id == stored.session_id && s.expires_at_ms > now);
        if !valid || Self::is_managed_denied(&state, &stored.session_id) {
            return Err(AuthError::invalid_access());
        }
        Ok(stored.session_id)
    }
}

fn revoke_family(state: &mut AuthState, session_id: &str) {
    if let Some(lifetimes) = state.media_lifetimes.remove(session_id) {
        for (_, lifetime) in lifetimes {
            lifetime.revoke();
        }
    }
    if let Some(index) = state
        .file
        .access_sessions
        .iter()
        .position(|s| s.id == session_id)
    {
        let session = state.file.access_sessions.remove(index);
        if !session.ephemeral {
            state.file.revoked_token_hashes.push(RevokedToken {
                token_hash: session.token_hash.clone(),
                expires_at_ms: session.expires_at_ms,
            });
        }
        if !session.ephemeral
            && let Some(refresh_hash) = &session.refresh_token_hash
        {
            state.file.revoked_token_hashes.push(RevokedToken {
                token_hash: refresh_hash.clone(),
                expires_at_ms: session
                    .refresh_expires_at_ms
                    .unwrap_or(session.expires_at_ms),
            });
        }
    }
    state.tickets.retain(|_, t| t.session_id != session_id);
    state
        .environment_tickets
        .retain(|_, t| t.session_id != session_id);
    state
        .file
        .rotated_refresh_hashes
        .retain(|rotated| rotated.session_id != session_id);
    AuthStore::close_replay_graces_for_session(state, session_id);
}

fn token_result(
    access_token: &str,
    refresh_token: &str,
    expires_at_ms: u64,
    refresh_expires_at_ms: u64,
    scopes: &[String],
    session_id: &str,
) -> Value {
    json!({
        "accessToken": access_token,
        "tokenType": "Bearer",
        "expiresAt": iso(expires_at_ms),
        "scopes": scopes,
        "refreshToken": refresh_token,
        "refreshTokenExpiresAt": iso(refresh_expires_at_ms),
        "sessionId": session_id,
    })
}

/// Parse a bearer token out of an `Authorization` header value.
pub fn parse_bearer(header: Option<&str>) -> Option<String> {
    let value = header?.trim();
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))
        .or_else(|| value.strip_prefix("BEARER "))?;
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_owned())
    }
}

fn read_file(path: &Path) -> PersistedFile {
    let Ok(text) = std::fs::read_to_string(path) else {
        return PersistedFile::default();
    };
    match serde_json::from_str::<PersistedFile>(&text) {
        Ok(parsed) => parsed,
        Err(error) => {
            let corrupt_backup = path.with_extension(format!("json.corrupt.{}", now_ms()));
            if let Err(backup_err) = std::fs::copy(path, &corrupt_backup) {
                eprintln!(
                    "poracode-hostd: malformed remote auth file at {} ({error}); failed to write backup: {backup_err}",
                    path.display()
                );
            } else {
                eprintln!(
                    "poracode-hostd: malformed remote auth file at {} ({error}); backed up to {}",
                    path.display(),
                    corrupt_backup.display()
                );
            }
            PersistedFile::default()
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests;
