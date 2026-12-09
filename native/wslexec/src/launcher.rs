//! `--serve-v2`: the thin launcher that anchors one host connection.
//!
//! `wsl.exe` binds its relay session to this process, and this process is
//! therefore disposable. It owns no custody state: it connects to the
//! distro-local daemon unix socket, waking a detached daemon when none is
//! listening, and then bridges stdio <-> socket byte-transparently until
//! either side closes. Killing the launcher (or the whole `wsl.exe` session)
//! leaves the daemon and every execution alive for re-attachment.
//!
//! Startup races between concurrent launchers are serialized with an advisory
//! `flock` on the pidfile, then the socket is re-probed under the lock. A stale
//! socket left by a dead daemon fails connect with `ECONNREFUSED` and is
//! unlinked before the daemon is spawned.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read as _, Write as _};
use std::os::fd::{AsRawFd as _, IntoRawFd as _};
use std::os::unix::ffi::OsStrExt as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

const SPAWN_TIMEOUT: Duration = Duration::from_secs(8);
const SPAWN_POLL: Duration = Duration::from_millis(20);
/// Linux `sun_path` is 108 bytes including the trailing NUL.
const SUN_PATH_LIMIT: usize = 107;

fn home_dir() -> io::Result<PathBuf> {
    let home = std::env::var_os("HOME").ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "HOME is not set; the wslexec daemon socket lives under the distro user's home",
        )
    })?;
    Ok(PathBuf::from(home))
}

fn socket_dir() -> io::Result<PathBuf> {
    let home = home_dir()?;
    // DrvFs paths under /mnt do not support unix `bind` (EOPNOTSUPP) and are
    // not a persistent distro-local filesystem. Never place the socket there.
    if home.as_os_str().as_bytes().starts_with(b"/mnt/") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "wslexec continuity requires a distro-local HOME, not /mnt",
        ));
    }
    let dir = home.join(".poracode").join("wslexec");
    fs::create_dir_all(&dir)?;
    let mut permissions = fs::metadata(&dir)?.permissions();
    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o700);
    fs::set_permissions(&dir, permissions)?;
    Ok(dir)
}

pub fn socket_path() -> io::Result<PathBuf> {
    let path = socket_dir()?.join("daemon.sock");
    if path.as_os_str().as_bytes().len() > SUN_PATH_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "daemon socket path is too long for sun_path: {}",
                path.display()
            ),
        ));
    }
    Ok(path)
}

pub fn pidfile_path() -> io::Result<PathBuf> {
    Ok(socket_dir()?.join("daemon.pid"))
}

fn connect(path: &Path) -> Option<UnixStream> {
    match UnixStream::connect(path) {
        Ok(stream) => Some(stream),
        Err(error) => match error.raw_os_error() {
            Some(libc::ENOENT) | Some(libc::ECONNREFUSED) => None,
            _ => None,
        },
    }
}

fn lock_pidfile(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    loop {
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        if result == 0 {
            return Ok(file);
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EINTR) {
            return Err(error);
        }
    }
}

/// Double-fork a fully detached daemon: `setsid`, stdio to `/dev/null`, cwd
/// `/`. The intermediate child exits immediately; the grandchild execs the
/// daemon and is reparented away from this launcher.
fn spawn_daemon() -> io::Result<()> {
    let executable = std::env::current_exe()?;
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error());
    }
    if pid == 0 {
        // Child: become a session leader, then fork the real daemon so the
        // session leader exits and the daemon is not a session leader either.
        if unsafe { libc::setsid() } < 0 {
            unsafe { libc::_exit(1) };
        }
        let second = unsafe { libc::fork() };
        if second < 0 {
            unsafe { libc::_exit(1) };
        }
        if second > 0 {
            unsafe { libc::_exit(0) };
        }
        // Grandchild: detach from every inherited descriptor.
        let null = std::fs::File::options()
            .read(true)
            .write(true)
            .open("/dev/null");
        let Ok(null) = null else {
            unsafe { libc::_exit(1) };
        };
        let fd = null.into_raw_fd();
        unsafe {
            libc::dup2(fd, libc::STDIN_FILENO);
            libc::dup2(fd, libc::STDOUT_FILENO);
            libc::dup2(fd, libc::STDERR_FILENO);
            if fd > libc::STDERR_FILENO {
                libc::close(fd);
            }
        }
        let _ = std::env::set_current_dir("/");
        let error = std::process::Command::new(executable)
            .arg("--daemon-v2")
            .exec();
        let _ = error;
        unsafe { libc::_exit(1) };
    }
    // Reap the intermediate child so it never lingers as a zombie.
    let mut status: libc::c_int = 0;
    loop {
        let result = unsafe { libc::waitpid(pid, &mut status, 0) };
        if result == pid {
            break;
        }
        if result < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        break;
    }
    Ok(())
}

