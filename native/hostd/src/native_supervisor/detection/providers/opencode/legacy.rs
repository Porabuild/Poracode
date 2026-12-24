//! Data from releases that kept OpenCode in its own database. A thread saved
//! there resumes there, and its keys are copied once to the database in use
//! now. The one thing removed from it is a sign-in the user signs out of.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime};

use poracode_supervisor::opencode_client::OpenCodeClientError;
use serde_json::{Value, json};

use super::{OpenCodeApi, OpenCodeServer, start_opencode_server};
use crate::native_supervisor::detection::binary::run_command_with_timeout;

const DATABASE_KEY: &str = "OPENCODE_DB";
const DATABASE: &str = "opencode-v2.db";
/// A local profile's database is its own: nothing of the account is read into it.
const PROFILE_DATABASE_PREFIX: &str = "opencode-profile-";
/// Which keys were copied or signed out. It never holds a key.
const JOURNAL: &str = "poracode-credential-compatibility-v1.json";
/// Another host that left its lock behind this long ago is gone.
const STALE_LOCK: Duration = Duration::from_secs(120);

type Env = BTreeMap<String, String>;
/// Credential id to `pending-import`, `imported`, `pending-revoke` or `revoked`.
type Journal = BTreeMap<String, String>;

/// `env` changed to open the earlier database, when this launch may read it.
fn earlier_database(env: &Env) -> Option<Env> {
    if env
        .get(DATABASE_KEY)
        .is_some_and(|db| db == DATABASE || db.starts_with(PROFILE_DATABASE_PREFIX))
    {
        return None;
    }
    let mut env = env.clone();
    env.insert(DATABASE_KEY.to_owned(), DATABASE.to_owned());
    Some(env)
}

/// Why a server could not be attached to a session.
pub(crate) struct AttachError {
    pub(crate) message: String,
    /// The server answered that it does not hold the saved session.
    pub(crate) missing_session: bool,
}

impl From<String> for AttachError {
    fn from(message: String) -> Self {
        Self {
            message,
            missing_session: false,
        }
    }
}

/// Whether the server itself said that it has no session `session_id`. A
/// failure to reach it says nothing about where the session is.
pub(crate) fn is_missing_session(error: &OpenCodeClientError, session_id: &str) -> bool {
    let OpenCodeClientError::HttpStatus { body, .. } = error else {
        return false;
    };
    serde_json::from_str::<Value>(body)
        .is_ok_and(|body| body["_tag"] == "SessionNotFoundError" && body["sessionID"] == session_id)
}

/// Run `attach` on the database in use, and once more on the earlier one when
/// the saved session is not in it.
pub(crate) fn attach_where_saved<T>(
    env: &Env,
    attach: impl Fn(&Env) -> Result<T, AttachError>,
) -> Result<T, String> {
    let first = match attach(env) {
        Ok(attached) => return Ok(attached),
        Err(error) => error,
    };
    if !first.missing_session {
        return Err(first.message);
    }
    let Some(earlier) = earlier_database(env) else {
        return Err(first.message);
    };
    attach(&earlier).map_err(|second| {
        if second.missing_session {
            first.message
        } else {
            second.message
        }
    })
}

/// Where the CLI keeps its data. `None` when it does not say.
fn data_directory(bin: &Path, env: &Env) -> Option<PathBuf> {
    let out = run_command_with_timeout(
        bin,
        &["debug", "paths", "data"],
        env,
        None,
        Duration::from_secs(10),
    );
    let directory = PathBuf::from(out.stdout.trim());
    (out.ok && directory.is_absolute()).then_some(directory)
}

/// The journal beside the earlier database, and the environment that opens it.
/// `None` when this launch has no earlier database; an error when the CLI does
/// not say where its data is. A distribution's files are not read from the host.
fn earlier_store(bin: &Path, env: &Env) -> Result<Option<(PathBuf, Env)>, String> {
    if crate::native_supervisor::detection::probe_scope::current().is_some() {
        return Ok(None);
    }
    let Some(earlier) = earlier_database(env) else {
        return Ok(None);
    };
    let directory = data_directory(bin, env).ok_or(UNREADABLE)?;
    Ok(directory
        .join(DATABASE)
        .is_file()
        .then(|| (directory.join(JOURNAL), earlier)))
}

