//! Durable remote endpoint identity and per-interface listener preferences.
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, TcpListener, TcpStream, ToSocketAddrs as _};
use std::time::Duration;
use std::{fs, io, path::Path};

fn read(path: &Path) -> Result<Option<Value>, String> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() => (),
        _ => return Err("Cannot read remote profile record".into()),
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    Ok(serde_json::from_slice(&bytes).ok())
}
fn save(path: &Path, record: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(record).map_err(|e| e.to_string())? + "\n";
    crate::private_file::replace(path, &text).map_err(|e| e.to_string())
}

pub fn identity(root: &Path, default_label: &str) -> Result<Value, String> {
    let path = root.join("remote-access-identity.json");
    let mut record = read(&path)?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let mut changed = false;
    if record["desktopId"]
        .as_str()
        .is_none_or(|id| id.trim().is_empty())
    {
        record["desktopId"] = json!(uuid::Uuid::new_v4().to_string());
        changed = true;
    }
    if record["label"].as_str().is_none_or(str::is_empty) {
        record["label"] = json!(default_label);
        changed = true;
    }
    if changed {
        save(&path, &record)?;
    }
    Ok(json!({"desktopId":record["desktopId"],"label":record["label"]}))
}

/// Merge updated profile identity fields into `remote-access-identity.json`
/// and persist atomically.
pub fn update_identity(root: &Path, patch: &Value, default_label: &str) -> Result<Value, String> {
    let path = root.join("remote-access-identity.json");
    let _ = identity(root, default_label)?;
    let mut record = read(&path)?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if let (Some(dst), Some(src)) = (record.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            if matches!(k.as_str(), "desktopId" | "label")
                && v.as_str().is_none_or(|s| s.trim().is_empty())
            {
                continue;
            }
            dst.insert(k.clone(), v.clone());
        }
    }
    save(&path, &record)?;
    Ok(json!({
        "desktopId": record["desktopId"],
        "label": record["label"],
    }))
}

/// A holder on this computer accepts at once; Windows takes seconds to refuse a
/// closed loopback port.
const PORT_PROBE: Duration = Duration::from_millis(250);

/// Whether another listener already holds `port` on an address that a listener
/// on `host` would share it with. Windows and macOS admit a loopback listener
/// beside a wildcard one and the reverse, so a successful bind does not show
/// that the port is free. Ask before binding.
pub fn port_held_elsewhere(host: &str, port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<IpAddr>() {
        // A trial bind of loopback sees a holder there without opening
        // another network socket.
        Ok(ip) if ip.is_unspecified() => {
            let v6 = ip.is_ipv6().then_some(IpAddr::V6(Ipv6Addr::LOCALHOST));
            [Some(IpAddr::V4(Ipv4Addr::LOCALHOST)), v6]
                .into_iter()
                .flatten()
                .any(|loopback| {
                    TcpListener::bind((loopback, port)).is_err_and(|error| {
                        !matches!(
                            error.kind(),
                            io::ErrorKind::AddrNotAvailable | io::ErrorKind::Unsupported
                        )
                    })
                })
        }
        _ => (host, port).to_socket_addrs().is_ok_and(|mut addresses| {
            addresses.any(|address| TcpStream::connect_timeout(&address, PORT_PROBE).is_ok())
        }),
    }
}

const PORT_FILE: &str = "remote-access-port.json";
type Ports = BTreeMap<String, u16>;

/// Read the last remembered port for `host` from `<root>/remote-access-port.json`.
pub fn preferred_port(root: &Path, host: &str) -> Option<u16> {
    load_ports(root)
        .ok()
        .and_then(|ports| ports.get(host).copied())
}

/// Persist the bound port for `host` in `<root>/remote-access-port.json`.
pub fn remember_port(root: &Path, host: &str, port: u16) -> Result<(), String> {
    if port == 0 {
        return Err("Invalid bound port".into());
    }
    let mut ports = load_ports(root)?;
    if ports.insert(host.into(), port) != Some(port) {
        save(&root.join(PORT_FILE), &json!({"version":1,"ports":ports}))?;
    }
    Ok(())
}

fn load_ports(root: &Path) -> Result<Ports, String> {
    let Some(raw) = read(&root.join(PORT_FILE))? else {
        return Ok(Ports::new());
    };
    if raw["version"].as_f64().is_some_and(|v| v > 1.0) {
        return Err("Newer port memory format".into());
    }
    if raw["version"] != 1 {
        return Ok(Ports::new());
    }
    Ok(serde_json::from_value::<Ports>(raw["ports"].clone())
        .ok()
        .filter(|ports| ports.values().all(|port| *port > 0))
        .unwrap_or_default())
}

/// Headless port selection happens during admission, before opening SQLite.
pub fn initial_ports(root: &Path) -> Value {
    let ports = load_ports(root).unwrap_or_default();
    let value = json!(ports);
    if value.to_string().len() > 12 * 1024 {
        json!({})
    } else {
        value
    }
}

pub fn dispatch(root: &Path, op: &str, params: &Value) -> Result<Value, String> {
    if op == "host.remote.identity" {
        return identity(
            root,
            params["label"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("Missing host label")?,
        );
    }
    let host = params["host"].as_str().ok_or("Missing bind host")?;
    match op {
        "host.remote.preferredPort" => Ok(json!(load_ports(root).unwrap_or_default().get(host))),
        "host.remote.rememberPort" => {
            let port = params["port"]
                .as_u64()
                .and_then(|n| u16::try_from(n).ok())
                .filter(|n| *n != 0)
                .ok_or("Invalid bound port")?;
            let mut ports = load_ports(root)?;
            if ports.insert(host.into(), port) != Some(port) {
                save(&root.join(PORT_FILE), &json!({"version":1,"ports":ports}))?;
            }
            Ok(Value::Null)
        }
        _ => Err("Unknown remote profile operation".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_standalone_identity_and_custom_labels() -> Result<(), String> {
        let d = tempfile::tempdir().map_err(|e| e.to_string())?;
        let path = d.path().join("remote-access-identity.json");
        save(&path, &json!({"desktopId":"legacy","extra":true}))?;
        let migrated = identity(d.path(), "Original")?;
        assert_eq!(migrated, json!({"desktopId":"legacy","label":"Original"}));
        assert_eq!(identity(d.path(), "Changed")?, migrated);
        assert_eq!(read(&path)?.ok_or("missing record")?["extra"], true);
        Ok(())
    }

    #[test]
    fn a_loopback_holder_is_seen_before_a_wildcard_or_loopback_bind() -> io::Result<()> {
        let holder = TcpListener::bind(("127.0.0.1", 0))?;
        let port = holder.local_addr()?.port();
        assert!(port_held_elsewhere("0.0.0.0", port));
        assert!(port_held_elsewhere("127.0.0.1", port));
        drop(holder);
        assert!(!port_held_elsewhere("0.0.0.0", port));
        assert!(!port_held_elsewhere("127.0.0.1", port));
        assert!(!port_held_elsewhere("127.0.0.1", 0));
        Ok(())
    }
}