fn wait_ready(path: &Path) -> io::Result<UnixStream> {
    let deadline = Instant::now() + SPAWN_TIMEOUT;
    loop {
        if let Some(stream) = connect(path) {
            return Ok(stream);
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!(
                    "wslexec daemon did not listen on {} in time",
                    path.display()
                ),
            ));
        }
        thread::sleep(SPAWN_POLL);
    }
}

fn bridge(mut stream: UnixStream) -> io::Result<()> {
    let mut socket_writer = stream.try_clone()?;
    let stdin_thread = thread::Builder::new()
        .name("wslexec-launcher-stdin".to_string())
        .spawn(move || {
            let stdin = io::stdin();
            let mut stdin = stdin.lock();
            let mut buffer = [0u8; 64 * 1024];
            loop {
                match stdin.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => {
                        if socket_writer
                            .write_all(buffer.get(..read).unwrap_or(&[]))
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = socket_writer.shutdown(std::net::Shutdown::Write);
        })?;

    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    let mut buffer = [0u8; 64 * 1024];
    let result = loop {
        match stream.read(&mut buffer) {
            Ok(0) => break Ok(()),
            Ok(read) => {
                if stdout.write_all(buffer.get(..read).unwrap_or(&[])).is_err() {
                    break Ok(());
                }
                if stdout.flush().is_err() {
                    break Ok(());
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => break Err(error),
        }
    };
    // Do not join the stdin thread: once the socket side is gone this launcher
    // is meaningless, and the thread may be blocked in read(2) on the relay.
    drop(stdin_thread);
    result
}

pub fn run() -> ExitCode {
    let path = match socket_path() {
        Ok(path) => path,
        Err(error) => {
            let _ = writeln!(
                io::stderr(),
                "[poracode-wslexec] cannot resolve the daemon socket: {error}"
            );
            return ExitCode::from(1);
        }
    };
    let pidfile = match pidfile_path() {
        Ok(path) => path,
        Err(error) => {
            let _ = writeln!(
                io::stderr(),
                "[poracode-wslexec] cannot resolve the daemon pidfile: {error}"
            );
            return ExitCode::from(1);
        }
    };

    let stream = match connect_or_start(&path, &pidfile) {
        Ok(stream) => stream,
        Err(error) => {
            let _ = writeln!(io::stderr(), "[poracode-wslexec] {error}");
            return ExitCode::from(1);
        }
    };
    match bridge(stream) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(
                io::stderr(),
                "[poracode-wslexec] launcher bridge failed: {error}"
            );
            ExitCode::from(1)
        }
    }
}

/// Resolve the daemon connection, spawning one when absent. The pidfile flock
/// guards only this decision (re-probe, spawn, socket-ready): it is released
/// before the returned stream is bridged, so concurrent launchers serialize
/// their spawn decision and then bridge independently for as long as they need.
fn connect_or_start(path: &Path, pidfile: &Path) -> io::Result<UnixStream> {
    if let Some(stream) = connect(path) {
        return Ok(stream);
    }
    let lock = lock_pidfile(pidfile).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("cannot lock the daemon pidfile: {error}"),
        )
    })?;
    // Another launcher may have won the race while this one waited on the
    // lock; re-probe before spawning a second daemon.
    if let Some(stream) = connect(path) {
        drop(lock);
        return Ok(stream);
    }
    let _ = fs::remove_file(path);
    if let Err(error) = spawn_daemon() {
        drop(lock);
        return Err(io::Error::new(
            error.kind(),
            format!("cannot spawn the daemon: {error}"),
        ));
    }
    let stream = wait_ready(path);
    // Critical section ends here: the winner must not hold the lock for its
    // whole bridge lifetime, or every later launcher would block until it
    // exits.
    drop(lock);
    stream
}
