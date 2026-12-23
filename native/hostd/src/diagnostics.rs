//! The host's runtime log, `<root>/logs/server.log`: owner lifecycle lines and
//! every `eprintln!` diagnostic, size rotated and redacted.
//!
//! Logging is diagnostic, never load-bearing: a root that cannot be written
//! (read-only fixtures, a permission-restricted profile) leaves the owner
//! serving with logging disabled instead of failing startup.

use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{LazyLock, Mutex, PoisonError};

use regex::Regex;

pub const LOG_RELATIVE_PATH: &str = "logs/server.log";
pub const LOG_LEVEL_ENV: &str = "PORACODE_LOG_LEVEL";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl FromStr for Level {
    type Err = ();

    fn from_str(raw: &str) -> Result<Self, ()> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "debug" => Ok(Level::Debug),
            "info" => Ok(Level::Info),
            "warn" => Ok(Level::Warn),
            "error" => Ok(Level::Error),
            _ => Err(()),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct LogSettings {
    pub level: Level,
    /// Size at which the live file is rotated.
    pub max_bytes: u64,
    /// Rotated files kept, `server.log.1` being the newest.
    pub max_files: u32,
}

impl Default for LogSettings {
    fn default() -> Self {
        LogSettings {
            level: Level::Info,
            max_bytes: 10 * 1024 * 1024,
            max_files: 5,
        }
    }
}

struct LogFile {
    path: PathBuf,
    file: File,
    bytes: u64,
    settings: LogSettings,
}

impl LogFile {
    fn open(path: &Path, settings: LogSettings) -> std::io::Result<Self> {
        let file = open_file(path)?;
        let bytes = file.metadata()?.len();
        let mut log = LogFile {
            path: path.to_owned(),
            file,
            bytes,
            settings,
        };
        if log.bytes >= settings.max_bytes {
            log.rotate()?;
        }
        Ok(log)
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        let generation = |number: u32| {
            let mut path = self.path.clone().into_os_string();
            path.push(format!(".{number}"));
            PathBuf::from(path)
        };
        for number in (1..self.settings.max_files).rev() {
            let from = generation(number);
            if from.exists() {
                std::fs::rename(&from, generation(number + 1))?;
            }
        }
        std::fs::rename(&self.path, generation(1))?;
        self.file = open_file(&self.path)?;
        self.bytes = 0;
        Ok(())
    }

    fn write(&mut self, level: Level, message: &str) -> std::io::Result<()> {
        if level < self.settings.level {
            return Ok(());
        }
        let severity = if level >= Level::Warn { "ERROR " } else { "" };
        let line = format!(
            "{} [poracode-hostd] {severity}{}\n",
            jiff::Timestamp::now().strftime("%Y-%m-%dT%H:%M:%S%.3fZ"),
            redact(message).replace(['\r', '\n'], " "),
        );
        self.file.write_all(line.as_bytes())?;
        self.file.flush()?;
        self.bytes += line.len() as u64;
        if self.bytes >= self.settings.max_bytes {
            self.rotate()?;
        }
        Ok(())
    }
}

/// Open for appending, creating a private file. Links are refused so the log
/// cannot be pointed at another file.
fn open_file(path: &Path) -> std::io::Result<File> {
    use std::io::{Error, ErrorKind};

    let parent = path
        .parent()
        .ok_or_else(|| Error::from(ErrorKind::InvalidInput))?;
    match std::fs::create_dir(parent) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    #[cfg(unix)]
    let file = {
        use std::ffi::CString;
        use std::os::unix::{
            ffi::OsStrExt,
            fs::OpenOptionsExt,
            io::{AsRawFd, FromRawFd},
        };

        let directory = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(parent)?;
        let name = path
            .file_name()
            .ok_or_else(|| Error::from(ErrorKind::InvalidInput))?;
        let name =
            CString::new(name.as_bytes()).map_err(|_| Error::from(ErrorKind::InvalidInput))?;
        // SAFETY: the directory and NUL-terminated name remain live during openat.
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_WRONLY
                    | libc::O_APPEND
                    | libc::O_CREAT
                    | libc::O_NOFOLLOW
                    | libc::O_NONBLOCK
                    | libc::O_CLOEXEC,
                0o600,
            )
        };
        if fd < 0 {
            return Err(Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        unsafe { File::from_raw_fd(fd) }
    };
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };

        let directory = std::fs::OpenOptions::new()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
            .open(parent)?;
        let metadata = directory.metadata()?;
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(Error::from(ErrorKind::PermissionDenied));
        }
        std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)?
    };
    #[cfg(not(any(unix, windows)))]
    let file: File = return Err(Error::from(ErrorKind::Unsupported));
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(Error::from(ErrorKind::PermissionDenied));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(Error::from(ErrorKind::PermissionDenied));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
                GetFileInformationByHandle,
            },
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the live handle and info is writable.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(Error::other)?;
        if info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(Error::from(ErrorKind::PermissionDenied));
        }
    }
    let mut file = file;
    file.seek(SeekFrom::End(0))?;
    Ok(file)
}

