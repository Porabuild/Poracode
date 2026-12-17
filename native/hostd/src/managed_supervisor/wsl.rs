//! Current-user WSL distro discovery. The registry read runs under the
//! managed host owner and never shells out to `reg.exe`.

#[cfg(windows)]
const MAX_WSL_OUTPUT_BYTES: u64 = 64 * 1024;
#[cfg(windows)]
const WSL_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
#[cfg(windows)]
const UNC_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

#[cfg(any(windows, test))]
const INTERNAL_DISTROS: [&str; 2] = ["docker-desktop", "docker-desktop-data"];

#[cfg(any(windows, test))]
fn normalize_names(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    names
        .into_iter()
        .filter_map(|name| {
            let name = name.trim().to_owned();
            let normalized = name.to_lowercase();
            if name.is_empty()
                || INTERNAL_DISTROS.contains(&normalized.as_str())
                || !seen.insert(normalized)
            {
                return None;
            }
            Some(name)
        })
        .take(256)
        .collect()
}

#[cfg(windows)]
pub(crate) fn list_distros() -> serde_json::Value {
    serde_json::json!(read_registry_names())
}

#[cfg(windows)]
pub(super) fn probe_host_access(distro: &str) -> serde_json::Value {
    const SCRIPT: &str = "if command -v wslinfo >/dev/null 2>&1; then wslinfo --networking-mode; else echo unknown; fi; ip route show default";
    if !is_safe_distro_name(distro) {
        return serde_json::Value::Null;
    }
    let system_root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("windir"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    let wsl = system_root.join(r"System32\wsl.exe");
    let mut command = std::process::Command::new(wsl);
    command.args(["-d", distro, "--", "sh", "-c", SCRIPT]);
    if let Some(output) = run_bounded_process(command, WSL_PROBE_TIMEOUT, MAX_WSL_OUTPUT_BYTES)
        && let result = parse_host_access(&String::from_utf8_lossy(&output))
        && !result.is_null()
    {
        return result;
    }
    read_resolv_conf_fallback(distro)
}

#[cfg(windows)]
fn read_resolv_conf_fallback(distro: &str) -> serde_json::Value {
    if !is_safe_distro_name(distro) {
        return serde_json::Value::Null;
    }
    let Ok(executable) = std::env::current_exe() else {
        return serde_json::Value::Null;
    };
    let mut command = std::process::Command::new(executable);
    command.args(["--internal-read-wsl-resolv-conf", distro]);
    let Some(bytes) = run_bounded_process(command, UNC_READ_TIMEOUT, MAX_WSL_OUTPUT_BYTES) else {
        return serde_json::Value::Null;
    };
    parse_resolv_conf_nameserver(&String::from_utf8_lossy(&bytes)).map_or(
        serde_json::Value::Null,
        |ip| serde_json::json!({"kind":"gateway", "ip":ip}),
    )
}

/// Private hostd entrypoint for the killable UNC read worker. The child
/// validates the distro again and derives the only allowed file path itself.
#[cfg(windows)]
pub fn internal_read_resolv_conf(distro: &str) -> Result<(), String> {
    use std::io::{Read, Write};

    if !is_safe_distro_name(distro) {
        return Err("invalid WSL distro name".into());
    }
    let path = format!(r"\\wsl.localhost\{distro}\etc\resolv.conf");
    let input = std::fs::File::open(path).map_err(|_| "could not read WSL resolv.conf")?;
    let mut contents = Vec::new();
    input
        .take(MAX_WSL_OUTPUT_BYTES + 1)
        .read_to_end(&mut contents)
        .map_err(|_| "could not read WSL resolv.conf")?;
    if contents.len() as u64 > MAX_WSL_OUTPUT_BYTES {
        return Err("WSL resolv.conf exceeds size limit".into());
    }
    std::io::stdout()
        .lock()
        .write_all(&contents)
        .map_err(|_| "could not return WSL resolv.conf".to_string())
}

#[cfg(windows)]
fn run_bounded_process(
    mut command: std::process::Command,
    timeout: std::time::Duration,
    output_limit: u64,
) -> Option<Vec<u8>> {
    use std::os::windows::process::CommandExt;
    use std::{io::Read, process::Stdio, thread, time::Instant};

    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command.spawn().ok()?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(output_limit + 1).read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(std::time::Duration::from_millis(20));
            }
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let bytes = reader.join().ok()?;
    status
        .filter(|status| status.success())
        .filter(|_| bytes.len() as u64 <= output_limit)
        .map(|_| bytes)
}

