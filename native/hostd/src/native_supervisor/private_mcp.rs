use std::io::Write;
use std::path::{Path, PathBuf};

use uuid::Uuid;

pub(crate) struct PrivateMcpFile {
    #[cfg(not(unix))]
    directory: PathBuf,
    path: PathBuf,
    #[cfg(windows)]
    file: Option<std::fs::File>,
    #[cfg(unix)]
    _file: std::fs::File,
    #[cfg(unix)]
    directory: std::fs::File,
}

impl PrivateMcpFile {
    #[cfg(unix)]
    pub(crate) fn stage(contents: &[u8]) -> Result<Self, String> {
        Self::stage_unix(contents)
            .map_err(|_| "Cannot create private MCP configuration.".to_owned())
    }

    #[cfg(not(unix))]
    pub(crate) fn stage(contents: &[u8]) -> Result<Self, String> {
        let root = std::fs::canonicalize(std::env::temp_dir())
            .map_err(|_| "Cannot resolve private MCP directory.".to_owned())?;
        let directory = root.join(format!("poracode-mcp-{}", Uuid::new_v4()));
        #[cfg(windows)]
        crate::windows_file::create_owner_only_directory(&directory)
            .map_err(|_| "Cannot create private MCP directory.".to_owned())?;
        #[cfg(not(windows))]
        {
            let mut builder = std::fs::DirBuilder::new();
            builder
                .create(&directory)
                .map_err(|_| "Cannot create private MCP directory.".to_owned())?;
        }
        let config = Self {
            path: directory.join("mcp.json"),
            directory,
            #[cfg(windows)]
            file: None,
        };
        if config.path.to_str().is_none() {
            return Err("MCP configuration path is not representable.".to_owned());
        }
        #[cfg(windows)]
        let mut config = config;
        #[cfg(windows)]
        let mut file = crate::windows_file::create_owner_only_delete_on_close_file(&config.path)
            .map_err(|_| "Cannot create private MCP configuration.".to_owned())?;
        #[cfg(not(windows))]
        let mut file = {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            options
                .open(&config.path)
                .map_err(|_| "Cannot open private MCP configuration.".to_owned())?
        };
        file.write_all(contents)
            .map_err(|_| "Cannot write private MCP configuration.".to_owned())?;
        #[cfg(windows)]
        {
            config.file = Some(file);
        }
        Ok(config)
    }

    #[cfg(unix)]
    fn stage_unix(contents: &[u8]) -> std::io::Result<Self> {
        use std::sync::Mutex;
        static CLEANUP: Mutex<Option<UnixCleanup>> = Mutex::new(None);
        let temp = std::fs::canonicalize(std::env::temp_dir())?;
        let root = Self::unix_root(&temp)?;
        {
            let mut cleanup = CLEANUP
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match cleanup.as_mut() {
                Some(cleanup) if cleanup.root == root => cleanup.advance(),
                _ => {
                    Self::clean_unix_root(&root);
                    *cleanup = Some(UnixCleanup {
                        root: root.clone(),
                        entries: None,
                        cooldown: 32,
                    });
                }
            }
        }
        Self::stage_unix_in(&root, contents)
    }

