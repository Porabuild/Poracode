//! Renewing the Kimi CLI's OAuth credential with its grant and storage rules.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use super::token_file::{self, text};
use super::{http_request, json_f64};

/// The official CLI's client id.
const CLIENT_ID: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";
const LOCK_STALE: Duration = Duration::from_secs(5);

fn either<'a>(saved: &'a Value, snake: &'a str, camel: &'a str) -> &'a str {
    if saved.get(snake).is_none() && saved.get(camel).is_some() {
        camel
    } else {
        snake
    }
}

fn expiry_ms(saved: &Value) -> Option<u64> {
    let raw = json_f64(&saved[either(saved, "expires_at", "expiresAt")])?;
    let ms = if raw < 1e12 { raw * 1000.0 } else { raw };
    (ms > 0.0 && ms.is_finite()).then_some(ms as u64)
}

/// The stored access token, while at least a minute of it is left.
pub(super) fn fresh(saved: &Value, now_ms: u64) -> Option<String> {
    let token = text(saved, either(saved, "access_token", "accessToken"))?.trim();
    (expiry_ms(saved)? > now_ms.saturating_add(60_000)).then(|| token.to_owned())
}

/// The CLI's own advisory lock: a directory whose holder keeps its time fresh.
struct CliLock(PathBuf, std::sync::mpsc::Sender<()>);

impl CliLock {
    fn acquire(target: &Path) -> Option<Self> {
        let lock = target.with_extension("lock");
        for attempt in 0..10_u64 {
            if std::fs::create_dir(&lock).is_ok() {
                let (stop, stopped) = std::sync::mpsc::channel::<()>();
                let held = lock.clone();
                std::thread::spawn(move || {
                    while stopped.recv_timeout(LOCK_STALE / 3)
                        == Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    {
                        if let Ok(directory) = std::fs::File::open(&held) {
                            let _ = directory.set_modified(SystemTime::now());
                        }
                    }
                });
                return Some(Self(lock, stop));
            }
            let abandoned = std::fs::metadata(&lock)
                .and_then(|meta| meta.modified())
                .is_ok_and(|at| at.elapsed().is_ok_and(|age| age > LOCK_STALE));
            if abandoned {
                let _ = std::fs::remove_dir(&lock);
            } else {
                std::thread::sleep(Duration::from_millis((100 * (attempt + 1)).min(500)));
            }
        }
        None
    }
}

impl Drop for CliLock {
    fn drop(&mut self) {
        let _ = self.1.send(());
        let _ = std::fs::remove_dir(&self.0);
    }
}

pub(super) struct Renewal<'a> {
    pub(super) http: &'a ureq::Agent,
    pub(super) oauth_host: &'a str,
    pub(super) home: &'a Path,
    /// The credential the CLI's configuration names.
    pub(super) name: &'a str,
    pub(super) now_ms: u64,
}

/// A working access token for the CLI's login, renewing it when it expired or
/// the server `rejected` it. `Ok(None)` asks the user to sign in again.
pub(super) fn renew(
    renewal: &Renewal<'_>,
    rejected: Option<&str>,
) -> Result<Option<String>, String> {
    let path = renewal
        .home
        .join("credentials")
        .join(format!("{}.json", renewal.name));
    token_file::renewing(&path, || {
        let target = renewal.home.join("oauth").join(renewal.name);
        // On Windows the CLI takes no lock; the checks around the request hold.
        let _lock = if cfg!(unix) {
            std::fs::create_dir_all(renewal.home.join("oauth"))
                .map_err(|_| "Kimi usage credential could not be locked".to_owned())?;
            Some(CliLock::acquire(&target).ok_or("Kimi usage credential is busy")?)
        } else {
            None
        };
        let usable = |token: &String| rejected != Some(token.as_str());
        let Some((original, saved)) = token_file::read(&path) else {
            return Ok(None);
        };
        if let Some(token) = fresh(&saved, renewal.now_ms).filter(usable) {
            return Ok(Some(token));
        }
        let access_key = either(&saved, "access_token", "accessToken");
        let refresh_key = either(&saved, "refresh_token", "refreshToken");
        let Some(refresh) = text(&saved, refresh_key) else {
            return Ok(None);
        };
        if text(&saved, access_key).is_none() || expiry_ms(&saved).is_none() {
            return Ok(None);
        }
        let body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("client_id", CLIENT_ID)
            .append_pair("grant_type", "refresh_token")
            .append_pair("refresh_token", refresh)
            .finish();
        let device = std::fs::read_to_string(renewal.home.join("device_id"))
            .map(|id| id.trim().to_owned())
            .unwrap_or_default();
        let mut headers = vec![
            ("X-Msh-Platform", "kimi_code_cli"),
            ("Content-Type", "application/x-www-form-urlencoded"),
            ("Accept", "application/json"),
        ];
        if !device.is_empty() {
            headers.push(("X-Msh-Device-Id", device.as_str()));
        }
        let endpoint = format!("{}/api/oauth/token", renewal.oauth_host);
        let reply = http_request(renewal.http, "POST", &endpoint, &headers, Some(&body))?;
        // Logout, another login or another refresh wins: never overwrite it.
        let current = token_file::read(&path);
        if current.as_ref().map(|(content, _)| content) != Some(&original) {
            return Ok(current
                .and_then(|(_, winner)| fresh(&winner, renewal.now_ms))
                .filter(usable));
        }
        if matches!(reply.status, 401 | 403) {
            return Ok(None);
        }
        let invalid = || "Kimi token refresh returned an invalid response".to_owned();
        let result: Value = serde_json::from_str(&reply.body).map_err(|_| invalid())?;
        if result["error"] == "invalid_grant" {
            return Ok(None);
        }
        if reply.status != 200 {
            return Err(format!("Kimi token refresh failed (HTTP {})", reply.status));
        }
        let access = text(&result, "access_token").ok_or_else(invalid)?;
        let expires_in = json_f64(&result["expires_in"])
            .filter(|secs| *secs > 60.0)
            .ok_or_else(invalid)?;
        let rotated = match result.get("refresh_token") {
            None => refresh,
            Some(_) => text(&result, "refresh_token").ok_or_else(invalid)?,
        };
        let expiry_key = either(&saved, "expires_at", "expiresAt");
        let expires_at = renewal.now_ms as f64 / 1000.0 + expires_in;
        let mut next = saved.clone();
        next[access_key] = json!(access);
        next[refresh_key] = json!(rotated);
        next[expiry_key] = if json_f64(&saved[expiry_key]).is_some_and(|n| n >= 1e12) {
            json!((expires_at * 1000.0) as u64)
        } else {
            json!(expires_at)
        };
        next["expires_in"] = json!(expires_in);
        for key in ["scope", "token_type"] {
            if result[key].is_string() {
                next[key] = result[key].clone();
            }
        }
        let next = serde_json::to_string_pretty(&next).map_err(|_| invalid())?;
        token_file::write(&path, &format!("{next}\n"));
        Ok(Some(access.to_owned()))
    })
}
