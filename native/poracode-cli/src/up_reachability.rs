//! `poracode up` reachability: how other devices reach this machine. This
//! module owns the choice, the profile's self-signed listener material and the
//! user-facing text; `standalone::run_up` orchestrates.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

/// The address families `up` can name, gathered once per run.
#[derive(Clone, Debug, Default)]
pub struct Addresses {
    pub tailnet: Option<String>,
    pub lan: Option<String>,
}

impl Addresses {
    pub fn detect() -> Self {
        Addresses {
            tailnet: crate::server_config::tailnet_ipv4(),
            lan: lan_ipv4(),
        }
    }
}

/// The address the default route leaves from. Nothing is sent.
fn lan_ipv4() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then(|| ip.to_string())
}

fn text<'a>(saved: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    saved.get(key).and_then(Value::as_str)
}

/// The relay's host and port only: the full URL can carry credentials.
fn relay_host(saved: &Map<String, Value>) -> Option<String> {
    let url = url::Url::parse(text(saved, "relayUrl")?).ok()?;
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    })
}

/// Whether the profile saved its own certificate pair.
pub fn has_saved_tls(saved: &Map<String, Value>) -> bool {
    text(saved, "tlsCert").is_some() && text(saved, "tlsKey").is_some()
}

/// Ask how other devices reach this machine. The saved choice is marked and
/// preselected; otherwise Tailscale is when it runs. One answer only.
pub fn prompt_bind_mode(
    saved: &Map<String, Value>,
    addresses: &Addresses,
    ask: &mut dyn FnMut(&str) -> Result<String, String>,
) -> Result<&'static str, String> {
    let current = match text(saved, "bindMode") {
        Some("tailnet") => Some(1),
        Some("lan") => Some(2),
        Some("loopback") => Some(3),
        _ => None,
    };
    let tailnet = match &addresses.tailnet {
        Some(address) => format!(" ({address})"),
        None => " (Tailscale is not running on this machine)".to_owned(),
    };
    let lan = addresses
        .lan
        .as_ref()
        .map(|address| format!(" ({address})"))
        .unwrap_or_default();
    let certificate = if has_saved_tls(saved) {
        "your configured certificate"
    } else {
        "a self-signed certificate"
    };
    let relay = relay_host(saved)
        .map(|host| format!("; the relay at {host} keeps working"))
        .unwrap_or_default();
    let mut lines = [
        "How should your other devices reach this machine?".to_owned(),
        format!("  1. Tailscale: only devices on your tailnet{tailnet}"),
        format!(
            "  2. Local network: devices on the same network{lan}, over HTTPS with {certificate}"
        ),
        format!("  3. This machine only: no other device can connect{relay}"),
    ];
    if let Some(line) = current.and_then(|index: usize| lines.get_mut(index)) {
        line.push_str(" (current)");
    }
    let fallback = current.or(addresses.tailnet.is_some().then_some(1));
    let choice = fallback.map_or_else(
        || "Choice: ".to_owned(),
        |number| format!("Choice [{number}]: "),
    );
    let answer = ask(&format!("{}\n{choice}", lines.join("\n")))?;
    let number = match answer.trim() {
        "" => fallback,
        other => other.parse().ok(),
    };
    match number {
        Some(1) => Ok("tailnet"),
        Some(2) => Ok("lan"),
        Some(3) => Ok("loopback"),
        _ => Err("Choose 1, 2 or 3; nothing was changed.".to_owned()),
    }
}

/// Whether another device can reach a server with these settings.
pub fn reachable(saved: &Map<String, Value>, addresses: &Addresses) -> bool {
    if saved.contains_key("relayUrl") {
        return true;
    }
    if let Some(host) = text(saved, "host") {
        return !(host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback()));
    }
    match text(saved, "bindMode") {
        Some("lan") => true,
        Some("tailnet") => addresses.tailnet.is_some(),
        _ => false,
    }
}

/// The one-line summary of who can reach the server.
pub fn describe(saved: &Map<String, Value>, addresses: &Addresses) -> String {
    let relay_name = relay_host(saved);
    let relay = relay_name
        .as_ref()
        .map(|host| format!(" and through the relay at {host}"))
        .unwrap_or_default();
    if let Some(host) = text(saved, "host") {
        return format!("The server listens on your saved host {host}{relay}.");
    }
    match text(saved, "bindMode") {
        Some("tailnet") => match &addresses.tailnet {
            Some(address) => {
                format!("Other devices reach this machine through Tailscale at {address}{relay}.")
            }
            None => format!(
                "Tailscale is not running on this machine, so the server listens only on this machine until Tailscale runs and the server restarts{relay}."
            ),
        },
        Some("lan") => {
            let at = addresses
                .lan
                .as_ref()
                .map(|address| format!(" at {address}"))
                .unwrap_or_default();
            format!("Devices on your local network reach this machine{at} over HTTPS{relay}.")
        }
        _ => match relay_name {
            Some(host) => {
                format!("Other devices reach this machine only through the relay at {host}.")
            }
            None => "Only this machine can connect.".to_owned(),
        },
    }
}