fn start(bin: &Path, env: &Env) -> Option<OpenCodeServer> {
    let server = start_opencode_server(bin, env)?;
    server.api.await_activation();
    Some(server)
}

/// A sign-in grant of the earlier database. It is not copied, so Settings lists
/// it only to sign it out.
pub(crate) struct EarlierAccount {
    pub(super) id: String,
    pub(super) integration: String,
    pub(super) label: String,
}

/// One change to the sign-ins at a time in this process. The journal's lock
/// keeps other hosts out.
static ACCOUNTS: Mutex<()> = Mutex::new(());

const NOT_STARTED: &str = "OpenCode did not start.";

/// Bring the sign-ins of both databases up to date through `current`, the
/// server of the database in use: finish interrupted sign-outs, copy the keys
/// not yet copied, and return the grants the earlier database holds. A failure
/// is logged and retried by the next caller.
pub(crate) fn sync(bin: &Path, env: &Env, current: &OpenCodeApi) -> Vec<EarlierAccount> {
    let _one = ACCOUNTS.lock().unwrap_or_else(PoisonError::into_inner);
    let result = earlier_store(bin, env).and_then(|store| {
        let Some((journal, earlier_env)) = store else {
            return Ok(Vec::new());
        };
        let earlier = start(bin, &earlier_env).ok_or(NOT_STARTED)?;
        reconcile(&journal, current, &earlier.api)
    });
    // The messages carry statuses and file errors, never a key.
    result.unwrap_or_else(|error| {
        eprintln!("[opencode] earlier sign-ins were not updated: {error}");
        Vec::new()
    })
}

/// Remove the sign-in `id` from the database in use and from the earlier one.
/// Success means that neither lists it. A removal that failed stays recorded
/// and is finished by a later [`sync`].
pub(crate) fn sign_out(
    bin: &Path,
    env: &Env,
    id: &str,
    current: &OpenCodeApi,
) -> Result<(), String> {
    if !is_path_segment(id) {
        return Err("Unknown OpenCode credential.".to_owned());
    }
    let _one = ACCOUNTS.lock().unwrap_or_else(PoisonError::into_inner);
    let Some((journal, earlier_env)) = earlier_store(bin, env)? else {
        if credentials(current).is_ok_and(|held| !holds(&held, id)) {
            return Err(NOT_HELD.to_owned());
        }
        return remove(current, id)
            .map_err(|error| format!("OpenCode could not remove the sign-in: {error}"));
    };
    let earlier = start(bin, &earlier_env);
    revoke(
        &journal,
        id,
        current,
        earlier.as_ref().map(|server| &server.api),
    )
}

const NOT_HELD: &str = "OpenCode does not hold that sign-in.";

fn revoke(
    journal: &Path,
    id: &str,
    current: &OpenCodeApi,
    earlier: Option<&OpenCodeApi>,
) -> Result<(), String> {
    let _lock = JournalLock::take(journal)?;
    let mut states = read_journal(journal)?;
    // Nothing is reported as signed out that neither database is known to hold.
    let absent = |api| credentials(api).is_ok_and(|held| !holds(&held, id));
    if !states.contains_key(id) && absent(current) && earlier.is_some_and(absent) {
        return Err(NOT_HELD.to_owned());
    }
    // Recorded first: an interrupted removal is finished, never undone.
    states.insert(id.to_owned(), "pending-revoke".to_owned());
    write_journal(journal, &states)?;
    let from_current = remove(current, id);
    let from_earlier = earlier.map_or_else(|| Err(NOT_STARTED.to_owned()), |api| remove(api, id));
    if let Err(error) = from_current {
        return Err(format!(
            "OpenCode could not remove the sign-in: {error} Poracode will try again."
        ));
    }
    if let Err(error) = from_earlier {
        return Err(format!(
            "The sign-in was not removed from the database of an earlier Poracode release, so threads saved there can still use it: {error} Poracode will try again."
        ));
    }
    states.insert(id.to_owned(), "revoked".to_owned());
    write_journal(journal, &states)
}