#[cfg(not(windows))]
pub(super) fn probe_host_access(_distro: &str) -> serde_json::Value {
    serde_json::Value::Null
}

pub(super) fn is_safe_distro_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && !name.starts_with('-')
        && name != "."
        && name != ".."
        && !name.chars().any(|character| {
            character.is_control()
                || matches!(
                    character,
                    '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
                )
        })
}

#[cfg(any(windows, test))]
fn parse_host_access(output: &str) -> serde_json::Value {
    let mut first_line = None;
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        first_line = Some(line.to_ascii_lowercase());
        break;
    }
    if first_line.as_deref() == Some("mirrored") {
        return serde_json::json!({"kind":"loopback"});
    }
    for line in output.lines() {
        let fields: Vec<_> = line.split_whitespace().collect();
        for window in fields.windows(3) {
            if window[0] == "default" && window[1] == "via" && valid_ipv4(window[2]) {
                return serde_json::json!({"kind":"gateway", "ip":window[2]});
            }
        }
    }
    serde_json::Value::Null
}

#[cfg(any(windows, test))]
fn valid_ipv4(value: &str) -> bool {
    let octets: Vec<_> = value.split('.').collect();
    octets.len() == 4
        && octets.iter().all(|part| {
            !part.is_empty()
                && part.len() <= 3
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && part.parse::<u16>().is_ok_and(|octet| octet <= 255)
        })
}

#[cfg(any(windows, test))]
fn parse_resolv_conf_nameserver(contents: &str) -> Option<String> {
    contents.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        let (Some("nameserver"), Some(address), None) =
            (fields.next(), fields.next(), fields.next())
        else {
            return None;
        };
        if matches!(address, "127.0.0.1" | "::1" | "10.255.255.254") {
            None
        } else {
            Some(address.to_owned())
        }
    })
}

#[cfg(not(windows))]
pub(crate) fn list_distros() -> serde_json::Value {
    serde_json::json!([])
}

#[cfg(windows)]
fn read_registry_names() -> Vec<String> {
    use windows::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, REG_VALUE_TYPE, RRF_RT_REG_SZ, RegCloseKey,
        RegEnumKeyExW, RegGetValueW, RegOpenKeyExW,
    };
    use windows::core::{PCWSTR, PWSTR};

    const PATH: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Lxss";
    let path: Vec<u16> = PATH.encode_utf16().chain(Some(0)).collect();
    let mut key = HKEY::default();
    // SAFETY: `path` is a valid NUL-terminated UTF-16 string and `key` points
    // to writable storage. The returned handle is closed by `KeyGuard`.
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(path.as_ptr()),
            None,
            KEY_READ,
            &mut key,
        )
    };
    if status != ERROR_SUCCESS {
        return Vec::new();
    }
    struct KeyGuard(HKEY);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            // SAFETY: this guard uniquely owns the successful registry handle.
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }
    let _guard = KeyGuard(key);

    let mut names = Vec::new();
    for index in 0..1024u32 {
        let mut subkey = [0u16; 512];
        let mut length = subkey.len() as u32;
        // SAFETY: `subkey` has writable capacity reported by `length`, and
        // the optional class/time pointers are intentionally unused.
        let status = unsafe {
            RegEnumKeyExW(
                key,
                index,
                Some(PWSTR(subkey.as_mut_ptr())),
                &mut length,
                None,
                None,
                None,
                None,
            )
        };
        if status == ERROR_NO_MORE_ITEMS {
            break;
        }
        if status != ERROR_SUCCESS || length as usize >= subkey.len() {
            continue;
        }
        let subkey = String::from_utf16_lossy(&subkey[..length as usize]);
        let value_path = format!("{PATH}\\{subkey}");
        let value_path: Vec<u16> = value_path.encode_utf16().chain(Some(0)).collect();
        let value_name: Vec<u16> = "DistributionName".encode_utf16().chain(Some(0)).collect();
        let mut value_type = REG_VALUE_TYPE(0);
        let mut bytes = 0u32;
        // SAFETY: all strings are valid NUL-terminated UTF-16 and the first
        // query only asks Windows for the required byte length.
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(value_path.as_ptr()),
                PCWSTR(value_name.as_ptr()),
                RRF_RT_REG_SZ,
                Some(&mut value_type),
                None,
                Some(&mut bytes),
            )
        };
        if status != ERROR_SUCCESS || !(2..=4096).contains(&bytes) {
            continue;
        }
        let mut value = vec![0u16; (bytes as usize).div_ceil(2)];
        // SAFETY: `value` is writable for `bytes` rounded up to UTF-16 units.
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(value_path.as_ptr()),
                PCWSTR(value_name.as_ptr()),
                RRF_RT_REG_SZ,
                Some(&mut value_type),
                Some(value.as_mut_ptr().cast()),
                Some(&mut bytes),
            )
        };
        if status == ERROR_SUCCESS {
            let end = value
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(value.len());
            names.push(String::from_utf16_lossy(&value[..end]));
        }
    }
    normalize_names(names)
}