/// Pairing links, tokens and key material never reach the file.
pub fn redact(message: &str) -> String {
    static RULES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        [
            (r"poracode://\S+", "poracode://[redacted]"),
            (r#"((?i:token)=)[^&\s"']+"#, "${1}[redacted]"),
            (r"lc_(?:pair|access|refresh)[A-Za-z0-9_-]+", "[redacted]"),
            (
                r#"((?i:authorization)["'=:\s]{1,6})[A-Za-z0-9._-]{16,}"#,
                "${1}[redacted]",
            ),
            (r"((?i:bearer)\s+)\S+", "${1}[redacted]"),
            (
                r#"(PORACODE_[A-Z_]*(?:KEY|SECRET)[=":\s]+)\S+"#,
                "${1}[redacted]",
            ),
            // Runs this long are key or token material, not prose.
            (r"[A-Za-z0-9+/_=-]{43,}", "[redacted]"),
        ]
        .into_iter()
        .filter_map(|(pattern, replacement)| Some((Regex::new(pattern).ok()?, replacement)))
        .collect()
    });
    RULES
        .iter()
        .fold(message.to_owned(), |text, (rule, replacement)| {
            rule.replace_all(&text, *replacement).into_owned()
        })
}

static SINK: Mutex<Option<LogFile>> = Mutex::new(None);

/// Start logging under `root`. Call only while holding the owner lease.
pub fn install(root: &Path, settings: LogSettings) {
    let log = LogFile::open(&root.join(LOG_RELATIVE_PATH), settings).ok();
    let installed = log.is_some();
    *SINK.lock().unwrap_or_else(PoisonError::into_inner) = log;
    static PANIC_HOOK: std::sync::Once = std::sync::Once::new();
    if installed {
        PANIC_HOOK.call_once(|| {
            let previous = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |panic| {
                // `try_lock`: the panic may have happened while writing.
                if let Ok(mut sink) = SINK.try_lock()
                    && let Some(log) = sink.as_mut()
                {
                    let _ = log.write(Level::Error, &panic.to_string());
                }
                previous(panic);
            }));
        });
    }
}

fn record(level: Level, message: &str) {
    let mut sink = SINK.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(log) = sink.as_mut()
        && log.write(level, message).is_err()
    {
        *sink = None;
        ::std::eprintln!("[poracode-hostd] log file disabled after a write failure");
    }
}

/// A lifecycle line.
pub fn info(message: &str) {
    record(Level::Info, message);
}