/// Apply the recorded sign-outs to `earlier`, the server of the earlier
/// database, before a thread saved there uses it.
pub(crate) fn finish_sign_outs(bin: &Path, env: &Env, earlier: &OpenCodeApi) -> Result<(), String> {
    let Some(journal) = data_directory(bin, env)
        .map(|directory| directory.join(JOURNAL))
        .filter(|journal| journal.is_file())
    else {
        return Ok(());
    };
    let _one = ACCOUNTS.lock().unwrap_or_else(PoisonError::into_inner);
    apply_sign_outs(&journal, earlier)
}

fn apply_sign_outs(journal: &Path, earlier: &OpenCodeApi) -> Result<(), String> {
    let _lock = JournalLock::take(journal)?;
    let signed: Vec<String> = read_journal(journal)?
        .into_iter()
        .filter(|(id, state)| signed_out(state) && is_path_segment(id))
        .map(|(id, _)| id)
        .collect();
    if signed.is_empty() {
        return Ok(());
    }
    earlier.await_activation();
    let held = credentials(earlier)?;
    for id in signed.iter().filter(|id| holds(&held, id)) {
        remove(earlier, id).map_err(|error| {
            format!("A signed-out OpenCode sign-in could not be removed from this thread's database, so the thread was not opened: {error}")
        })?;
    }
    Ok(())
}

fn credentials(api: &OpenCodeApi) -> Result<Vec<Value>, String> {
    api.get("/api/credential")?["data"]
        .as_array()
        .cloned()
        .ok_or_else(|| "OpenCode sent an unreadable credential list.".to_owned())
}

fn holds(list: &[Value], id: &str) -> bool {
    list.iter().any(|credential| credential["id"] == id)
}

fn signed_out(state: &str) -> bool {
    matches!(state, "pending-revoke" | "revoked")
}

/// Remove `id` and nothing else. What the server lists afterwards decides.
fn remove(api: &OpenCodeApi, id: &str) -> Result<(), String> {
    let deleted = api.delete(&format!("/api/credential/{id}"));
    if holds(&credentials(api)?, id) {
        return Err(deleted
            .err()
            .unwrap_or_else(|| "OpenCode kept it.".to_owned()));
    }
    Ok(())
}

