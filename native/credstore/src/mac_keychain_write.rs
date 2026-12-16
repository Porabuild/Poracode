//! Direct macOS Keychain update-or-add for existing generic password items.
//!
//! This API is intentionally limited to writing one `(service, account)`
//! password. It never returns the secret or includes Security.framework error
//! details in an error value.

/// Secret-safe errors returned by the direct Keychain writer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenericError {
    /// Inputs cannot be represented by the previous argv-based API or the OS API.
    InvalidInput,
    /// Keychain access was denied, unavailable, or otherwise failed.
    Unavailable,
}

/// Update the existing generic-password item's data, or add the item if absent.
///
/// `security-framework` performs `SecItemAdd` first and, on duplicate, updates
/// only `kSecValueData`. This preserves the existing item's access policy and
/// avoids reading its secret merely to update it.
pub fn write_generic_password(
    service: &str,
    account: &str,
    password: &[u8],
) -> Result<(), GenericError> {
    if service.as_bytes().contains(&0)
        || account.as_bytes().contains(&0)
        || password.contains(&0)
        || service.len() > u32::MAX as usize
        || account.len() > u32::MAX as usize
        || password.len() > u32::MAX as usize
    {
        return Err(GenericError::InvalidInput);
    }

    #[cfg(target_os = "macos")]
    {
        security_framework::passwords::set_generic_password(service, account, password)
            .map_err(|_| GenericError::Unavailable)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, account, password);
        Err(GenericError::Unavailable)
    }
}

/// Only the provider and config-directory suffixes produced by the Claude adapter.
pub(super) fn valid_target(service: &str, account: &str) -> bool {
    !account.is_empty()
        && account
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'_' | b'-'))
        && [
            "Claude Code-credentials",
            "Claude Code-custom-oauth-credentials",
            "Claude Code-local-oauth-credentials",
        ]
        .iter()
        .any(|prefix| {
            service.strip_prefix(prefix).is_some_and(|tail| {
                tail.is_empty()
                    || tail.strip_prefix('-').is_some_and(|hash| {
                        hash.len() == 8
                            && hash
                                .bytes()
                                .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
                    })
            })
        })
}

#[cfg(test)]
mod tests {
    use super::valid_target;
    #[test]
    fn provider_target_is_scoped_without_accessing_keychain() {
        assert!(valid_target("Claude Code-credentials", "user.one"));
        assert!(valid_target(
            "Claude Code-custom-oauth-credentials-2ae133ab",
            "a-b"
        ));
        assert!(valid_target(
            "Claude Code-local-oauth-credentials",
            "name_2"
        ));
        assert!(!valid_target("Claude Code-credentials-other", "account"));
        assert!(!valid_target("Claude Code-credentials", ""));
        assert!(!valid_target("Claude Code-credentials", "name/path"));
        let response = crate::handle_op_line(
            r#"{"op":"write_generic_password","account":"tester","service":"unrelated","password":"synthetic-value"}"#,
        );
        assert!(response.contains(r#""ok":false"#));
        assert!(!response.contains("synthetic-value"));
    }
}