    #[cfg(unix)]
    fn unix_root(temp: &Path) -> std::io::Result<PathBuf> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        let parent = std::fs::metadata(temp)?;
        if (parent.uid() != uid && parent.uid() != 0)
            || (parent.mode() & 0o022 != 0 && parent.mode() & 0o1000 == 0)
        {
            return Err(std::io::Error::other("Unsafe temporary directory."));
        }
        let root = temp.join(format!("poracode-mcp-private-{uid}"));
        match std::fs::DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        Self::open_unix_root(&root)?;
        Ok(root)
    }

    #[cfg(unix)]
    fn open_unix_root(root: &Path) -> std::io::Result<std::fs::File> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        let directory = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(root)?;
        let metadata = directory.metadata()?;
        if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
            return Err(std::io::Error::other("Unsafe private MCP directory."));
        }
        Ok(directory)
    }

    #[cfg(unix)]
    fn open_unix_file(
        directory: &std::fs::File,
        name: &str,
        flags: libc::c_int,
    ) -> std::io::Result<std::fs::File> {
        use std::os::unix::io::{AsRawFd, FromRawFd};
        let name = std::ffi::CString::new(name).map_err(std::io::Error::other)?;
        // SAFETY: directory is a validated open directory and name is NUL terminated.
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        Ok(unsafe { std::fs::File::from_raw_fd(fd) })
    }

    #[cfg(unix)]
    fn unlink_unix_file(directory: &std::fs::File, name: &str) {
        use std::os::unix::io::AsRawFd;
        if let Ok(name) = std::ffi::CString::new(name) {
            // SAFETY: directory is live and name is a single generated or validated filename.
            unsafe { libc::unlinkat(directory.as_raw_fd(), name.as_ptr(), 0) };
        }
    }

    #[cfg(unix)]
    fn stage_unix_in(root: &Path, contents: &[u8]) -> std::io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let directory = Self::open_unix_root(root)?;
        let name = format!("{}.json", Uuid::new_v4());
        let path = root.join(&name);
        if path.to_str().is_none() {
            return Err(std::io::Error::other(
                "MCP configuration path is not representable.",
            ));
        }
        let mut file = Self::open_unix_file(
            &directory,
            &name,
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
        )?;
        file.try_lock().map_err(std::io::Error::other)?;
        let opened = file.metadata()?;
        let current = std::fs::symlink_metadata(&path)?;
        if opened.dev() != current.dev() || opened.ino() != current.ino() {
            return Err(std::io::Error::other("Private MCP file changed."));
        }
        if let Err(error) = file.write_all(contents) {
            Self::unlink_unix_file(&directory, &name);
            return Err(error);
        }
        Ok(Self {
            path,
            _file: file,
            directory,
        })
    }

    #[cfg(unix)]
    fn clean_unix_root(root: &Path) {
        let Ok(directory) = Self::open_unix_root(root) else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(root) else {
            return;
        };
        for entry in entries.flatten() {
            Self::clean_unix_entry(root, &directory, entry.file_name());
        }
    }

    #[cfg(unix)]
    fn clean_unix_entry(root: &Path, directory: &std::fs::File, name: std::ffi::OsString) {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        let Some(stem) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
            return;
        };
        if !Uuid::parse_str(stem).is_ok_and(|id| id.to_string() == stem) {
            return;
        }
        let Some(name) = name.to_str() else { return };
        let path = root.join(name);
        let Ok(file) = Self::open_unix_file(directory, name, libc::O_RDWR | libc::O_NONBLOCK)
        else {
            return;
        };
        let Ok(metadata) = file.metadata() else {
            return;
        };
        if !metadata.is_file()
            || metadata.uid() != uid
            || metadata.nlink() != 1
            || metadata.mode() & 0o077 != 0
            || file.try_lock().is_err()
        {
            return;
        }
        if std::fs::symlink_metadata(&path)
            .is_ok_and(|current| current.dev() == metadata.dev() && current.ino() == metadata.ino())
        {
            Self::unlink_unix_file(directory, name);
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(unix)]
struct UnixCleanup {
    root: PathBuf,
    entries: Option<std::fs::ReadDir>,
    cooldown: u8,
}

#[cfg(unix)]
impl UnixCleanup {
    fn advance(&mut self) {
        if self.cooldown > 0 {
            self.cooldown -= 1;
            return;
        }
        let Ok(directory) = PrivateMcpFile::open_unix_root(&self.root) else {
            return;
        };
        if self.entries.is_none() {
            self.entries = std::fs::read_dir(&self.root).ok();
        }
        let Some(entries) = self.entries.as_mut() else {
            self.cooldown = 32;
            return;
        };
        for _ in 0..32 {
            match entries.next() {
                Some(Ok(entry)) => {
                    PrivateMcpFile::clean_unix_entry(&self.root, &directory, entry.file_name());
                }
                Some(Err(_)) => {}
                None => {
                    self.entries = None;
                    self.cooldown = 32;
                    break;
                }
            }
        }
    }
}

impl Drop for PrivateMcpFile {
    fn drop(&mut self) {
        #[cfg(windows)]
        drop(self.file.take());
        #[cfg(unix)]
        if let Some(name) = self.path.file_name().and_then(|name| name.to_str()) {
            Self::unlink_unix_file(&self.directory, name);
        }
        #[cfg(not(unix))]
        let _ = std::fs::remove_file(&self.path);
        #[cfg(not(unix))]
        let _ = std::fs::remove_dir(&self.directory);
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::expect_used)]
mod unix_tests {
    use super::*;