/// Finish the sign-outs, then copy `earlier`'s keys into `current`. Sign-in
/// grants are not copied: two servers refreshing one grant would break it.
fn reconcile(
    journal: &Path,
    current: &OpenCodeApi,
    earlier: &OpenCodeApi,
) -> Result<Vec<EarlierAccount>, String> {
    let _lock = JournalLock::take(journal)?;
    let mut states = read_journal(journal)?;
    let mut held = credentials(current)?;
    let saved = credentials(earlier)?;
    let mut failure = None;

    // Sign-outs come first, so that nothing signed out is copied.
    for (id, state) in states.clone() {
        if !signed_out(&state) || !is_path_segment(&id) {
            continue;
        }
        let mut removed = Ok(());
        for (api, list) in [(current, &held), (earlier, &saved)] {
            if holds(list, &id) {
                removed = removed.and(remove(api, &id));
            }
        }
        match removed {
            Ok(()) if state == "pending-revoke" => {
                states.insert(id, "revoked".to_owned());
                write_journal(journal, &states)?;
            }
            Ok(()) => {}
            Err(error) => failure = Some(error),
        }
    }
    held.retain(|known| {
        let state = known["id"].as_str().and_then(|id| states.get(id));
        !state.is_some_and(|state| signed_out(state))
    });

    for entry in &saved {
        let Some(id) = entry["id"].as_str() else {
            continue;
        };
        let done = states
            .get(id)
            .is_some_and(|state| state == "imported" || signed_out(state));
        if done || entry["value"]["type"] == "oauth" {
            continue;
        }
        if !holds(&held, id) {
            states.insert(id.to_owned(), "pending-import".to_owned());
            write_journal(journal, &states)?;
            let in_use = held.iter().any(|known| {
                known["integrationID"] == entry["integrationID"] && known["active"] == true
            });
            let created = current.post(
                "/api/credential",
                &json!({
                    "id": id,
                    "integrationID": entry["integrationID"],
                    "label": entry["label"],
                    "value": entry["value"],
                    "activate": entry["active"] == true && !in_use,
                }),
            );
            match created {
                Ok(created) => held.push(created["data"].clone()),
                Err(error) => {
                    failure = Some(error);
                    continue;
                }
            }
        }
        states.insert(id.to_owned(), "imported".to_owned());
        write_journal(journal, &states)?;
    }
    if let Some(error) = failure {
        eprintln!("[opencode] earlier sign-ins were not all updated: {error}");
    }

    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    Ok(saved
        .iter()
        .filter(|entry| entry["value"]["type"] == "oauth")
        .map(|entry| EarlierAccount {
            id: text(&entry["id"]),
            integration: text(&entry["integrationID"]),
            label: text(&entry["label"]),
        })
        .filter(|account| {
            !account.id.is_empty()
                && states
                    .get(&account.id)
                    .is_none_or(|state| state != "revoked")
        })
        .collect())
}

/// The id becomes a path segment of a request.
pub(crate) fn is_path_segment(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// The sentences the Node releases showed, which clients translate.
const UNREADABLE: &str =
    "The provider's sign-in data could not be read. Try again or update Poracode.";
const BUSY: &str = "Another Poracode process is updating these credentials. Wait and try again.";

/// The journal of version 1. Anything else is refused and left as it is.
fn read_journal(path: &Path) -> Result<Journal, String> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Journal::new()),
        Err(_) => return Err(UNREADABLE.to_owned()),
    };
    let value: Value = serde_json::from_str(&text).map_err(|_| UNREADABLE)?;
    if value["version"] != 1 {
        return Err(UNREADABLE.to_owned());
    }
    value["credentials"]
        .as_object()
        .ok_or(UNREADABLE)?
        .iter()
        .map(|(id, state)| match state.as_str() {
            Some(state @ ("pending-import" | "imported" | "pending-revoke" | "revoked")) => {
                Ok((id.clone(), state.to_owned()))
            }
            _ => Err(UNREADABLE.to_owned()),
        })
        .collect()
}

fn write_journal(path: &Path, journal: &Journal) -> Result<(), String> {
    let text = format!("{}\n", json!({"version": 1, "credentials": journal}));
    crate::private_file::replace(path, &text)
        .map_err(|error| format!("OpenCode sign-in data could not be saved: {error}"))
}

/// The `<file>.lock` directory every release takes around the journal.
struct JournalLock(PathBuf);

impl JournalLock {
    fn take(journal: &Path) -> Result<Self, String> {
        let mut name = journal.as_os_str().to_owned();
        name.push(".lock");
        let directory = PathBuf::from(name);
        let mut delay = Duration::from_millis(100);
        for _ in 0..10 {
            match fs::create_dir(&directory) {
                Ok(()) => return Ok(Self(directory)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    if is_stale(&directory) {
                        let _ = fs::remove_dir(&directory);
                        continue;
                    }
                    thread::sleep(delay);
                    delay = (delay * 3 / 2).min(Duration::from_secs(1));
                }
                Err(error) => {
                    return Err(format!(
                        "OpenCode sign-in data could not be locked: {error}"
                    ));
                }
            }
        }
        Err(BUSY.to_owned())
    }
}

fn is_stale(directory: &Path) -> bool {
    fs::metadata(directory)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > STALE_LOCK)
}

