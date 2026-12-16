//! Read the raw user and machine PATH values from the Windows registry.
//!
//! Environment expansion, merging with the process PATH, and caching remain
//! policy decisions in the TypeScript launcher. This module only reads the
//! two registry values using the native API.

use serde_json::{Value, json};

/// Return the raw per-user and machine PATH values, or `null` where a value
/// is absent or cannot be read. On other platforms both values are null.
pub fn read_paths() -> Value {
    #[cfg(windows)]
    {
        json!({
            "userPath": read_path(windows::Win32::System::Registry::HKEY_CURRENT_USER, "Environment"),
            "machinePath": read_path(windows::Win32::System::Registry::HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
        })
    }
    #[cfg(not(windows))]
    {
        json!({"userPath": null, "machinePath": null})
    }
}

#[cfg(windows)]
fn read_path(root: windows::Win32::System::Registry::HKEY, subkey: &str) -> Option<String> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        KEY_READ, REG_VALUE_TYPE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegCloseKey, RegGetValueW,
        RegOpenKeyExW,
    };
    use windows::core::PCWSTR;

    const MAX_VALUE_BYTES: u32 = 1024 * 1024;
    let subkey: Vec<u16> = subkey.encode_utf16().chain(Some(0)).collect();
    let name: Vec<u16> = "Path".encode_utf16().chain(Some(0)).collect();
    let mut key = windows::Win32::System::Registry::HKEY::default();
    // SAFETY: `subkey` is NUL-terminated UTF-16 and `key` is writable.
    let status = unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), None, KEY_READ, &mut key) };
    if status != ERROR_SUCCESS {
        return None;
    }
    struct KeyGuard(windows::Win32::System::Registry::HKEY);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            // SAFETY: this guard uniquely owns a successfully opened key.
            let _ = unsafe { RegCloseKey(self.0) };
        }
    }
    let _guard = KeyGuard(key);

    let flags =
        RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | windows::Win32::System::Registry::RRF_NOEXPAND;
    let mut value_type = REG_VALUE_TYPE(0);
    let mut byte_count = 0u32;
    // SAFETY: the key/name are valid and this call only queries the size.
    let status = unsafe {
        RegGetValueW(
            key,
            PCWSTR::null(),
            PCWSTR(name.as_ptr()),
            flags,
            Some(&mut value_type),
            None,
            Some(&mut byte_count),
        )
    };
    if status != ERROR_SUCCESS
        || !(2..=MAX_VALUE_BYTES).contains(&byte_count)
        || !byte_count.is_multiple_of(2)
    {
        return None;
    }
    let mut value = vec![0u16; (byte_count / 2) as usize];
    // SAFETY: the allocated buffer has exactly the reported UTF-16 capacity.
    let status = unsafe {
        RegGetValueW(
            key,
            PCWSTR::null(),
            PCWSTR(name.as_ptr()),
            flags,
            Some(&mut value_type),
            Some(value.as_mut_ptr().cast()),
            Some(&mut byte_count),
        )
    };
    if status != ERROR_SUCCESS
        || byte_count as usize > value.len() * 2
        || !byte_count.is_multiple_of(2)
    {
        return None;
    }
    decode_path_value(&value[..byte_count as usize / 2])
}

#[cfg(windows)]
fn decode_path_value(value: &[u16]) -> Option<String> {
    let end = value
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(value.len());
    String::from_utf16(&value[..end]).ok()
}

/// Write one bounded JSON line for the internal synchronous PATH probe.
pub fn serve_stdio() -> std::io::Result<()> {
    use std::io::Write;
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, &read_paths())?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}

#[cfg(all(test, windows))]
mod tests {
    use super::{decode_path_value, read_path};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ, REG_SZ,
        REG_VALUE_TYPE, RegCloseKey, RegOpenKeyExW, RegQueryValueExW,
    };
    use windows::core::PCWSTR;

    #[test]
    fn registry_expansion_placeholders_remain_raw_for_the_launcher() {
        let raw = "%PORACODE_PATH_TEST%\\Tools\\bin";
        let units = raw.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        assert_eq!(decode_path_value(&units).as_deref(), Some(raw));
    }

    fn independently_read_path(root: HKEY, subkey: &str) -> (u32, Option<String>) {
        const MAX_VALUE_BYTES: u32 = 1024 * 1024;
        let subkey: Vec<u16> = subkey.encode_utf16().chain(Some(0)).collect();
        let name: Vec<u16> = "Path".encode_utf16().chain(Some(0)).collect();
        let mut key = HKEY::default();
        // SAFETY: `subkey` is NUL-terminated UTF-16 and `key` is writable.
        if unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), None, KEY_READ, &mut key) }
            != ERROR_SUCCESS
        {
            return (0, None);
        }
        struct KeyGuard(HKEY);
        impl Drop for KeyGuard {
            fn drop(&mut self) {
                // SAFETY: this guard uniquely owns a successfully opened key.
                let _ = unsafe { RegCloseKey(self.0) };
            }
        }
        let _guard = KeyGuard(key);

        let mut value_type = REG_VALUE_TYPE(0);
        let mut byte_count = 0u32;
        // Use RegQueryValueExW independently of the production RegGetValueW
        // path. This API returns the stored bytes, including unexpanded
        // REG_EXPAND_SZ text.
        let status = unsafe {
            RegQueryValueExW(
                key,
                PCWSTR(name.as_ptr()),
                None,
                Some(&mut value_type),
                None,
                Some(&mut byte_count),
            )
        };
        if status != ERROR_SUCCESS
            || !(2..=MAX_VALUE_BYTES).contains(&byte_count)
            || !byte_count.is_multiple_of(2)
        {
            return (value_type.0, None);
        }
        let mut bytes = vec![0u8; byte_count as usize];
        let status = unsafe {
            RegQueryValueExW(
                key,
                PCWSTR(name.as_ptr()),
                None,
                Some(&mut value_type),
                Some(bytes.as_mut_ptr()),
                Some(&mut byte_count),
            )
        };
        if status != ERROR_SUCCESS
            || byte_count as usize > bytes.len()
            || !byte_count.is_multiple_of(2)
        {
            return (value_type.0, None);
        }
        let units = bytes[..byte_count as usize]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| u16::from_le_bytes(pair));
        let units: Vec<u16> = units.collect();
        let end = units
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(units.len());
        (value_type.0, String::from_utf16(&units[..end]).ok())
    }

    #[test]
    fn user_and_machine_paths_match_raw_registry_values_without_expansion() {
        let locations = [
            (HKEY_CURRENT_USER, "Environment"),
            (
                HKEY_LOCAL_MACHINE,
                "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
            ),
        ];
        for (root, subkey) in locations {
            let (kind, raw) = independently_read_path(root, subkey);
            let expected = if kind == REG_SZ.0 || kind == REG_EXPAND_SZ.0 {
                raw
            } else {
                None
            };
            let actual = read_path(root, subkey);
            // Do not print registry values: user PATH may contain private
            // locations or credentials embedded in custom tool paths.
            assert!(
                actual == expected,
                "registry PATH read differs from raw value"
            );
            if kind == REG_EXPAND_SZ.0
                && expected.as_deref().is_some_and(|value| value.contains('%'))
            {
                assert!(
                    actual == expected,
                    "REG_EXPAND_SZ was unexpectedly expanded"
                );
            }
        }
    }
}
