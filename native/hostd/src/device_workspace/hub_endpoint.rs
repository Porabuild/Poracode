//! The readiness line of a device hub process.

/// The hub's loopback origin and token, once its line is complete.
pub(super) fn endpoint(output: &[u8]) -> Option<(String, String)> {
    let text = std::str::from_utf8(output).ok()?;
    let (_, rest) = text.split_once("Local:")?;
    let rest = rest.trim_start().strip_prefix("http://localhost:")?;
    let (port, rest) = rest.split_once("/?token=")?;
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port.parse().ok().filter(|port| *port != 0)?;
    let token = rest.get(..43)?;
    if !token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || !rest.get(43..)?.chars().next()?.is_whitespace()
    {
        return None;
    }
    Some((format!("http://127.0.0.1:{port}"), token.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::endpoint;

    #[test]
    fn readiness_requires_exact_loopback_and_complete_token() {
        let token = "a".repeat(43);
        assert!(
            endpoint(format!("Local: http://localhost:1234/?token={token}\n").as_bytes()).is_some()
        );
        assert!(endpoint(format!("Local: http://evil:1234/?token={token}\n").as_bytes()).is_none());
        assert!(
            endpoint(format!("Local: http://localhost:0/?token={token}\n").as_bytes()).is_none()
        );
        assert!(
            endpoint(format!("Local: http://localhost:1234/?token={token}").as_bytes()).is_none()
        );
    }
}
