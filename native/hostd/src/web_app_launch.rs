//! `serve --open`: open the bundled web app in this user's browser, already
//! paired. The link carries a single-use credential, so it is never logged.

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::auth::{AuthStore, OPERATOR_SCOPES, PairingOptions};
use crate::desktop_remote_access::PairingLinks;

const GRANT_TTL_MS: u64 = 60_000;
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(10);

/// What a browser opener needs from the server's environment.
const BROWSER_ENVIRONMENT: [&str; 29] = [
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "SYSTEMDRIVE",
    "COMSPEC",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMDATA",
    "HOME",
    "TEMP",
    "TMP",
    "TMPDIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "XDG_CURRENT_DESKTOP",
    "DESKTOP_SESSION",
    "DBUS_SESSION_BUS_ADDRESS",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
];

/// Mint a short-lived grant and hand its local link to the browser. An unused
/// grant is revoked when the browser could not be started.
pub fn open_signed_in(auth: &AuthStore, links: &PairingLinks) {
    if open_with(auth, links, launch_browser).is_err() {
        eprintln!(
            "[poracode-server] could not open the web app automatically; the server is still running. Run `poracode pair` for a one-time link."
        );
    }
}

fn open_with(
    auth: &AuthStore,
    links: &PairingLinks,
    launch: impl FnOnce(&str) -> Result<(), ()>,
) -> Result<(), ()> {
    let (credential, _expires_at, id) = auth
        .mint_pairing_with_options(
            PairingOptions {
                scopes: OPERATOR_SCOPES.map(str::to_owned).to_vec(),
                label: Some("Local web app".to_owned()),
                ttl_ms: GRANT_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .map_err(|_| ())?;
    let token = crate::durable::encode_pairing_token_component(&credential);
    let opened = launch(&links.local_pairing_url(&token));
    if opened.is_err() && auth.revoke_pairing_by_id(&id).is_err() {
        eprintln!("[poracode-server] the unused one-minute browser grant could not be revoked.");
    }
    opened
}

#[cfg(windows)]
fn opener(url: &str) -> Option<Command> {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    let powershell = std::path::PathBuf::from(std::env::var_os("SystemRoot")?)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    // Only base64 enters the fixed script, so URL characters never become syntax.
    let script = format!(
        "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{}')))",
        STANDARD.encode(url)
    );
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut command = crate::native_supervisor::binary_exec::hidden_command(powershell);
    command
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
        ])
        .arg(STANDARD.encode(utf16));
    Some(command)
}

#[cfg(not(windows))]
fn opener(url: &str) -> Option<Command> {
    let program = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "xdg-open"
    };
    let mut command = Command::new(program);
    command.arg(url);
    Some(command)
}

/// Run the platform opener and wait for it to confirm. Its output is dropped
/// because it can quote the link.
fn launch_browser(url: &str) -> Result<(), ()> {
    let mut command = opener(url).ok_or(())?;
    command
        .env_clear()
        .envs(std::env::vars_os().filter(|(name, _)| {
            name.to_str().is_some_and(|name| {
                BROWSER_ENVIRONMENT
                    .iter()
                    .any(|allowed| name.eq_ignore_ascii_case(allowed))
            })
        }))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|_| ())?;
    let deadline = Instant::now() + LAUNCH_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Ok(Some(_)) => return Err(()),
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn token(url: &str) -> String {
        url.split_once("#token=").expect("fragment").1.to_owned()
    }

    #[test]
    fn the_browser_gets_a_single_use_local_link_that_dies_with_a_failed_launch() {
        let dir = tempfile::tempdir().expect("dir");
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let links = PairingLinks::for_listener(
            "0.0.0.0",
            std::net::SocketAddr::from(([0, 0, 0, 0], 49200)),
            None,
        );

        let mut opened = String::new();
        open_with(&auth, &links, |url| {
            opened = url.to_owned();
            Ok(())
        })
        .expect("opened");
        assert!(opened.starts_with("http://127.0.0.1:49200/#token="));
        let credential = token(&opened);
        assert!(auth.exchange_pairing(&credential, None, None).is_ok());
        assert!(auth.exchange_pairing(&credential, None, None).is_err());

        let failed = open_with(&auth, &links, |url| {
            opened = url.to_owned();
            Err(())
        });
        assert!(failed.is_err());
        assert!(auth.exchange_pairing(&token(&opened), None, None).is_err());
    }
}