#[cfg(test)]
mod tests {
    use super::{
        is_safe_distro_name, normalize_names, parse_host_access, parse_resolv_conf_nameserver,
    };

    #[test]
    fn filters_internal_empty_and_duplicate_distro_names() {
        assert_eq!(
            normalize_names([
                " Ubuntu ".to_owned(),
                "docker-desktop".to_owned(),
                "ubuntu".to_owned(),
                "".to_owned(),
                "Debian".to_owned(),
                "DOCKER-DESKTOP-DATA".to_owned(),
                "rancher-desktop".to_owned(),
                "podman-machine-project".to_owned(),
                "wsl-vpnkit".to_owned(),
            ]),
            [
                "Ubuntu",
                "Debian",
                "rancher-desktop",
                "podman-machine-project",
                "wsl-vpnkit"
            ]
        );
    }

    #[test]
    fn parses_mirrored_mode_before_the_default_route() {
        assert_eq!(
            parse_host_access("\r\n MIRRORED \r\ndefault via 172.20.144.1 dev eth0\r\n"),
            serde_json::json!({"kind":"loopback"})
        );
    }

    #[test]
    fn parses_only_valid_default_route_gateways() {
        assert_eq!(
            parse_host_access("nat\ndefault via 172.20.144.1 dev eth0\n"),
            serde_json::json!({"kind":"gateway", "ip":"172.20.144.1"})
        );
        assert_eq!(
            parse_host_access("unknown\ndefault via 999.20.1.1 dev eth0\n"),
            serde_json::Value::Null
        );
    }

    #[test]
    fn parses_resolv_conf_nameservers_without_dns_tunnel_or_loopback_addresses() {
        assert_eq!(
            parse_resolv_conf_nameserver(
                "# comment\r\n nameserver 10.255.255.254\r\nnameserver 127.0.0.1\nnameserver ::1\nnameserver 172.20.144.1\r\n"
            ),
            Some("172.20.144.1".to_owned())
        );
        assert_eq!(
            parse_resolv_conf_nameserver("nameserver 10.255.255.254\nnameserver ::1\n"),
            None
        );
    }

    #[test]
    fn validates_distro_as_a_single_safe_unc_path_segment() {
        assert!(is_safe_distro_name("Pōrā código"));
        assert!(is_safe_distro_name("Ubuntu 24.04"));
        for unsafe_name in ["", "-x", ".", "..", "a/b", "a\\b", "a:b", "bad\nname"] {
            assert!(!is_safe_distro_name(unsafe_name), "{unsafe_name:?}");
        }
        assert!(!is_safe_distro_name(&"x".repeat(257)));
    }
}
