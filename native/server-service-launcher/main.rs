#![cfg_attr(windows, windows_subsystem = "windows")]

const HELPER_VERSION: &str = "1.0.0";

#[cfg(windows)]
mod launcher {
    use sha2::{Digest, Sha256};
    use std::ffi::OsString;
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Read, Write};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
        GetFileInformationByHandle,
    };

    const CREATE_NO_WINDOW: u32 = 0x08000000;

    fn invalid() -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unsupported service launcher selection",
        )
    }

    fn absolute(value: &OsString) -> io::Result<PathBuf> {
        let path = PathBuf::from(value);
        let text = value.to_str().ok_or_else(invalid)?;
        if !path.is_absolute() || text.chars().any(char::is_control) {
            return Err(invalid());
        }
        Ok(path)
    }

    fn regular(path: &Path) -> io::Result<()> {
        let stat = fs::symlink_metadata(path)?;
        if !stat.is_file() || stat.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid());
        }
        Ok(())
    }

    fn single_file(file: &File) -> io::Result<()> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the live handle and info is writable for this call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.nNumberOfLinks != 1
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || !file.metadata()?.is_file()
        {
            return Err(invalid());
        }
        Ok(())
    }

    fn hold_directory(path: &Path) -> io::Result<File> {
        let directory = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let metadata = directory.metadata()?;
        if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid());
        }
        Ok(directory)
    }

    fn pin(path: &Path, expected: &OsString) -> io::Result<File> {
        let expected = expected.to_str().ok_or_else(invalid)?;
        if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let mut file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        single_file(&file)?;
        if fs::canonicalize(path)? != path {
            return Err(invalid());
        }
        let mut hash = Sha256::new();
        let mut buffer = vec![0; 128 * 1024];
        loop {
            let count = file.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            hash.update(&buffer[..count]);
        }
        if !hex::encode(hash.finalize()).eq_ignore_ascii_case(expected) {
            return Err(invalid());
        }
        Ok(file)
    }

    fn startup_log(prefix: &Path) -> io::Result<File> {
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(prefix.join("service-startup.log"))?;
        single_file(&file)?;
        Ok(file)
    }

    pub fn run() -> io::Result<i32> {
        let args = std::env::args_os().skip(1).collect::<Vec<_>>();
        if args.len() != 6 && args.len() != 10 {
            return Err(invalid());
        }
        let nonce = args[1].to_str().ok_or_else(invalid)?;
        if nonce.len() != 48 || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let (version, prefix, profile) = match args[0].to_str() {
            Some("--run-v1") if args.len() == 6 => ("v1", absolute(&args[3])?, absolute(&args[4])?),
            Some("--run-native-v2") if args.len() == 10 => {
                ("v2", absolute(&args[2])?, absolute(&args[3])?)
            }
            _ => return Err(invalid()),
        };
        let physical_prefix = fs::canonicalize(&prefix)?;
        let executable = fs::canonicalize(std::env::current_exe()?)?;
        if executable != physical_prefix.join(format!("service-launcher-{version}.exe")) {
            return Err(invalid());
        }
        let release = fs::canonicalize(physical_prefix.join("current"))?;
        if release.parent() != Some(physical_prefix.join("releases").as_path()) {
            return Err(invalid());
        }

        let mut command;
        // Deny writes and deletion of the verified images until the child exits.
        let mut guards = Vec::new();
        if version == "v2" {
            let root = absolute(&args[9])?;
            let target = match std::env::consts::ARCH {
                "x86_64" => "win32-x64",
                "aarch64" => "win32-arm64",
                _ => return Err(invalid()),
            };
            // An open image alone cannot prevent an ancestor directory swap.
            let resources = release.join("resources");
            let cli = release.join("bin").join("poracode.exe");
            guards.extend([
                hold_directory(&physical_prefix)?,
                hold_directory(&physical_prefix.join("releases"))?,
                hold_directory(&release)?,
                hold_directory(&release.join("bin"))?,
                hold_directory(&resources)?,
                hold_directory(&resources.join("wsl-helpers"))?,
                pin(&cli, &args[4])?,
            ]);
            command = Command::new(cli);
            command.env_clear();
            // The archive uses a versioned execd filename. Explicit paths also
            // prevent the CLI from discovering a different helper above the release.
            for (resource, binary, key, digest) in [
                (
                    resources.join("hostd"),
                    "poracode-hostd.exe",
                    "PORACODE_HOSTD_BIN",
                    &args[5],
                ),
                (
                    resources.join("hostdb-writer"),
                    "poracode-hostdb-writer.exe",
                    "PORACODE_HOSTDB_WRITER_BIN",
                    &args[6],
                ),
                (
                    resources.join("execd"),
                    "execd-v1.exe",
                    "PORACODE_EXECD_BIN",
                    &args[7],
                ),
                (
                    resources.join("wsl-helpers").join("mcp-relay"),
                    "poracode-mcp-relay.exe",
                    "PORACODE_MCP_RELAY_BIN",
                    &args[8],
                ),
            ] {
                let directory = resource.join(target);
                let image = directory.join(binary);
                guards.push(hold_directory(&resource)?);
                guards.push(hold_directory(&directory)?);
                guards.push(pin(&image, digest)?);
                // The installed upgrade journal stores ordinary drive and UNC paths.
                let path = image.to_str().ok_or_else(invalid)?;
                let helper = if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
                    format!(r"\\{unc}")
                } else {
                    path.strip_prefix(r"\\?\").unwrap_or(path).to_owned()
                };
                command.env(key, helper);
            }

            for key in [
                "SystemRoot",
                "SystemDrive",
                "ComSpec",
                "TEMP",
                "TMP",
                "USERPROFILE",
                "APPDATA",
                "LOCALAPPDATA",
                "ProgramData",
                "ProgramFiles",
                "ProgramFiles(x86)",
                "USERNAME",
                "USERDOMAIN",
                "HOMEDRIVE",
                "HOMEPATH",
                "PATH",
                "PATHEXT",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
            // The v2 scheduled task pins exactly the Rust images above.
            // A settings change cannot substitute an unpinned service binary.
            command
                .env("PORACODE_PINNED_SERVICE_V2", "1")
                .env("PORACODE_BASE_DIR", &profile)
                .arg("serve")
                .arg("--root")
                .arg(root)
                .stdout(Stdio::null())
                .stderr(Stdio::null());
        } else {
            let node = absolute(&args[2])?;
            if !node
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("node.exe"))
            {
                return Err(invalid());
            }
            regular(&node)?;
            let entry = release.join("lib").join("server.cjs");
            regular(&entry)?;
            if fs::canonicalize(&entry)? != entry {
                return Err(invalid());
            }
            command = Command::new(node);
            command
                .arg(entry)
                .arg("--base-dir")
                .arg(&profile)
                .arg("serve");
            if !args[5].is_empty() {
                let config = absolute(&args[5])?;
                regular(&config)?;
                command.arg("--config").arg(config);
            }
            for name in [
                "NODE_OPTIONS",
                "NODE_PATH",
                "ELECTRON_RUN_AS_NODE",
                "PORACODE_BASE_DIR",
                "PORACODE_APP_VERSION",
                "PORACODE_UPGRADE_STAGING",
            ] {
                command.env_remove(name);
            }
        }

        let mut log = startup_log(&physical_prefix)?;
        if version == "v1" {
            command.stdout(log.try_clone()?).stderr(log.try_clone()?);
        }
        command
            .current_dir(&physical_prefix)
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);

        let mut child = command.spawn()?;
        // The prefix log is diagnostic output, never a PID lock or ownership grant.
        let recorded = writeln!(
            log,
            "[service-launcher-{version}] host started (pid {})",
            child.id()
        )
        .and_then(|()| log.flush());
        let status = child.wait()?;
        recorded?;
        let code = status.code().unwrap_or(1);
        writeln!(
            log,
            "[service-launcher-{version}] host joined (exit {})",
            code
        )?;
        log.flush()?;
        Ok(code)
    }
}

fn main() {
    if std::env::args_os().skip(1).collect::<Vec<_>>() == ["--version"] {
        println!("poracode-service-launcher {HELPER_VERSION}");
        return;
    }
    #[cfg(windows)]
    std::process::exit(launcher::run().unwrap_or(1));
    #[cfg(not(windows))]
    std::process::exit(64);
}
