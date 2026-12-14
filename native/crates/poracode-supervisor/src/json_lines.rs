use serde_json::Value;
use std::io::{self, BufRead};

pub(super) const MAX_JSON_LINE_BYTES: usize = 64 * 1024 * 1024 + 64 * 1024;

/// Read the next nonblank JSON line while keeping each client's public errors.
pub(super) fn read_message<E: From<io::Error>>(
    reader: &mut impl BufRead,
    closed: E,
    malformed: impl FnOnce(String, String) -> E,
) -> Result<Value, E> {
    read_message_with_limit(reader, MAX_JSON_LINE_BYTES, closed, malformed)
}

fn read_message_with_limit<E: From<io::Error>>(
    reader: &mut impl BufRead,
    max_line_bytes: usize,
    closed: E,
    malformed: impl FnOnce(String, String) -> E,
) -> Result<Value, E> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let eof = read_bounded_line(reader, &mut line, max_line_bytes)?;
        if eof && line.is_empty() {
            return Err(closed);
        }
        let text = std::str::from_utf8(&line)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return serde_json::from_str(trimmed)
                .map_err(|error| malformed(trimmed.to_owned(), error.to_string()));
        }
        if eof {
            return Err(closed);
        }
    }
}

fn read_bounded_line(
    reader: &mut impl BufRead,
    out: &mut Vec<u8>,
    max_line_bytes: usize,
) -> io::Result<bool> {
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(true);
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(available.len(), |index| index + 1);
        if out.len().saturating_add(take) > max_line_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "JSONL line exceeds size limit",
            ));
        }
        out.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() {
            return Ok(false);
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

    #[test]
    fn rejects_oversized_lines_without_allocating_unbounded_buffers() {
        assert_eq!(MAX_JSON_LINE_BYTES, 64 * 1024 * 1024 + 64 * 1024);
        let mut input = &b"{\"text\":\"0123456789abcdef\"}\n"[..];
        let result = read_message_with_limit(
            &mut input,
            16,
            AcpClientError::Closed,
            |line, message| AcpClientError::MalformedJson { line, message },
        );
        assert!(matches!(
            result,
            Err(AcpClientError::Io(error)) if error.kind() == io::ErrorKind::InvalidData
        ));
    }
}