impl Drop for JournalLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    type Requests = Arc<Mutex<Vec<(String, String, Value)>>>;

    #[derive(Clone)]
    struct Server {
        base: String,
        held: Arc<Mutex<Vec<Value>>>,
        requests: Requests,
        /// Answer every removal with a failure.
        refuses: Arc<AtomicBool>,
    }

    impl Server {
        /// A server holding `credentials`; records every request.
        fn new(credentials: Value) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let server = Self {
                base: format!("http://{}", listener.local_addr().unwrap()),
                held: Arc::new(Mutex::new(credentials.as_array().unwrap().clone())),
                requests: Requests::default(),
                refuses: Arc::default(),
            };
            let serving = server.clone();
            thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(stream) = stream else { return };
                    serving.answer(&stream);
                }
            });
            server
        }

        fn answer(&self, mut stream: &std::net::TcpStream) {
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            let mut parts = line.split_whitespace();
            let method = parts.next().unwrap_or_default().to_owned();
            let target = parts.next().unwrap_or_default();
            let path = target.split('?').next().unwrap_or_default().to_owned();
            let mut length = 0;
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                    break;
                }
                if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap_or(0);
                }
            }
            let mut body = vec![0; length];
            let _ = reader.read_exact(&mut body);
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            self.requests
                .lock()
                .unwrap()
                .push((method.clone(), path.clone(), body.clone()));
            let mut held = self.held.lock().unwrap();
            let (status, reply) = match method.as_str() {
                "GET" => ("200 OK", json!({"data": *held}).to_string()),
                "POST" => {
                    let mut created = body;
                    created["active"] = created["activate"].clone();
                    held.push(created.clone());
                    ("200 OK", json!({"data": created}).to_string())
                }
                _ if self.refuses.load(Ordering::Acquire) => ("500 Error", String::new()),
                _ => {
                    held.retain(|c| !path.ends_with(&format!("/{}", c["id"].as_str().unwrap())));
                    ("204 No Content", String::new())
                }
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len()
            );
        }

        fn api(&self) -> OpenCodeApi {
            OpenCodeApi::new(&self.base, "password").unwrap()
        }

        fn ids(&self) -> Vec<String> {
            let held = self.held.lock().unwrap();
            held.iter()
                .map(|c| c["id"].as_str().unwrap().to_owned())
                .collect()
        }

        /// The paths asked with `method`.
        fn asked(&self, method: &str) -> Vec<String> {
            let requests = self.requests.lock().unwrap();
            requests
                .iter()
                .filter(|(m, _, _)| m == method)
                .map(|(_, path, _)| path.clone())
                .collect()
        }
    }

    fn key(id: &str, integration: &str, active: bool) -> Value {
        json!({"id": id, "integrationID": integration, "label": id,
            "value": {"type": "key", "key": "fake-key"}, "active": active})
    }

    fn grant(id: &str) -> Value {
        json!({"id": id, "integrationID": "openai", "label": "Plan",
            "value": {"type": "oauth"}, "active": true})
    }

    fn created(server: &Server) -> Vec<(String, bool)> {
        server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(method, _, _)| method == "POST")
            .map(|(_, _, body)| {
                (
                    body["id"].as_str().unwrap().to_owned(),
                    body["activate"].as_bool().unwrap(),
                )
            })
            .collect()
    }

    /// The journal and credentials an earlier release left behind.
    #[test]
    fn keys_of_an_earlier_release_are_copied_once_and_sign_outs_are_finished() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join(JOURNAL);
        fs::write(
            &journal,
            "{\"version\":1,\"credentials\":{\"cred_gone\":\"imported\",\
             \"cred_out\":\"revoked\",\"cred_half\":\"pending-import\",\
             \"cred_leaving\":\"pending-revoke\"}}\n",
        )
        .unwrap();
        let current = Server::new(json!([
            key("cred_new", "anthropic", true),
            key("cred_leaving", "xai", true),
        ]));
        let earlier = Server::new(json!([
            key("cred_gone", "a", true),
            key("cred_out", "b", true),
            key("cred_half", "c", true),
            key("cred_leaving", "xai", true),
            key("cred_old", "anthropic", true),
            grant("cred_oauth"),
        ]));

        let accounts = reconcile(&journal, &current.api(), &earlier.api()).unwrap();

        assert_eq!(
            accounts.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            ["cred_oauth"]
        );
        // A key the user chose since stays the one in use.
        assert_eq!(
            created(&current),
            [
                ("cred_half".to_owned(), true),
                ("cred_old".to_owned(), false)
            ]
        );
        // Only what was signed out is removed.
        assert_eq!(current.asked("DELETE"), ["/api/credential/cred_leaving"]);
        assert_eq!(
            earlier.ids(),
            ["cred_gone", "cred_half", "cred_old", "cred_oauth"]
        );
        assert!(earlier.asked("POST").is_empty());
        let states = read_journal(&journal).unwrap();
        assert_eq!(states["cred_half"], "imported");
        assert_eq!(states["cred_old"], "imported");
        assert_eq!(states["cred_leaving"], "revoked");
        assert!(!states.contains_key("cred_oauth"));
        assert!(!fs::read_to_string(&journal).unwrap().contains("fake-key"));
        assert!(!dir.path().join(format!("{JOURNAL}.lock")).exists());

        // Nothing is copied a second time, even once the user removed it.
        let current = Server::new(json!([]));
        reconcile(&journal, &current.api(), &earlier.api()).unwrap();
        assert_eq!(created(&current), []);
    }

    #[test]
    fn a_failed_removal_is_reported_retried_and_never_undone() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join(JOURNAL);
        let current = Server::new(json!([key("cred_1", "a", true), key("cred_2", "b", true)]));
        let earlier = Server::new(json!([key("cred_1", "a", true), key("cred_2", "b", true)]));
        earlier.refuses.store(true, Ordering::Release);

        let error = revoke(&journal, "cred_1", &current.api(), Some(&earlier.api())).unwrap_err();
        assert!(error.contains("earlier Poracode release"), "{error}");
        assert!(!error.contains("fake-key"));
        assert_eq!(read_journal(&journal).unwrap()["cred_1"], "pending-revoke");
        // A thread saved there is not opened while it could still use the key.
        assert!(apply_sign_outs(&journal, &earlier.api()).is_err());
        // Nor is the key copied back.
        reconcile(&journal, &current.api(), &earlier.api()).unwrap();
        assert_eq!(current.ids(), ["cred_2"]);

        earlier.refuses.store(false, Ordering::Release);
        reconcile(&journal, &current.api(), &earlier.api()).unwrap();
        assert_eq!(earlier.ids(), ["cred_2"]);
        assert_eq!(current.ids(), ["cred_2"]);
        assert_eq!(read_journal(&journal).unwrap()["cred_1"], "revoked");
        assert!(created(&current).is_empty());

        // An earlier server that does not start is a failure too.
        let error = revoke(&journal, "cred_2", &current.api(), None).unwrap_err();
        assert!(error.contains(NOT_STARTED), "{error}");
        assert_eq!(read_journal(&journal).unwrap()["cred_2"], "pending-revoke");
    }

    #[test]
    fn a_grant_is_signed_out_and_an_unheld_id_is_not_reported_as_one() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join(JOURNAL);
        let current = Server::new(json!([]));
        let earlier = Server::new(json!([grant("cred_oauth"), grant("cred_kept")]));
        revoke(&journal, "cred_oauth", &current.api(), Some(&earlier.api())).unwrap();
        assert_eq!(earlier.ids(), ["cred_kept"]);
        assert_eq!(
            fs::read_to_string(&journal).unwrap(),
            "{\"version\":1,\"credentials\":{\"cred_oauth\":\"revoked\"}}\n"
        );
        assert_eq!(
            revoke(&journal, "anthropic", &current.api(), Some(&earlier.api())).unwrap_err(),
            NOT_HELD
        );
    }

    #[test]
    fn an_unknown_journal_is_left_alone_and_nothing_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join(JOURNAL);
        let current = Server::new(json!([key("cred_1", "a", true)]));
        for unknown in [
            "{\"version\":2,\"credentials\":{}}",
            "{\"version\":1,\"credentials\":{\"a\":\"later\"}}",
            "not json",
        ] {
            fs::write(&journal, unknown).unwrap();
            assert_eq!(
                revoke(&journal, "cred_1", &current.api(), None).unwrap_err(),
                UNREADABLE
            );
            assert_eq!(fs::read_to_string(&journal).unwrap(), unknown);
        }
        assert!(current.asked("DELETE").is_empty());
    }

    /// The whole sign-out, with a CLI that says where its data is and serves
    /// the earlier database.
    #[test]
    fn signing_out_reaches_the_earlier_database_through_the_cli() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(DATABASE), "").unwrap();
        let current = Server::new(json!([key("cred_1", "a", true)]));
        let earlier = Server::new(json!([key("cred_1", "a", true), key("cred_2", "b", true)]));
        let data = dir.path().to_string_lossy();
        let base = &earlier.base;
        #[cfg(windows)]
        let cli = {
            let cli = dir.path().join("opencode.cmd");
            fs::write(
                &cli,
                format!("@echo off\r\nif \"%1\"==\"debug\" (echo {data}& exit /b 0)\r\necho server listening {base}\r\necho server password pw\r\n"),
            )
            .unwrap();
            cli
        };
        #[cfg(unix)]
        let cli = {
            let cli = dir.path().join("opencode");
            crate::test_script::write_executable(
                &cli,
                &format!(
                    "#!/bin/sh\nif [ \"$1\" = debug ]; then echo '{data}'; exit 0; fi\necho 'server listening {base}'\necho 'server password pw'\n"
                ),
            );
            cli
        };

        sign_out(&cli, &Env::new(), "cred_1", &current.api()).unwrap();

        assert!(current.ids().is_empty());
        assert_eq!(earlier.ids(), ["cred_2"]);
        assert_eq!(
            read_journal(&dir.path().join(JOURNAL)).unwrap()["cred_1"],
            "revoked"
        );
    }

    #[test]
    fn only_a_session_the_server_disowns_is_looked_for_in_the_earlier_database() {
        let missing = OpenCodeClientError::HttpStatus {
            status: 404,
            body: json!({"_tag": "SessionNotFoundError", "sessionID": "ses_1", "message": "gone"})
                .to_string(),
        };
        assert!(is_missing_session(&missing, "ses_1"));
        assert!(!is_missing_session(&missing, "ses_2"));
        assert!(!is_missing_session(
            &OpenCodeClientError::HttpStatus {
                status: 500,
                body: "broken".to_owned()
            },
            "ses_1"
        ));

        let attempts = Mutex::new(Vec::new());
        let attach = |env: &Env, missing: bool| {
            attempts
                .lock()
                .unwrap()
                .push(env.get(DATABASE_KEY).cloned());
            if env.get(DATABASE_KEY).is_some_and(|db| db == DATABASE) {
                Ok(())
            } else {
                Err(AttachError {
                    message: "first".to_owned(),
                    missing_session: missing,
                })
            }
        };
        attach_where_saved(&Env::new(), |env| attach(env, true)).unwrap();
        assert_eq!(*attempts.lock().unwrap(), [None, Some(DATABASE.to_owned())]);

        // Any other failure, and a local profile, stay where they are.
        attempts.lock().unwrap().clear();
        assert!(attach_where_saved(&Env::new(), |env| attach(env, false)).is_err());
        let profile = Env::from([(
            DATABASE_KEY.to_owned(),
            format!("{PROFILE_DATABASE_PREFIX}a-b.db"),
        )]);
        assert!(attach_where_saved(&profile, |env| attach(env, true)).is_err());
        assert_eq!(attempts.lock().unwrap().len(), 2);
    }
}
