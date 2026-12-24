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
fn failed_persist_denies_the_session_and_keeps_it_for_a_retry() {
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
    // The device is cut off; its row stays so the revocation can be retried.
    assert_eq!(
        auth.authenticate(&access, &["session:read"])
            .expect_err("denied bearer")
            .status,
        401
    );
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
