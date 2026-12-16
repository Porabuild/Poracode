//! Bounded native ACP `fs/read_text_file` implementation.
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    io::{self, Read},
    path::Path,
};

const READ_BUFFER_BYTES: usize = 8 * 1024;
// Leave headroom for the managed-host reply envelope and request metadata.
const MAX_RESPONSE_JSON_BYTES: usize = 16 * 1024 * 1024 - 64 * 1024;
const RESPONSE_CONTENT_OVERHEAD_BYTES: usize = br#"{"content":""}"#.len();

/// Read an already-authorized absolute path, retaining ACP's line slicing and
/// Node UTF-8 replacement behavior while keeping its JSON reply below 16 MiB.
pub(super) fn read(path: &str, line: Option<u64>, limit: Option<u64>) -> Result<Value, String> {
    match read_content(path, line, limit) {
        Ok(content) => Ok(json!({ "content": content })),
        Err(error) => Ok(json!({ "code": fs_error_code(&error) })),
    }
}

fn read_content(path: &str, line: Option<u64>, limit: Option<u64>) -> io::Result<String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "ACP read path must be absolute",
        ));
    }

    // Reject directories and special files before opening. O_NONBLOCK closes
    // the metadata/open race for FIFOs without risking a blocking open.
    let metadata = path.metadata()?;
    if !metadata.is_file() {
        return Err(non_regular_error(&metadata));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC);
    }
    let mut file = options.open(path)?;
    let opened_metadata = file.metadata()?;
    if !opened_metadata.is_file() {
        return Err(non_regular_error(&opened_metadata));
    }

    let sliced = line.is_some() || limit.is_some();
    let start_line = line.unwrap_or(1).max(1);
    let max_lines = limit;
    let mut collector = TextCollector::new(!sliced, start_line, max_lines);
    if max_lines == Some(0) {
        return Ok(String::new());
    }

    let mut decoder = Utf8StreamDecoder::default();
    let mut buffer = [0_u8; READ_BUFFER_BYTES];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            collector.push_text(&decoder.push(&[], true))?;
            collector.finish()?;
            return Ok(collector.content);
        }
        collector.push_text(&decoder.push(&buffer[..count], false))?;
        if collector.limit_reached() {
            return Ok(collector.content);
        }
    }
}

struct TextCollector {
    raw: bool,
    start_line: u64,
    max_lines: Option<u64>,
    line_number: u64,
    line_buffer: String,
    line_buffer_escaped_bytes: usize,
    content: String,
    selected_lines: u64,
    escaped_content_bytes: usize,
}

impl TextCollector {
    fn new(raw: bool, start_line: u64, max_lines: Option<u64>) -> Self {
        Self {
            raw,
            start_line,
            max_lines,
            line_number: 1,
            line_buffer: String::new(),
            line_buffer_escaped_bytes: 0,
            content: String::new(),
            selected_lines: 0,
            escaped_content_bytes: 0,
        }
    }

    fn push_text(&mut self, text: &str) -> io::Result<()> {
        for character in text.chars() {
            if self.limit_reached() {
                break;
            }
            self.push(character)?;
        }
        Ok(())
    }

    fn push(&mut self, character: char) -> io::Result<()> {
        if self.raw {
            return self.append_character(character);
        }
        if character == '\n' {
            if self.line_number >= self.start_line {
                if self.line_buffer.ends_with('\r') {
                    self.line_buffer.pop();
                    self.line_buffer_escaped_bytes -= json_escaped_character_len('\r');
                }
                self.append_line()?;
            }
            self.line_buffer.clear();
            self.line_number = self.line_number.saturating_add(1);
            return Ok(());
        }
        if self.line_number >= self.start_line {
            let encoded_bytes = json_escaped_character_len(character);
            if RESPONSE_CONTENT_OVERHEAD_BYTES
                + self.escaped_content_bytes
                + self.line_buffer_escaped_bytes
                + encoded_bytes
                > MAX_RESPONSE_JSON_BYTES
            {
                return Err(file_too_large_error());
            }
            self.line_buffer.push(character);
            self.line_buffer_escaped_bytes += encoded_bytes;
        }
        Ok(())
    }

    fn finish(&mut self) -> io::Result<()> {
        if !self.raw && self.line_number >= self.start_line && !self.limit_reached() {
            self.append_line()?;
        }
        Ok(())
    }

    fn append_line(&mut self) -> io::Result<()> {
        if self.selected_lines > 0 {
            self.append_character('\n')?;
        }
        for character in std::mem::take(&mut self.line_buffer).chars() {
            self.append_character(character)?;
        }
        self.line_buffer_escaped_bytes = 0;
        self.selected_lines = self.selected_lines.saturating_add(1);
        Ok(())
    }

    fn append_character(&mut self, character: char) -> io::Result<()> {
        let encoded_bytes = json_escaped_character_len(character);
        if RESPONSE_CONTENT_OVERHEAD_BYTES + self.escaped_content_bytes + encoded_bytes
            > MAX_RESPONSE_JSON_BYTES
        {
            return Err(file_too_large_error());
        }
        self.content.push(character);
        self.escaped_content_bytes += encoded_bytes;
        Ok(())
    }

    fn limit_reached(&self) -> bool {
        self.max_lines
            .is_some_and(|maximum| self.selected_lines >= maximum)
    }
}

fn json_escaped_character_len(character: char) -> usize {
    match character {
        '"' | '\\' | '\u{08}' | '\u{0c}' | '\n' | '\r' | '\t' => 2,
        '\u{00}'..='\u{1f}' => 6,
        _ => character.len_utf8(),
    }
}