    #[test]
    fn staging_rejects_replaced_root() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().expect("temporary root");
        let root = PrivateMcpFile::unix_root(temp.path()).expect("private root");
        std::fs::remove_dir(&root).expect("remove empty root");
        let replacement = temp.path().join("replacement");
        std::fs::create_dir(&replacement).expect("replacement directory");
        symlink(&replacement, &root).expect("replace with symlink");
        assert!(PrivateMcpFile::unix_root(temp.path()).is_err());
        assert!(PrivateMcpFile::stage_unix_in(&root, b"synthetic").is_err());
        assert_eq!(
            std::fs::read_dir(replacement).expect("replacement").count(),
            0
        );
    }

    #[test]
    fn cleanup_retires_crashed_peer_without_removing_live_peer() {
        use std::io::{BufRead, Read, Write};
        use std::process::{Command, Stdio};

        const BASE: &str = "PORACODE_TEST_MCP_CRASH_BASE";
        const ROLE: &str = "PORACODE_TEST_MCP_CRASH_ROLE";
        if let Some(base) = std::env::var_os(BASE) {
            let base = PathBuf::from(base);
            let role = std::env::var(ROLE).expect("role");
            if role != "coordinator" {
                let config = PrivateMcpFile::stage(b"synthetic").expect("stage peer");
                std::fs::write(base.join(&role), config.path().to_str().expect("path"))
                    .expect("write marker");
                println!("\nPRIVATE_MCP_READY");
                std::io::stdout().flush().expect("flush readiness");
                std::io::stdin()
                    .read_exact(&mut [0])
                    .expect("wait for release");
                return;
            }

            // Start the coordinator before the peers so its initial sweep cannot see them.
            drop(PrivateMcpFile::stage(b"synthetic").expect("initialize cleanup"));
            let test = std::thread::current().name().expect("test name").to_owned();
            let spawn_peer = |role: &str| {
                let mut child = Command::new(std::env::current_exe().expect("test executable"))
                    .args(["--exact", &test, "--nocapture"])
                    .env(ROLE, role)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .expect("start peer");
                let mut output = std::io::BufReader::new(child.stdout.take().expect("stdout"));
                loop {
                    let mut line = String::new();
                    assert_ne!(output.read_line(&mut line).expect("read readiness"), 0);
                    if line.trim() == "PRIVATE_MCP_READY" {
                        break;
                    }
                }
                let path = PathBuf::from(std::fs::read_to_string(base.join(role)).expect("marker"));
                (child, path, output)
            };
            let (mut live, live_path, _live_output) = spawn_peer("live");
            let (mut crashed, crashed_path, _crashed_output) = spawn_peer("crashed");
            assert!(live_path.exists() && crashed_path.exists());
            crashed.kill().expect("kill abandoned peer");
            assert!(!crashed.wait().expect("wait for killed peer").success());
            for _ in 0..100 {
                drop(PrivateMcpFile::stage(b"synthetic").expect("stage after crash"));
                assert!(live_path.exists());
                if !crashed_path.exists() {
                    break;
                }
            }
            assert!(!crashed_path.exists(), "abandoned configuration remains");
            live.stdin
                .take()
                .expect("peer stdin")
                .write_all(b"x")
                .expect("release peer");
            assert!(live.wait().expect("wait for live peer").success());
            assert!(!live_path.exists());
            return;
        }

        let temp = tempfile::tempdir().expect("temporary root");
        let test = std::thread::current().name().expect("test name").to_owned();
        let result = Command::new(std::env::current_exe().expect("test executable"))
            .args(["--exact", &test, "--nocapture"])
            .env(BASE, temp.path())
            .env(ROLE, "coordinator")
            .env("TMPDIR", temp.path())
            .output()
            .expect("run coordinator");
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
    }

    #[test]
    fn cleanup_removes_more_than_256_stale_files_without_touching_live_or_unrelated() {
        use std::os::unix::fs::OpenOptionsExt;

        let temp = tempfile::tempdir().expect("temporary root");
        let root = PrivateMcpFile::unix_root(temp.path()).expect("private root");
        let live = PrivateMcpFile::stage_unix_in(&root, b"live").expect("stage live file");
        let unrelated = root.join("unrelated.json");
        std::fs::write(&unrelated, b"untouched").expect("write unrelated file");
        let mut stale = Vec::new();
        for _ in 0..300 {
            let path = root.join(format!("{}.json", Uuid::new_v4()));
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .expect("create stale file");
            stale.push(path);
        }

        PrivateMcpFile::clean_unix_root(&root);
        assert!(stale.iter().all(|path| !path.exists()));
        assert!(live.path().exists());
        assert_eq!(
            std::fs::read(unrelated).expect("read unrelated file"),
            b"untouched"
        );
    }

    #[test]
    fn cleanup_preserves_live_files_and_links() {
        use std::os::unix::fs::{OpenOptionsExt, symlink};

        let temp = tempfile::tempdir().expect("temporary root");
        let root = PrivateMcpFile::unix_root(temp.path()).expect("private root");
        let live = PrivateMcpFile::stage_unix_in(&root, b"live").expect("stage live file");
        let target = temp.path().join("target");
        std::fs::write(&target, b"untouched").expect("write target");
        let link = root.join(format!("{}.json", Uuid::new_v4()));
        symlink(&target, &link).expect("create symlink");
        let hard_link = root.join(format!("{}.json", Uuid::new_v4()));
        std::fs::hard_link(&target, &hard_link).expect("create hard link");
        let stale = root.join(format!("{}.json", Uuid::new_v4()));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&stale)
            .expect("create stale file");

        PrivateMcpFile::clean_unix_root(&root);
        assert!(live.path().exists());
        assert!(
            std::fs::symlink_metadata(link)
                .expect("symlink")
                .is_symlink()
        );
        assert!(hard_link.exists());
        assert_eq!(std::fs::read(target).expect("target"), b"untouched");
        assert!(!stale.exists());
    }

    #[test]
    fn cleanup_removes_file_after_process_exit_without_drop() {
        use std::io::{BufRead, Read, Write};
        use std::process::Stdio;

        const ROOT: &str = "PORACODE_TEST_PRIVATE_MCP_UNIX_ROOT";
        if let Some(root) = std::env::var_os(ROOT) {
            let config = PrivateMcpFile::stage_unix_in(Path::new(&root), b"synthetic")
                .expect("stage config");
            std::fs::write(
                Path::new(&root).join("marker"),
                config.path().to_str().expect("path"),
            )
            .expect("write marker");
            println!("\nPRIVATE_MCP_READY");
            std::io::stdout().flush().expect("flush readiness");
            std::io::stdin()
                .read_exact(&mut [0])
                .expect("wait for parent");
            std::process::exit(0);
        }

        let temp = tempfile::tempdir().expect("temporary root");
        let root = PrivateMcpFile::unix_root(temp.path()).expect("private root");
        let test = std::thread::current().name().expect("test name").to_owned();
        let mut child =
            std::process::Command::new(std::env::current_exe().expect("test executable"))
                .args(["--exact", &test, "--nocapture"])
                .env(ROOT, &root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("run child test");
        let mut output = std::io::BufReader::new(child.stdout.take().expect("child stdout"));
        loop {
            let mut line = String::new();
            assert_ne!(output.read_line(&mut line).expect("read child output"), 0);
            if line.trim() == "PRIVATE_MCP_READY" {
                break;
            }
        }
        let path =
            PathBuf::from(std::fs::read_to_string(root.join("marker")).expect("read marker"));
        assert!(path.starts_with(&root));
        assert!(path.exists());
        PrivateMcpFile::clean_unix_root(&root);
        assert!(path.exists());
        child
            .stdin
            .take()
            .expect("child stdin")
            .write_all(b"x")
            .expect("release child");
        assert!(child.wait().expect("wait for child").success());
        PrivateMcpFile::clean_unix_root(&root);
        assert!(!path.exists());
        assert!(root.join("marker").exists());
    }
}