/// A failure: standard error as before, plus the log file, which is all a
/// detached or service-launched host keeps.
pub fn report(message: std::fmt::Arguments<'_>) {
    let message = message.to_string();
    record(Level::Error, &message);
    ::std::eprintln!("{message}");
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    fn small(max_bytes: u64) -> LogSettings {
        LogSettings {
            level: Level::Info,
            max_bytes,
            max_files: 2,
        }
    }

    #[test]
    fn the_log_appends_rotates_and_keeps_a_bounded_history() {
        let root = tempfile::tempdir().expect("root");
        let path = root.path().join(LOG_RELATIVE_PATH);
        let read = |name: &str| std::fs::read_to_string(root.path().join("logs").join(name));
        let mut log = LogFile::open(&path, small(1 << 20)).expect("open");
        log.write(Level::Info, "first").expect("write");
        drop(log);
        let mut log = LogFile::open(&path, small(1 << 20)).expect("reopen");
        log.write(Level::Error, "second\nline").expect("write");
        log.write(Level::Debug, "hidden").expect("write");
        let text = read("server.log").expect("read");
        assert!(text.contains("[poracode-hostd] first\n"), "{text}");
        assert!(text.contains("ERROR second line\n"), "{text}");
        assert!(!text.contains("hidden"), "{text}");
        drop(log);

        let mut log = LogFile::open(&path, small(1)).expect("oversized");
        assert!(read("server.log.1").expect("rotated").contains("first"));
        for message in ["third", "fourth"] {
            log.write(Level::Info, message).expect("write");
        }
        assert!(read("server.log.1").expect("newest").contains("fourth"));
        assert!(read("server.log.2").expect("older").contains("third"));
        assert!(read("server.log.3").is_err());
        assert!(read("server.log").expect("live").is_empty());
    }

    #[test]
    fn a_diagnostic_printed_anywhere_in_the_crate_reaches_the_log() {
        let root = tempfile::tempdir().expect("root");
        install(root.path(), LogSettings::default());
        eprintln!("relay link failed: token={}", "private-value");
        info("ready");
        let text = std::fs::read_to_string(root.path().join(LOG_RELATIVE_PATH)).expect("log");
        *SINK.lock().unwrap_or_else(PoisonError::into_inner) = None;
        assert!(
            text.contains("ERROR relay link failed: token=[redacted]"),
            "{text}"
        );
        assert!(text.contains("[poracode-hostd] ready"), "{text}");
    }

    #[test]
    fn credentials_are_redacted() {
        let key = "k".repeat(44);
        for (line, secret) in [
            ("open http://h/#token=abc123&fp=sha256:aa", "abc123"),
            ("pairing lc_pair_Zm9v failed", "lc_pair_Zm9v"),
            ("Authorization: Bearer short.jwt", "short.jwt"),
            ("authorization=0123456789abcdef0", "0123456789abcdef0"),
            ("PORACODE_REMOTE_RELAY_SECRET=hunter2", "hunter2"),
            ("link poracode://pair?x=1", "pair?x=1"),
            (&format!("key {key} end"), &key),
        ] {
            let cleaned = redact(line);
            assert!(!cleaned.contains(secret), "{cleaned}");
            assert!(cleaned.contains("[redacted]"), "{cleaned}");
        }
        assert_eq!(redact("relay closed: code 1006"), "relay closed: code 1006");
    }

    #[test]
    fn hard_links_are_refused_without_touching_the_target() {
        let root = tempfile::tempdir().expect("root");
        let target = root.path().join("target");
        std::fs::write(&target, "keep").expect("target");
        let path = root.path().join(LOG_RELATIVE_PATH);
        std::fs::create_dir(path.parent().expect("parent")).expect("logs");
        std::fs::hard_link(&target, &path).expect("link");
        assert!(LogFile::open(&path, small(1)).is_err());
        assert_eq!(std::fs::read(&target).expect("read"), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_directories_and_files_are_refused() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().expect("root");
        let outside = root.path().join("outside");
        std::fs::create_dir(&outside).expect("outside");
        let target = outside.join("target");
        std::fs::write(&target, "keep").expect("target");
        let logs = root.path().join("logs");
        symlink(&outside, &logs).expect("directory link");
        assert!(LogFile::open(&logs.join("target"), small(1)).is_err());
        std::fs::remove_file(&logs).expect("remove directory link");
        std::fs::create_dir(&logs).expect("logs");
        symlink(&target, logs.join("server.log")).expect("file link");
        assert!(LogFile::open(&logs.join("server.log"), small(1)).is_err());
        assert_eq!(std::fs::read(&target).expect("read"), b"keep");
    }
}