#[derive(Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn push(&mut self, bytes: &[u8], end_of_stream: bool) -> String {
        let mut input = std::mem::take(&mut self.pending);
        input.extend_from_slice(bytes);
        let mut decoded = String::new();
        let mut offset = 0;
        while offset < input.len() {
            match std::str::from_utf8(&input[offset..]) {
                Ok(valid) => {
                    decoded.push_str(valid);
                    break;
                }
                Err(error) => {
                    let valid_end = offset + error.valid_up_to();
                    if let Ok(valid) = std::str::from_utf8(&input[offset..valid_end]) {
                        decoded.push_str(valid);
                    }
                    offset = valid_end;
                    if let Some(error_len) = error.error_len() {
                        decoded.push('\u{fffd}');
                        offset += error_len;
                    } else if end_of_stream {
                        decoded.push('\u{fffd}');
                        offset = input.len();
                    } else {
                        self.pending.extend_from_slice(&input[offset..]);
                        break;
                    }
                }
            }
        }
        decoded
    }
}

fn non_regular_error(metadata: &std::fs::Metadata) -> io::Error {
    if metadata.is_dir() {
        io::Error::new(io::ErrorKind::IsADirectory, "ACP read path is a directory")
    } else {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "ACP read path is not a regular file",
        )
    }
}

fn fs_error_code(error: &io::Error) -> &'static str {
    #[cfg(unix)]
    if let Some(code) = error.raw_os_error() {
        return match code {
            libc::ENOENT => "ENOENT",
            libc::EACCES | libc::EPERM => "EACCES",
            libc::EISDIR => "EISDIR",
            libc::ENOTDIR => "ENOTDIR",
            libc::EFBIG => "EFBIG",
            libc::EINVAL => "EINVAL",
            libc::ELOOP => "ELOOP",
            libc::ENAMETOOLONG => "ENAMETOOLONG",
            _ => "EIO",
        };
    }
    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::IsADirectory => "EISDIR",
        io::ErrorKind::NotADirectory => "ENOTDIR",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::FileTooLarge => "EFBIG",
        _ => "EIO",
    }
}

fn file_too_large_error() -> io::Error {
    io::Error::new(
        io::ErrorKind::FileTooLarge,
        "ACP text read exceeds the response size limit",
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn write_fixture(contents: &[u8]) -> (tempfile::TempDir, String) {
        let directory = tempdir().expect("create temp directory");
        let path = directory.path().join("input.txt");
        fs::write(&path, contents).expect("write fixture");
        (directory, path.to_string_lossy().into_owned())
    }

    #[test]
    fn preserves_raw_crlf_when_no_slice_is_requested() {
        let (_directory, path) = write_fixture(b"one\r\ntwo\r\n");
        assert_eq!(
            read(&path, None, None).expect("read raw content"),
            json!({ "content": "one\r\ntwo\r\n" })
        );
    }

    #[test]
    fn decodes_utf8_scalars_split_across_read_chunks() {
        let mut contents = vec![b'a'; READ_BUFFER_BYTES - 1];
        contents.extend_from_slice("🌊".as_bytes());
        let (_directory, path) = write_fixture(&contents);
        let mut expected = "a".repeat(READ_BUFFER_BYTES - 1);
        expected.push('🌊');
        assert_eq!(
            read(&path, None, None).expect("read split scalar"),
            json!({ "content": expected })
        );
    }

    #[test]
    fn slices_lines_like_the_acp_text_reader() {
        let (_directory, path) = write_fixture(b"skip\r\nkeep\r\nbare\r\nend\r");
        assert_eq!(
            read(&path, Some(2), Some(2)).expect("read selected lines"),
            json!({ "content": "keep\nbare" })
        );
        assert_eq!(
            read(&path, Some(3), None).expect("read remaining lines"),
            json!({ "content": "bare\nend\r" })
        );
        assert_eq!(
            read(&path, Some(1), Some(0)).expect("read zero lines"),
            json!({ "content": "" })
        );
    }

    #[test]
    fn maps_missing_paths_and_directories_to_node_style_codes() {
        let directory = tempdir().expect("create temp directory");
        let missing = directory.path().join("missing.txt");
        assert_eq!(
            read(missing.to_str().expect("utf8 path"), None, None).expect("missing result"),
            json!({ "code": "ENOENT" })
        );
        assert_eq!(
            read(directory.path().to_str().expect("utf8 path"), None, None)
                .expect("directory result"),
            json!({ "code": "EISDIR" })
        );
    }

    #[test]
    fn refuses_relative_paths_and_caps_json_encoded_output() {
        assert_eq!(
            read("relative.txt", None, None).expect("invalid path result"),
            json!({ "code": "EINVAL" })
        );
        let (_directory, path) = write_fixture(&[0x01; 3 * 1024 * 1024]);
        assert_eq!(
            read(&path, None, None).expect("oversized result"),
            json!({ "code": "EFBIG" })
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_fifo_without_blocking() {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let directory = tempdir().expect("create temp directory");
        let fifo = directory.path().join("input.fifo");
        let c_path = CString::new(fifo.as_os_str().as_bytes()).expect("nul-free fixture path");
        // SAFETY: c_path is NUL-terminated and points to writable process memory.
        let status = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
        assert_eq!(status, 0, "create FIFO fixture");
        assert_eq!(
            read(fifo.to_str().expect("utf8 path"), None, None).expect("FIFO result"),
            json!({ "code": "EINVAL" })
        );
    }
}