#[cfg(all(test, windows))]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn windows_reader_can_open_staged_file_until_retired() {
        let config = PrivateMcpFile::stage(b"synthetic configuration").expect("stage config");
        let path = config.path().to_owned();
        let directory = config.directory.clone();
        assert_eq!(
            std::fs::read(&path).expect("read config"),
            b"synthetic configuration"
        );
        drop(config);
        assert!(!path.exists());
        assert!(!directory.exists());
    }

    #[test]
    fn windows_process_exit_removes_staged_file_without_drop() {
        const MARKER: &str = "PORACODE_TEST_PRIVATE_MCP_EXIT_MARKER";
        if let Some(marker) = std::env::var_os(MARKER) {
            let config = PrivateMcpFile::stage(b"synthetic configuration").expect("stage config");
            assert_eq!(
                std::fs::read(config.path()).expect("read config"),
                b"synthetic configuration"
            );
            std::fs::write(marker, config.path().to_str().expect("config path"))
                .expect("write marker");
            std::process::exit(0);
        }

        let root = tempfile::tempdir().expect("temporary root");
        let marker = root.path().join("marker");
        let test = std::thread::current().name().expect("test name").to_owned();
        let status = std::process::Command::new(std::env::current_exe().expect("test executable"))
            .args(["--exact", &test])
            .env(MARKER, &marker)
            .env("TMP", root.path())
            .env("TEMP", root.path())
            .status()
            .expect("run child test");
        assert!(status.success());
        let path = PathBuf::from(std::fs::read_to_string(marker).expect("read marker"));
        assert!(path.starts_with(std::fs::canonicalize(root.path()).expect("canonical root")));
        assert!(!path.exists());
    }
}