/// The profile's self-signed listener pair, as `init-tls` places it.
pub struct ProfileTls {
    pub cert: PathBuf,
    pub key: PathBuf,
    pub created: bool,
}

/// Reuse the profile's pair, or create it with `create`. Never overwrites.
pub fn ensure_profile_tls(
    profile: &Path,
    create: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<ProfileTls, String> {
    let profile = std::path::absolute(profile).map_err(|error| error.to_string())?;
    let cert = profile.join("tls").join("server.crt");
    let key = profile.join("tls").join("server.key");
    let created = match (cert.exists(), key.exists()) {
        (true, true) => false,
        (false, false) => {
            create(&profile)?;
            true
        }
        _ => {
            return Err(format!(
                "Only one of {} and {} exists; restore or remove it first.",
                cert.display(),
                key.display()
            ));
        }
    };
    Ok(ProfileTls { cert, key, created })
}

/// Create the pair with the server CLI's `init-tls`, which keeps the private
/// key readable by this user only.
pub fn run_init_tls(profile: &Path) -> Result<(), String> {
    let output = crate::server_cli::capture(
        &["init-tls", "--json"],
        &[("PORACODE_BASE_DIR", OsStr::new(profile))],
    )
    .map_err(|error| format!("could not create TLS material for the LAN listener: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    Err(format!(
        "could not create TLS material for the LAN listener: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    ))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use serde_json::json;

    fn saved(value: Value) -> Map<String, Value> {
        value.as_object().expect("object").clone()
    }

    fn answer(
        settings: &Map<String, Value>,
        addresses: &Addresses,
        reply: &str,
    ) -> (Result<&'static str, String>, String) {
        let mut shown = String::new();
        let choice = prompt_bind_mode(settings, addresses, &mut |question| {
            shown = question.to_owned();
            Ok(format!("{reply}\n"))
        });
        (choice, shown)
    }

    #[test]
    fn the_prompt_preselects_the_saved_choice_or_tailscale() {
        let online = Addresses {
            tailnet: Some("100.64.1.2".into()),
            lan: Some("192.168.1.9".into()),
        };
        let (choice, shown) = answer(&Map::new(), &online, "");
        assert_eq!(choice, Ok("tailnet"));
        assert!(shown.ends_with("Choice [1]: "), "{shown}");

        let current = saved(json!({"bindMode":"lan","relayUrl":"wss://u:secret@relay.example/x"}));
        let (choice, shown) = answer(&current, &online, "");
        assert_eq!(choice, Ok("lan"));
        assert!(
            shown.contains("(192.168.1.9)") && shown.contains("(current)"),
            "{shown}"
        );
        assert!(
            shown.contains("relay at relay.example keeps working"),
            "{shown}"
        );
        assert!(!shown.contains("secret"), "{shown}");

        assert_eq!(answer(&Map::new(), &online, "3").0, Ok("loopback"));
        for (reply, addresses) in [("4", &online), ("", &Addresses::default())] {
            let (choice, _) = answer(&Map::new(), addresses, reply);
            assert_eq!(choice, Err("Choose 1, 2 or 3; nothing was changed.".into()));
        }
    }

    #[test]
    fn reachability_follows_the_bind_the_server_will_use() {
        let none = Addresses::default();
        for (settings, expected) in [
            (json!({}), false),
            (json!({"bindMode":"lan"}), true),
            (json!({"bindMode":"tailnet"}), false),
            (
                json!({"bindMode":"loopback","relayUrl":"wss://r.example"}),
                true,
            ),
            (json!({"bindMode":"lan","host":"127.0.0.1"}), false),
        ] {
            let settings = saved(settings);
            assert_eq!(reachable(&settings, &none), expected, "{settings:?}");
        }
    }

    #[test]
    fn profile_tls_is_created_once_and_never_half_replaced() {
        let dir = tempfile::tempdir().expect("profile");
        let write = |profile: &Path| {
            let tls = profile.join("tls");
            std::fs::create_dir_all(&tls).expect("tls dir");
            std::fs::write(tls.join("server.crt"), "cert").expect("cert");
            std::fs::write(tls.join("server.key"), "key").expect("key");
            Ok(())
        };
        assert!(
            ensure_profile_tls(dir.path(), &write)
                .expect("create")
                .created
        );
        let reused = ensure_profile_tls(dir.path(), &|_| Err("unused".into())).expect("reuse");
        assert!(!reused.created);
        std::fs::remove_file(&reused.key).expect("remove key");
        assert!(ensure_profile_tls(dir.path(), &write).is_err());
    }
}
