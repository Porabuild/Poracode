use std::fs;
use std::io::Read;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const FAILED: &str = "Unable to verify SSH host key.";
const MAX_CONFIG_BYTES: u64 = 256 * 1024;

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host.starts_with('-')
        && (host.parse::<IpAddr>().is_ok()
            || host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
}

fn target(record: &Value) -> Result<(&str, Option<u16>), String> {
    let host = record
        .pointer("/ssh/host")
        .or_else(|| record.get("target"))
        .and_then(Value::as_str)
        .ok_or(FAILED)?;
    let mut parts = host.split('@');
    let first = parts.next().ok_or(FAILED)?;
    let second = parts.next();
    if parts.next().is_some() || !valid_host(first) || second.is_some_and(|s| !valid_host(s)) {
        return Err(FAILED.into());
    }
    let raw_port = record.pointer("/ssh/port").or_else(|| record.get("port"));
    let port = match raw_port {
        None => None,
        Some(value) => Some(
            value
                .as_u64()
                .and_then(|p| u16::try_from(p).ok())
                .filter(|p| *p != 0)
                .ok_or(FAILED)?,
        ),
    };
    Ok((host, port))
}

fn read_config(path: &Path) -> Result<Option<String>, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(FAILED.into()),
    };
    let meta = file.metadata().map_err(|_| FAILED)?;
    if !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        return Err(FAILED.into());
    }
    let mut text = String::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|_| FAILED)?;
    if text.len() as u64 > MAX_CONFIG_BYTES {
        return Err(FAILED.into());
    }
    Ok(Some(text))
}

// OpenSSH evaluates Match exec even with -G. Only pass reconstructed, non-executing
// resolution directives to ssh, and refuse directives we cannot safely resolve.
fn safe_config(text: &str) -> Result<String, String> {
    let mut result = String::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        let split = line
            .find(|c: char| c.is_whitespace() || c == '=')
            .ok_or(FAILED)?;
        let key = line[..split].to_ascii_lowercase();
        let value = line[split..]
            .trim_start_matches(|c: char| c.is_whitespace() || c == '=')
            .trim();
        match key.as_str() {
            "match"
            | "include"
            | "proxycommand"
            | "proxyjump"
            | "canonicalizehostname"
            | "canonicaldomains"
            | "canonicalizefallbacklocal"
            | "canonicalizepermittedcnames" => {
                return Err(
                    "SSH configuration cannot be safely resolved for a host-key probe.".into(),
                );
            }
            "host" | "hostname" | "port" | "hostkeyalias" => {
                if value.is_empty()
                    || !value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b" ._*!?%:-".contains(&b))
                    || (key == "port" && value.parse::<u16>().ok().filter(|p| *p > 0).is_none())
                {
                    return Err(FAILED.into());
                }
                result.push_str(&format!(
                    "{key} {value}
"
                ));
            }
            _ => {}
        }
    }
    Ok(result)
}

#[cfg(not(windows))]
fn system_config(text: &str) -> Result<String, String> {
    let mut result = String::new();
    let mut before_directives = true;
    for line in text.lines() {
        let directive = line.split('#').next().unwrap_or_default().trim();
        if directive.is_empty() {
            continue;
        }
        let include = directive
            .split_once(char::is_whitespace)
            .is_some_and(|(key, value)| {
                key.eq_ignore_ascii_case("include")
                    && value.trim() == "/etc/ssh/ssh_config.d/*.conf"
            });
        if include && before_directives {
            let entries = match fs::read_dir("/etc/ssh/ssh_config.d") {
                Ok(entries) => Some(entries),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return Err(FAILED.into()),
            };
            let mut paths = Vec::new();
            if let Some(entries) = entries {
                for entry in entries {
                    let path = entry.map_err(|_| FAILED)?.path();
                    if path.extension().is_some_and(|ext| ext == "conf") {
                        paths.push(path);
                        if paths.len() > 64 {
                            return Err(FAILED.into());
                        }
                    }
                }
            }
            paths.sort();
            for path in paths {
                if let Some(contents) = read_config(&path)? {
                    result.push_str("Host *\n");
                    result.push_str(&safe_config(&contents)?);
                }
            }
            result.push_str("Host *\n");
        } else {
            before_directives = false;
            result.push_str(&safe_config(line)?);
        }
    }
    Ok(result)
}

