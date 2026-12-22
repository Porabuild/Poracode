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
    managed: bool,
    /// Failed durable revocations remain in the persisted-shaped state for
    /// management retries, but their credentials are denied in this owner.
    managed_denied_sessions: HashSet<String>,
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
}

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
        Self::from_file(path, read_file(path), false)
    }

    pub(crate) fn open_managed(path: &Path) -> Result<Self, String> {
        let file = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                "Invalid stored remote sessions; refusing to overwrite them.".to_owned()
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => PersistedFile::default(),
            Err(error) => return Err(format!("Cannot read stored remote sessions: {error}")),
        };
        Ok(Self::from_file(path, file, true))
    }

    fn from_file(path: &Path, file: PersistedFile, managed: bool) -> Self {
        AuthStore {
            path: path.to_path_buf(),
            state: std::sync::Mutex::new(AuthState {
                file,
                managed,
                managed_denied_sessions: HashSet::new(),
                tickets: HashMap::new(),
                environment_tickets: HashMap::new(),
                refresh_replay_grace: HashMap::new(),
                replay_grace_by_successor_token: HashMap::new(),
                media_lifetimes: HashMap::new(),
            }),
            connections: Default::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, AuthState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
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
        state.managed && state.managed_denied_sessions.contains(session_id)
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
    /// write failed; a failed write restores the prior in-memory state so a
    /// retry can still revoke.
    ///
    /// Open WebSockets of the session are closed as well.
    pub fn revoke_session(&self, session_id: &str) -> Result<bool, AuthError> {
        let revoked = self.revoke_stored_session(session_id)?;
        if revoked {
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
            if state.managed {
                state.managed_denied_sessions.insert(session_id.to_owned());
            }
            return Err(error);
        }
        state.managed_denied_sessions.remove(session_id);
        Ok(true)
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
mod tests {
    use super::*;

    fn store(dir: &Path) -> AuthStore {
        AuthStore::open(&dir.join("remote-access-auth.json"))
    }

    fn grant(auth: &AuthStore) -> Value {
        let (pairing, _, _) = auth.mint_pairing().expect("mint");
        auth.exchange_pairing(&pairing, None, None)
            .expect("exchange")
    }

    fn token(value: &Value, key: &str) -> String {
        value[key].as_str().expect("token").to_owned()
    }

    fn age_grace(auth: &AuthStore, presented: &str, age_ms: u64) {
        let mut state = auth.lock();
        let grace = state
            .refresh_replay_grace
            .get_mut(&sha256_hex(presented))
            .expect("open grace");
        grace.rotated_at_ms = now_ms().saturating_sub(age_ms);
    }

    #[test]
    fn pairing_exchange_rotation_replay_grace_and_reuse_revocation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let (pairing, _, _) = auth.mint_pairing().expect("mint");
        assert!(pairing.starts_with("lc_pair_"), "{pairing}");
        let grant = auth
            .exchange_pairing(&pairing, None, None)
            .expect("pairing exchange");
        assert!(
            grant["accessToken"]
                .as_str()
                .expect("access")
                .starts_with("lc_access_")
        );
        // Single-use: the same pairing credential is refused now.
        let err = auth
            .exchange_pairing(&pairing, None, None)
            .expect_err("reuse pairing");
        assert_eq!(err.status, 401);
        let access = token(&grant, "accessToken");
        let refresh = token(&grant, "refreshToken");
        let session = auth
            .authenticate(&access, &["session:read"])
            .expect("bearer");
        assert_eq!(session.session_id, grant["sessionId"]);
        // Rotation issues a fresh pair on the same session...
        let rotated = auth.refresh(&refresh).expect("refresh rotation");
        assert_ne!(rotated["accessToken"], grant["accessToken"]);
        assert_ne!(rotated["refreshToken"], grant["refreshToken"]);
        assert_eq!(rotated["sessionId"], grant["sessionId"]);
        // ...and an untouched successor lets the same token re-rotate inside
        // the replay grace instead of revoking the family.
        let replayed = auth.refresh(&refresh).expect("replay re-rotates");
        assert_eq!(replayed["sessionId"], grant["sessionId"]);
        assert_ne!(replayed["refreshToken"], rotated["refreshToken"]);
        // The replayed successor bearer is in use, so the grace closes...
        auth.authenticate(&token(&replayed, "accessToken"), &["session:read"])
            .expect("successor bearer");
        // ...and replaying the predecessor is now reuse: the family is revoked.
        let err = auth.refresh(&refresh).expect_err("refresh reuse");
        assert_eq!(err.status, 401);
        assert_eq!(err.code, "refresh_token_reused");
        let err = auth
            .authenticate(&token(&replayed, "accessToken"), &["session:read"])
            .expect_err("family revoked");
        assert_eq!(err.status, 401);
    }

    #[test]
    fn pairing_label_limit_counts_javascript_utf16_code_units() {
        let options = |label: String| PairingOptions {
            scopes: vec!["session:read".to_owned()],
            label: Some(label),
            ttl_ms: PAIRING_TTL_MS,
            ephemeral: false,
            session_ttl_ms: None,
        };
        assert!(validate_pairing_options(&options("🔒".repeat(128))).is_ok());
        assert_eq!(
            validate_pairing_options(&options("🔒".repeat(129)))
                .expect_err("label exceeds UTF-16 limit")
                .code,
            "invalid_pairing_options"
        );
    }

    #[test]
    fn successor_refresh_closes_replay_grace() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let grant = grant(&auth);
        let refresh = token(&grant, "refreshToken");
        let rotated = auth.refresh(&refresh).expect("rotation");
        // Using the successor refresh token closes its predecessor's window.
        let second = auth
            .refresh(&token(&rotated, "refreshToken"))
            .expect("successor rotation");
        assert_eq!(second["sessionId"], grant["sessionId"]);
        let err = auth.refresh(&refresh).expect_err("predecessor reuse");
        assert_eq!(err.code, "refresh_token_reused");
        let err = auth
            .authenticate(&token(&second, "accessToken"), &["session:read"])
            .expect_err("family revoked");
        assert_eq!(err.status, 401);
    }

    #[test]
    fn expired_replay_grace_is_reuse() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let grant = grant(&auth);
        let refresh = token(&grant, "refreshToken");
        let rotated = auth.refresh(&refresh).expect("rotation");
        age_grace(&auth, &refresh, REFRESH_REPLAY_GRACE_MS + 1);
        let err = auth.refresh(&refresh).expect_err("expired grace");
        assert_eq!(err.code, "refresh_token_reused");
        let err = auth
            .authenticate(&token(&rotated, "accessToken"), &["session:read"])
            .expect_err("family revoked");
        assert_eq!(err.status, 401);
    }

    #[test]
    fn unused_replays_keep_the_first_rotation_clock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let grant = grant(&auth);
        let refresh = token(&grant, "refreshToken");
        auth.refresh(&refresh).expect("rotation");
        age_grace(&auth, &refresh, 1_000);
        let first_clock = {
            let state = auth.lock();
            state
                .refresh_replay_grace
                .get(&sha256_hex(&refresh))
                .expect("grace")
                .rotated_at_ms
        };
        auth.refresh(&refresh).expect("replay one");
        auth.refresh(&refresh).expect("replay two");
        let after = {
            let state = auth.lock();
            state
                .refresh_replay_grace
                .get(&sha256_hex(&refresh))
                .expect("grace")
                .rotated_at_ms
        };
        assert_eq!(after, first_clock, "replays must not re-arm the window");
    }

    #[test]
    fn failed_persist_rolls_back_rotation_for_retry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let auth = AuthStore::open(&path);
        let grant = grant(&auth);
        let rotated = auth
            .refresh(&token(&grant, "refreshToken"))
            .expect("rotation");
        let refresh = token(&rotated, "refreshToken");
        // Replace the auth file with a directory so the atomic rename fails
        // after the in-memory rotation has been applied.
        std::fs::remove_file(&path).expect("remove auth file");
        std::fs::create_dir(&path).expect("block auth path");
        let err = auth.refresh(&refresh).expect_err("persist failure");
        assert_eq!(err.status, 500);
        // The presented pair still works: the retry is a rotation, not reuse.
        auth.authenticate(&token(&rotated, "accessToken"), &["session:read"])
            .expect("rolled-back bearer");
        std::fs::remove_dir(&path).expect("unblock auth path");
        let retried = auth.refresh(&refresh).expect("retry after rollback");
        assert_eq!(retried["sessionId"], grant["sessionId"]);
        assert_ne!(retried["refreshToken"], refresh);
    }

    #[test]
    fn failed_persist_during_replay_restores_grace_for_replay_and_reuse() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let auth = AuthStore::open(&path);
        let grant = grant(&auth);
        let predecessor = token(&grant, "refreshToken");
        let rotated = auth.refresh(&predecessor).expect("first rotation");
        let successor_access = token(&rotated, "accessToken");
        let successor_refresh = token(&rotated, "refreshToken");
        // Fail the REPLAY rotation's persist. `presented_hash` (the
        // predecessor) already has a rotated entry, while the hash newly marked
        // rotated is the successor's refresh hash.
        std::fs::remove_file(&path).expect("remove auth file");
        std::fs::create_dir(&path).expect("block auth path");
        let err = auth
            .refresh(&predecessor)
            .expect_err("replay persist failure");
        assert_eq!(err.status, 500);
        // Rollback restores the untouched successor pair AND the grace the
        // failed replay replaced, indexed by the successor bearer.
        {
            let state = auth.lock();
            let grace = state
                .refresh_replay_grace
                .get(&sha256_hex(&predecessor))
                .expect("restored grace");
            assert_eq!(
                grace.session_id,
                grant["sessionId"].as_str().expect("session id")
            );
            assert_eq!(grace.successor_token_hash, sha256_hex(&successor_access));
            assert_eq!(grace.successor_refresh_hash, sha256_hex(&successor_refresh));
            assert_eq!(
                state
                    .replay_grace_by_successor_token
                    .get(&sha256_hex(&successor_access)),
                Some(&sha256_hex(&predecessor))
            );
            // The successor refresh was never rotated out on disk; leaving it
            // marked rotated would misread its legitimate use as reuse.
            assert!(
                !state
                    .file
                    .rotated_refresh_hashes
                    .iter()
                    .any(|entry| entry.token_hash == sha256_hex(&successor_refresh)),
                "successor refresh must not stay rotated"
            );
        }
        std::fs::remove_dir(&path).expect("unblock auth path");
        // The restored grace is live: the predecessor re-rotates instead of
        // revoking the family.
        let replayed = auth
            .refresh(&predecessor)
            .expect("predecessor replay after rollback");
        assert_eq!(replayed["sessionId"], grant["sessionId"]);
        let replay_access = token(&replayed, "accessToken");
        // Using the new successor bearer closes the restored grace entry.
        auth.authenticate(&replay_access, &["session:read"])
            .expect("successor bearer");
        let predecessor_hash = sha256_hex(&predecessor);
        {
            let state = auth.lock();
            assert!(
                !state.refresh_replay_grace.contains_key(&predecessor_hash),
                "successor bearer must close the replay grace"
            );
            assert!(
                !state
                    .replay_grace_by_successor_token
                    .contains_key(&sha256_hex(&replay_access)),
                "successor bearer must close its index entry"
            );
        }
        // ...so a later predecessor replay is reuse and revokes the family.
        let err = auth
            .refresh(&predecessor)
            .expect_err("reuse after grace closure");
        assert_eq!(err.status, 401);
        assert_eq!(err.code, "refresh_token_reused");
        let err = auth
            .authenticate(&replay_access, &["session:read"])
            .expect_err("family revoked");
        assert_eq!(err.status, 401);
    }

    #[test]
    fn failed_persist_restores_pairing_credential_for_retry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let auth = AuthStore::open(&path);
        let (pairing, _, pairing_id) = auth.mint_pairing().expect("mint");
        // Replace the auth file with a directory so the atomic rename fails
        // after the in-memory exchange removed the credential and pushed a
        // session.
        std::fs::remove_file(&path).expect("remove auth file");
        std::fs::create_dir(&path).expect("block auth path");
        let err = auth
            .exchange_pairing(&pairing, None, None)
            .expect_err("persist failure");
        assert_eq!(err.status, 500);
        // No orphan session and the single-use credential is back in place.
        {
            let state = auth.lock();
            assert!(state.file.access_sessions.is_empty());
            assert_eq!(state.file.pairing_credentials.len(), 1);
            assert_eq!(state.file.pairing_credentials[0].id, pairing_id);
        }
        std::fs::remove_dir(&path).expect("unblock auth path");
        // The retry with the same credential succeeds after rollback.
        let retried = auth
            .exchange_pairing(&pairing, None, None)
            .expect("retry after rollback");
        auth.authenticate(
            retried["accessToken"].as_str().expect("access"),
            &["session:read"],
        )
        .expect("retried bearer");
    }

    #[test]
    fn ts_seeded_client_metadata_and_last_connected_survive_refresh() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let refresh = "lc_refresh_seeded_client_metadata";
        let last_connected_at_ms = now_ms().saturating_sub(1_000);
        let seeded = json!({
            "accessSessions": [{
                "id": "session-seeded",
                "tokenHash": sha256_hex("lc_access_seeded_client_metadata"),
                "scopes": OPERATOR_SCOPES,
                "client": {
                    "label": "Seeded iPhone",
                    "deviceType": "mobile",
                    "os": "iOS",
                    "extraTag": "preserve-me",
                },
                "issuedAtMs": now_ms().saturating_sub(60_000),
                "expiresAtMs": now_ms() + ACCESS_TTL_MS,
                "lastConnectedAtMs": last_connected_at_ms,
                "refreshTokenHash": sha256_hex(refresh),
                "refreshExpiresAtMs": now_ms() + REFRESH_TTL_MS,
            }],
            "revokedTokenHashes": [],
            "rotatedRefreshHashes": [],
        });
        std::fs::write(&path, serde_json::to_string(&seeded).expect("seed JSON"))
            .expect("seed auth file");
        let auth = AuthStore::open(&path);
        let rotated = auth.refresh(refresh).expect("refresh seeded session");
        assert_eq!(rotated["sessionId"], "session-seeded");
        let persisted: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("read auth file"))
                .expect("auth JSON");
        let session = &persisted["accessSessions"][0];
        assert_eq!(session["client"]["label"], "Seeded iPhone");
        assert_eq!(session["client"]["extraTag"], "preserve-me");
        assert_eq!(session["lastConnectedAtMs"], last_connected_at_ms);
        assert_eq!(
            session["refreshTokenHash"],
            sha256_hex(rotated["refreshToken"].as_str().expect("refresh"))
        );
    }

    #[test]
    fn ws_ticket_is_single_use() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let (pairing, _, _) = auth.mint_pairing().expect("mint");
        let grant = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        assert!(ticket.starts_with("lc_ws_"));
        let session_id = auth.consume_ws_ticket(&ticket).expect("consume");
        assert_eq!(session_id, grant["sessionId"]);
        let err = auth.consume_ws_ticket(&ticket).expect_err("second consume");
        assert_eq!(err.status, 401);
    }

    #[test]
    fn session_list_matches_the_remote_access_session_schema_and_tracks_connections() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let (first_pairing, _, _) = auth.mint_pairing().expect("mint");
        let first = auth
            .exchange_pairing(
                &first_pairing,
                Some(&["session:read".to_owned()]),
                Some(json!({"label": "Studio Mac", "os": "macOS", "deviceType": "desktop"})),
            )
            .expect("first session");
        let first_id = first["sessionId"].as_str().expect("first id").to_owned();
        {
            let mut state = auth.lock();
            let session = state
                .file
                .access_sessions
                .iter_mut()
                .find(|session| session.id == first_id)
                .expect("first session row");
            session.issued_at_ms = now_ms().saturating_sub(5_000);
            assert!(session.last_connected_at_ms.is_none());
        }
        let (second_pairing, _, _) = auth.mint_pairing().expect("mint");
        let second = auth
            .exchange_pairing(&second_pairing, None, None)
            .expect("second session");
        // API activity records a connection timestamp for that session.
        auth.authenticate(
            first["accessToken"].as_str().expect("first access"),
            &["session:read"],
        )
        .expect("first bearer");

        let summaries = auth.list_sessions(|id| id == first_id);
        assert_eq!(summaries.len(), 2);
        assert_eq!(
            summaries[0].id,
            second["sessionId"].as_str().expect("second id")
        );
        assert_eq!(summaries[1].id, first_id);
        assert_eq!(
            summaries[1].client,
            Some(json!({"label": "Studio Mac", "os": "macOS", "deviceType": "desktop"}))
        );
        assert_eq!(summaries[0].client, None);
        assert_eq!(summaries[1].scopes, vec!["session:read".to_owned()]);
        assert!(summaries[1].connected);
        assert!(!summaries[0].connected);
        let last_connected_at = summaries[1]
            .last_connected_at
            .as_deref()
            .expect("API activity timestamp");
        assert!(last_connected_at.ends_with('Z'), "{last_connected_at}");
        assert!(summaries[0].last_connected_at.is_none());
        assert!(summaries[1].issued_at.ends_with('Z'));
        assert!(summaries[1].expires_at.ends_with('Z'));

        // The wire row carries exactly the schema's fields. `client` and
        // `lastConnectedAt` are optional; `connected` is always present.
        let row = serde_json::to_value(&summaries[1]).expect("summary JSON");
        let mut keys: Vec<&str> = row
            .as_object()
            .expect("summary object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "client",
                "connected",
                "expiresAt",
                "id",
                "issuedAt",
                "lastConnectedAt",
                "scopes",
            ]
        );
        let row = serde_json::to_value(&summaries[0]).expect("summary JSON");
        let mut keys: Vec<&str> = row
            .as_object()
            .expect("summary object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["connected", "expiresAt", "id", "issuedAt", "scopes"]
        );
        // No token hash (nor any hash-shaped field name) is exposed.
        let text = serde_json::to_string(&summaries).expect("list JSON");
        assert!(!text.contains("tokenHash"), "{text}");
        assert!(!text.contains(&sha256_hex(first["accessToken"].as_str().expect("access"))));
        assert!(!text.contains(&sha256_hex(
            first["refreshToken"].as_str().expect("refresh")
        )));
    }

    #[test]
    fn expired_access_sessions_are_never_reported_connected() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = store(dir.path());
        let grant = grant(&auth);
        let session_id = token(&grant, "sessionId");
        // Expire the access token but keep the row inside its refresh window,
        // with a live WebSocket latch still reporting the session as open.
        {
            let mut state = auth.lock();
            let session = state
                .file
                .access_sessions
                .iter_mut()
                .find(|session| session.id == session_id)
                .expect("session row");
            session.expires_at_ms = now_ms().saturating_sub(1_000);
            assert!(
                session
                    .refresh_expires_at_ms
                    .is_some_and(|deadline| deadline > now_ms()),
                "the row must stay retained for its refresh token"
            );
        }
        let summaries = auth.list_sessions(|id| id == session_id);
        assert_eq!(summaries.len(), 1, "expired session is retained");
        assert!(
            !summaries[0].connected,
            "an expired access token is never connected: {summaries:?}"
        );
    }

    #[test]
    fn mark_session_connected_persists_last_connected_at() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let auth = AuthStore::open(&path);
        let grant = grant(&auth);
        let session_id = token(&grant, "sessionId");
        auth.mark_session_connected(&session_id)
            .expect("mark connected");
        let summaries = auth.list_sessions(|_| false);
        let last_connected_at = summaries[0]
            .last_connected_at
            .clone()
            .expect("lastConnectedAt after WS connect");
        assert!(last_connected_at.ends_with('Z'), "{last_connected_at}");

        // The timestamp survives a reopen (the TS store's behavior).
        let reopened = AuthStore::open(&path);
        assert_eq!(
            reopened.list_sessions(|_| false)[0].last_connected_at,
            Some(last_connected_at)
        );
        // An unknown session id is a no-op.
        auth.mark_session_connected("missing-session")
            .expect("unknown session mark");
    }

    #[test]
    fn revoke_session_persists_and_rejects_bearer_refresh_and_ws_ticket() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let auth = AuthStore::open(&path);
        let grant = grant(&auth);
        let session_id = token(&grant, "sessionId");
        let access = token(&grant, "accessToken");
        let refresh = token(&grant, "refreshToken");
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ws ticket");

        assert!(
            auth.revoke_session(&session_id).expect("revoke"),
            "first revoke"
        );
        assert!(
            !auth.revoke_session(&session_id).expect("second revoke"),
            "revoke is one-shot"
        );
        assert!(
            !auth
                .revoke_session("missing-session")
                .expect("missing session revoke")
        );
        assert!(!auth.revoke_session("   ").expect("blank session revoke"));
        assert_eq!(
            auth.authenticate(&access, &["session:read"])
                .expect_err("revoked bearer")
                .status,
            401
        );
        assert_eq!(
            auth.refresh(&refresh).expect_err("revoked refresh").status,
            401
        );
        assert!(auth.consume_ws_ticket(&ticket).is_err());
        assert!(auth.list_sessions(|_| false).is_empty());

        // The revocation is on disk: a reopened store rejects the old tokens.
        let reopened = AuthStore::open(&path);
        assert_eq!(
            reopened
                .authenticate(&access, &["session:read"])
                .expect_err("reopened revoked bearer")
                .status,
            401
        );
        let persisted: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("read auth file"))
                .expect("auth JSON");
        assert_eq!(
            persisted["accessSessions"]
                .as_array()
                .map(std::vec::Vec::len),
            Some(0)
        );
        let revoked: Vec<&str> = persisted["revokedTokenHashes"]
            .as_array()
            .expect("revoked hashes")
            .iter()
            .filter_map(|entry| entry["tokenHash"].as_str())
            .collect();
        assert!(
            revoked.contains(&sha256_hex(&access).as_str()),
            "{revoked:?}"
        );
        assert!(
            revoked.contains(&sha256_hex(&refresh).as_str()),
            "{revoked:?}"
        );
    }

    #[test]
    fn failed_persist_rolls_back_session_revocation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let auth = AuthStore::open(&path);
        let grant = grant(&auth);
        let session_id = token(&grant, "sessionId");
        let access = token(&grant, "accessToken");
        std::fs::remove_file(&path).expect("remove auth file");
        std::fs::create_dir(&path).expect("block auth path");
        let error = auth
            .revoke_session(&session_id)
            .expect_err("persistence failure surfaces as an error");
        assert_eq!(error.status, 500);
        assert_eq!(error.code, "internal_error");
        // The live session (and its persisted row) must still stand.
        auth.authenticate(&access, &["session:read"])
            .expect("rolled-back bearer");
        assert!(
            auth.list_sessions(|_| false)
                .iter()
                .any(|session| session.id == session_id)
        );
        std::fs::remove_dir(&path).expect("unblock auth path");
        assert!(
            auth.revoke_session(&session_id)
                .expect("retry after rollback"),
            "retry after rollback"
        );
        assert!(auth.authenticate(&access, &["session:read"]).is_err());
    }

    #[test]
    fn managed_failed_revoke_denies_all_auth_paths_and_can_retry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let standalone = AuthStore::open(&path);
        let grant = grant(&standalone);
        let session_id = token(&grant, "sessionId");
        let access = token(&grant, "accessToken");
        let refresh = token(&grant, "refreshToken");
        drop(standalone);

        let managed = AuthStore::open_managed(&path).expect("managed store");
        let (ticket, _) = managed.issue_ws_ticket(&access).expect("ticket");
        std::fs::remove_file(&path).expect("remove auth file");
        std::fs::create_dir(&path).expect("block auth path");

        assert!(managed.revoke_session(&session_id).is_err());
        assert_eq!(
            managed
                .authenticate(&access, &[])
                .expect_err("pending revocation must block access")
                .status,
            401
        );
        assert_eq!(
            managed
                .refresh(&refresh)
                .expect_err("pending revocation must block access")
                .status,
            401
        );
        assert_eq!(
            managed
                .authenticate_session(&session_id, &[])
                .expect_err("pending revocation must block access")
                .status,
            401
        );
        assert!(managed.consume_ws_ticket(&ticket).is_err());
        assert!(!managed.session_exists(&session_id));

        let projected = managed.projection();
        let row = projected
            .iter()
            .find(|row| row["id"] == session_id)
            .expect("pending row remains visible");
        assert_eq!(row["revocationPending"], true);
        assert!(
            row.get("tokenHash").is_none(),
            "denied bearer is omitted from projection"
        );
        assert!(
            managed
                .list_sessions(|_| false)
                .iter()
                .any(|row| row.id == session_id)
        );

        // A listener replacement keeps using this owner and its deny overlay.
        // Management can retry after the durable auth file becomes writable.
        std::fs::remove_dir(&path).expect("unblock auth path");
        assert!(managed.revoke_session(&session_id).expect("retry revoke"));
        assert!(managed.authenticate(&access, &[]).is_err());
        assert!(
            managed
                .projection()
                .iter()
                .all(|row| row["id"] != session_id)
        );
    }

    #[test]
    fn persisted_sessions_survive_reopen() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("remote-access-auth.json");
        let (pairing, _, _) = AuthStore::open(&path).mint_pairing().expect("mint");
        let grant = AuthStore::open(&path)
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let reopened = AuthStore::open(&path);
        reopened
            .authenticate(&access, &["session:read"])
            .expect("reopened bearer");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
