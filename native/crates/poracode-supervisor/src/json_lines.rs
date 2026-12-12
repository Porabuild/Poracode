use serde_json::Value;
use std::io::{self, BufRead};

/// Read the next nonblank JSON line while keeping each client's public errors.
pub(super) fn read_message<E: From<io::Error>>(
    reader: &mut impl BufRead,
    closed: E,
    malformed: impl FnOnce(String, String) -> E,
) -> Result<Value, E> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(closed);
        }
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            return serde_json::from_str(trimmed)
                .map_err(|error| malformed(trimmed.to_owned(), error.to_string()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AcpClientError;

    #[test]
    fn reads_one_message_at_a_time_and_preserves_errors() {
        let mut input = &b" \r\n true\n  bad json \r\n42"[..];
        let mut next = || {
            read_message(&mut input, AcpClientError::Closed, |line, message| {
                AcpClientError::MalformedJson { line, message }
            })
        };
        assert_eq!(next().ok(), Some(Value::Bool(true)));
        assert!(
            matches!(next(), Err(AcpClientError::MalformedJson { line, message })
            if line == "bad json" && !message.is_empty())
        );
        assert_eq!(next().ok(), Some(Value::from(42)));
        assert!(matches!(next(), Err(AcpClientError::Closed)));
    }
}