fn config(config_file: Option<&Path>) -> Result<String, String> {
    if let Some(path) = config_file {
        let contents = read_config(path)?.ok_or(FAILED)?;
        return safe_config(&contents);
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .ok_or(FAILED)?;
    let mut paths = vec![home.join(".ssh").join("config")];
    if cfg!(windows) {
        if let Some(program_data) = std::env::var_os("ProgramData") {
            paths.push(PathBuf::from(program_data).join("ssh").join("ssh_config"));
        }
    } else {
        paths.push(PathBuf::from("/etc/ssh/ssh_config"));
    }
    let mut result = String::new();
    for path in paths {
        if let Some(text) = read_config(&path)? {
            result.push_str(
                "Host *
",
            );
            #[cfg(not(windows))]
            if path == Path::new("/etc/ssh/ssh_config") {
                result.push_str(&system_config(&text)?);
                continue;
            }
            result.push_str(&safe_config(&text)?);
        }
    }
    Ok(result)
}

fn resolved_target(output: &str) -> Result<(String, u16), String> {
    let mut host = None;
    let mut port = None;
    for line in output.lines() {
        let Some((key, value)) = line.trim().split_once(char::is_whitespace) else {
            continue;
        };
        let value = value.trim().trim_matches('"');
        match key.to_ascii_lowercase().as_str() {
            "hostname" => host = Some(value.to_owned()),
            "port" => port = value.parse::<u16>().ok().filter(|p| *p > 0),
            _ => {}
        }
    }
    let host = host.filter(|host| valid_host(host)).ok_or(FAILED)?;
    Ok((host, port.ok_or(FAILED)?))
}

fn observed_keys(output: &str) -> Result<Vec<(String, String)>, String> {
    let mut keys = Vec::new();
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let mut fields = line.split_whitespace();
        let (Some(_host), Some(key_type), Some(blob)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let rank = match key_type {
            "ssh-ed25519" => 0,
            "ecdsa-sha2-nistp256" => 1,
            "rsa-sha2-512" => 2,
            "rsa-sha2-256" => 3,
            "ssh-rsa" => 4,
            "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" | "ssh-dss" => 5,
            _ => continue,
        };
        let Ok(bytes) = STANDARD
            .decode(blob)
            .or_else(|_| STANDARD_NO_PAD.decode(blob))
        else {
            continue;
        };
        if bytes.is_empty() {
            continue;
        }
        let fingerprint = format!("SHA256:{}", STANDARD_NO_PAD.encode(Sha256::digest(&bytes)));
        keys.push((rank, key_type.to_owned(), fingerprint));
    }
    keys.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    if keys.is_empty() {
        return Err(FAILED.to_owned());
    }
    Ok(keys
        .into_iter()
        .map(|(_, key_type, fingerprint)| (key_type, fingerprint))
        .collect())
}

fn probe_with(
    record: &Value,
    config: &str,
    mut run: impl FnMut(&str, &[String]) -> Result<String, String>,
) -> Result<Vec<(String, String)>, String> {
    let (target, port) = target(record)?;
    let mut file = tempfile::NamedTempFile::new().map_err(|_| FAILED)?;
    std::io::Write::write_all(&mut file, config.as_bytes()).map_err(|_| FAILED)?;
    let config_path = file.path().to_str().ok_or(FAILED)?.to_owned();
    let mut args = vec!["-G".into(), "-F".into(), config_path];
    if let Some(port) = port {
        args.extend(["-p".into(), port.to_string()]);
    }
    args.push(target.into());
    let output = run("ssh", &args)?;
    let (host, port) = resolved_target(&output)?;
    let args = [
        "-T".into(),
        "15".into(),
        "-p".into(),
        port.to_string(),
        host,
    ];
    observed_keys(&run("ssh-keyscan", &args)?)
}

pub(super) fn probe_observations(
    record: &Value,
    config_file: Option<&Path>,
) -> Result<Vec<(String, String)>, String> {
    target(record)?;
    let config = config(config_file)?;
    probe_with(record, &config, |name, args| {
        let name = match (name, cfg!(windows)) {
            ("ssh", true) => "ssh.exe",
            ("ssh-keyscan", true) => "ssh-keyscan.exe",
            _ => name,
        };
        let executable =
            crate::native_supervisor::binary_exec::resolve_binary(name).ok_or(FAILED)?;
        let mut cmd = crate::native_supervisor::binary_exec::hidden_command(executable);
        cmd.args(args);
        let output = crate::native_supervisor::binary_exec::run_command_with_timeout(
            cmd,
            Duration::from_secs(20),
        )
        .map_err(|_| FAILED)?;
        if !output.status.success() {
            return Err(FAILED.into());
        }
        String::from_utf8(output.stdout).map_err(|_| FAILED.into())
    })
}

pub(super) fn probe(
    record: &Value,
    config_file: Option<&Path>,
) -> Result<(String, String), String> {
    probe_observations(record, config_file)?
        .into_iter()
        .next()
        .ok_or_else(|| FAILED.to_owned())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn explicit_config_overrides_defaults_without_loading_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ssh_config");
        fs::write(
            &path,
            "Host build\n HostName explicit.example\n Port 2222\n",
        )
        .unwrap();
        let resolved = config(Some(&path)).unwrap();
        assert!(resolved.contains("hostname explicit.example"));
        assert!(resolved.contains("port 2222"));
        assert!(config(Some(&dir.path().join("missing"))).is_err());
        fs::write(&path, "Match exec dangerous\n").unwrap();
        assert!(config(Some(&path)).is_err());
    }

    #[test]
    fn resolves_alias_then_scans_only_effective_host_and_port() {
        let config = safe_config(
            "Host build
 HostName build.example
 Port 2222
 IdentityFile /private/key
",
        )
        .unwrap();
        assert!(!config.contains("IdentityFile"));
        let mut calls = Vec::new();
        let result = probe_with(
            &json!({"target":"user@build","port":2223}),
            &config,
            |name, args| {
                calls.push((name.to_owned(), args.to_vec()));
                if name == "ssh" {
                    assert_eq!(&args[..2], &["-G", "-F"]);
                    assert_eq!(&args[3..], &["-p", "2223", "user@build"]);
                    Ok("hostname build.example
port 2223
"
                    .into())
                } else {
                    Ok("# banner
build.example ssh-rsa AQID
build.example ssh-ed25519 AQID
"
                    .into())
                }
            },
        )
        .unwrap();
        assert_eq!(calls[1].0, "ssh-keyscan");
        assert_eq!(calls[1].1, ["-T", "15", "-p", "2223", "build.example"]);
        assert_eq!(result[0].0, "ssh-ed25519");
        assert_eq!(
            result[0].1,
            format!(
                "SHA256:{}",
                STANDARD_NO_PAD.encode(Sha256::digest([1, 2, 3]))
            )
        );
    }

    #[test]
    fn retains_nonpreferred_observations_for_exact_pin_matching() {
        let keys = observed_keys("host ssh-rsa BAUG\nhost ssh-ed25519 AQID\n").unwrap();
        let rsa = format!(
            "SHA256:{}",
            STANDARD_NO_PAD.encode(Sha256::digest([4, 5, 6]))
        );
        let other = format!(
            "SHA256:{}",
            STANDARD_NO_PAD.encode(Sha256::digest([7, 8, 9]))
        );
        assert_eq!(keys[0].0, "ssh-ed25519");
        assert!(keys.iter().any(|(_, fingerprint)| fingerprint == &rsa));
        assert!(!keys.iter().any(|(_, fingerprint)| fingerprint == &other));
        assert!(observed_keys("host ssh-rsa invalid!\n").is_err());
    }

    #[test]
    fn rejects_executable_configuration_and_untrusted_arguments() {
        for config in [
            "Match exec \"touch /tmp/x\"",
            "Include other",
            "ProxyCommand evil",
            "ProxyJump host",
            "HostName good
Match final",
            "Port 0",
            "HostName x;evil",
        ] {
            assert!(safe_config(config).is_err());
        }
        for record in [
            json!({"target":"-oProxyCommand=evil"}),
            json!({"target":"user@-host"}),
            json!({"target":"host;evil"}),
            json!({"target":"host","port":0}),
        ] {
            assert!(target(&record).is_err());
        }
        assert!(
            resolved_target(
                "hostname -oProxyCommand=evil
port 22"
            )
            .is_err()
        );
    }
}
