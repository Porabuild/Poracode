//! macOS/Linux custody daemon: one durable writer, Unix-socket control,
//! and one POSIX PTY per admitted execution. The frame contract and store
//! semantics mirror the Windows runtime; only the transport (UDS instead of
//! named pipes) and the process custody (process group instead of a job
//! object) differ.
use crate::protocol::{
    Action, Authority, Execution, Identity, Request, Start, StartMode, StartRules, v3,
};
use crate::stderr_tail::{MAX_STDERR_TAIL_BYTES, StderrTail, reply_fields};
use crate::store::{Readoption, Store, StoreOpenError};
use crate::terminal_events::{ScannedOutput, TerminalOsc, TerminalRules, live_frames};
#[cfg(target_os = "linux")]
use poracode_terminal::linux_session::{scan_session, signal_owned_group, wait_for_exit_unreaped};
use poracode_terminal::{TextCursor, Utf8StreamDecoder};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::CString;
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const POLL: Duration = Duration::from_millis(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const LEASE: Duration = Duration::from_secs(30);
const DRAIN: Duration = Duration::from_secs(7);
pub(crate) const KILL_ESCALATION: Duration = Duration::from_millis(400);
const OUTPUT_CHUNK: usize = 16 * 1024;
const REPLAY_CHUNK: usize = 48 * 1024;
const MAX_RETAINED: usize = 4 * 1024 * 1024;
const ROOT_RETAINED: usize = 64 * 1024 * 1024;
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_INPUT_CHUNKS: usize = 4096;
const NOT_ADMITTED_DETAIL: &str = "terminal launch not admitted";

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// SHA-256 (FIPS 180-4), implemented locally: the binary deliberately has
/// no crypto dependency beyond the platform providers, and the Windows
/// runtime uses BCrypt for the same handshake.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for block in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hmac_sha256(key: &[u8; 32], data: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    block[..32].copy_from_slice(key);
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend(block.iter().map(|b| b ^ 0x36));
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);
    let mut outer = Vec::with_capacity(64 + 32);
    outer.extend(block.iter().map(|b| b ^ 0x5c));
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

fn proof_matches(expected: &[u8; 32], actual: &[u8; 32]) -> bool {
    expected
        .iter()
        .zip(actual)
        .fold(0u8, |different, (a, b)| different | (a ^ b))
        == 0
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn random_bytes(count: usize) -> Result<Vec<u8>, ()> {
    let mut file = File::open("/dev/urandom").map_err(|_| ())?;
    let mut bytes = vec![0u8; count];
    file.read_exact(&mut bytes).map_err(|_| ())?;
    Ok(bytes)
}

#[derive(Clone)]
struct Evidence {
    store_id: String,
    boot_id: String,
    creation_ticks: String,
    highest_epoch: u64,
    highest_incarnation: u64,
    authority: Option<String>,
    highest_seq: u64,
}

#[derive(Default)]
struct Handshakes {
    used_nonces: HashSet<String>,
    highest: Option<(u64, u64)>,
}

impl Handshakes {
    fn nonce(&mut self) -> Result<String, ()> {
        let value = hex(&random_bytes(24)?);
        if !self.used_nonces.insert(value.clone()) {
            return Err(());
        }
        Ok(value)
    }

    fn authenticate(
        &mut self,
        provisioning: &v3::Provisioning,
        connect: &v3::Connect,
        challenge: &[u8],
        accepted_epoch: u64,
        accepted_authority: Option<&str>,
        accepted_incarnation: u64,
    ) -> Result<[u8; 32], &'static str> {
        if connect.root_id != provisioning.root_id
            || connect.executor_instance_id != provisioning.executor_instance_id
        {
            return Err("authentication");
        }
        if !self.used_nonces.insert(connect.client_nonce.clone()) {
            return Err("authentication");
        }
        let mut transcript = connect.transcript(challenge, &provisioning.endpoint);
        let expected = hmac_sha256(&provisioning.control_key, &transcript);
        if !proof_matches(&expected, &connect.client_proof) {
            return Err("authentication");
        }
        if connect.authority.epoch < accepted_epoch
            || (connect.authority.epoch == accepted_epoch
                && accepted_authority != Some(connect.authority.instance.as_str()))
            || self
                .highest
                .is_some_and(|highest| connect.authority.epoch < highest.0)
        {
            return Err("stale-epoch");
        }
        let durable = (accepted_epoch, accepted_incarnation);
        let candidate = (connect.authority.epoch, connect.incarnation);
        if candidate <= durable || self.highest.is_some_and(|highest| candidate <= highest) {
            return Err("stale-incarnation");
        }
        self.highest = Some(candidate);
        transcript.push(1);
        Ok(hmac_sha256(&provisioning.control_key, &transcript))
    }
}

// ---------------------------------------------------------------------------
// POSIX spawning: PTY (shared with the `--pty` bridge) and pipe custody.
// ---------------------------------------------------------------------------

pub(crate) struct SpawnedPty {
    pub pid: u32,
    pub master: File,
}

/// A non-PTY child. Only stdout carries the provider protocol.
pub(crate) struct SpawnedPipe {
    pub pid: u32,
    pub reader: File,
    pub writer: File,
    /// The child's stderr, when the caller keeps its tail.
    pub errors: Option<File>,
}

pub(crate) enum SpawnedStdio {
    Pty(SpawnedPty),
    Pipe(SpawnedPipe),
}

impl SpawnedStdio {
    pub(crate) fn pid(&self) -> u32 {
        match self {
            Self::Pty(spawned) => spawned.pid,
            Self::Pipe(spawned) => spawned.pid,
        }
    }

    /// Split into the child pid, the parent-side output reader, the
    /// parent-side input writer, whether resize applies, and a kept stderr.
    fn into_parts(self) -> Result<(u32, File, File, bool, Option<File>), ()> {
        match self {
            Self::Pty(spawned) => {
                let writer = spawned.master.try_clone().map_err(|_| ())?;
                Ok((spawned.pid, spawned.master, writer, true, None))
            }
            Self::Pipe(spawned) => Ok((
                spawned.pid,
                spawned.reader,
                spawned.writer,
                false,
                spawned.errors,
            )),
        }
    }
}

fn spawn_held(start: &Start) -> Result<(SpawnedStdio, UnixStream), ()> {
    let (reader, writer) = UnixStream::pair().map_err(|_| ())?;
    let gate = Some((reader.as_raw_fd(), writer.as_raw_fd()));
    let spawned = match start.mode {
        StartMode::Pty => SpawnedStdio::Pty(spawn_pty(start, gate)?),
        StartMode::Pipe | StartMode::PipeMerged | StartMode::PipeTail => {
            SpawnedStdio::Pipe(spawn_posix_pipe(start, gate)?)
        }
    };
    Ok((spawned, writer))
}

// macOS has no accept4(SOCK_CLOEXEC). Do not fork between the listener
// accepting a control socket and the standard library setting FD_CLOEXEC.
#[cfg(target_os = "macos")]
static CONTROL_ACCEPT: Mutex<()> = Mutex::new(());

#[cfg(target_os = "macos")]
fn inherited_fds() -> Result<Vec<RawFd>, ()> {
    // A sparse inherited descriptor can exceed even the current soft limit.
    // Finish directory I/O and allocation in the parent, immediately before fork.
    let mut fds = Vec::new();
    for entry in std::fs::read_dir("/dev/fd").map_err(|_| ())? {
        let name = entry.map_err(|_| ())?.file_name();
        let fd = name.to_str().ok_or(())?.parse::<RawFd>().map_err(|_| ())?;
        if fd > libc::STDERR_FILENO {
            fds.push(fd);
        }
    }
    Ok(fds)
}

enum ChildStdio {
    Pty(RawFd),
    Pipe([RawFd; 3]),
}

fn fork_child(
    child: &ChildCommand,
    gate: Option<(RawFd, RawFd)>,
    stdio: ChildStdio,
) -> libc::pid_t {
    #[cfg(target_os = "macos")]
    let Ok(fds) = inherited_fds() else {
        // Use the ordinary fork-failure cleanup in both callers.
        return -1;
    };
    // Sockets accepted since the snapshot must be close-on-exec by fork.
    // Only the parent returns and releases the guard.
    #[cfg(target_os = "macos")]
    let _accept = CONTROL_ACCEPT.lock().unwrap_or_else(|e| e.into_inner());
    let pid = unsafe { libc::fork() };
    if pid != 0 {
        return pid;
    }
    if let Some((reader, writer)) = gate {
        // Only a committed launch may exec. Closing the parent socket,
        // including on daemon death, must leave no command running.
        let mut token = 0u8;
        unsafe {
            libc::close(writer);
            if libc::read(reader, (&raw mut token).cast(), 1) != 1 || token != 1 {
                libc::_exit(127);
            }
            libc::close(reader);
        }
    }
    // SAFETY: the child owns its copy of the descriptors. Consume the gate
    // and bind stdio before closing the originals. Never return or drop the
    // parent's allocations in the forked child.
    unsafe {
        if libc::setsid() == -1 {
            libc::_exit(127);
        }
        let [input, output, error] = match stdio {
            ChildStdio::Pty(slave) => {
                if libc::ioctl(slave, libc::TIOCSCTTY as _, 0) == -1 {
                    libc::_exit(127);
                }
                [slave; 3]
            }
            ChildStdio::Pipe(fds) => fds,
        };
        if libc::dup2(input, 0) < 0 || libc::dup2(output, 1) < 0 || libc::dup2(error, 2) < 0 {
            libc::_exit(127);
        }
        #[cfg(target_os = "macos")]
        for &fd in &fds {
            // The directory, gate and concurrently released fds may be gone.
            while libc::close(fd) != 0 {
                match *libc::__error() {
                    libc::EBADF => break,
                    libc::EINTR => continue,
                    _ => libc::_exit(127),
                }
            }
        }
    }
    exec_child(child)
}

/// Owned C strings and argv pointers shared by both spawn paths. The
/// pointers reference the `CString` buffers, which do not move when this
/// value moves, so they stay valid across the fork.
struct ChildCommand {
    program: CString,
    /// Owns the argv buffers referenced by `pointers`; never read directly.
    _argv: Vec<CString>,
    pointers: Vec<*const libc::c_char>,
    env: Vec<(CString, CString)>,
    cwd: CString,
}

impl ChildCommand {
    fn new(start: &Start) -> Result<Self, ()> {
        let program = CString::new(start.command.as_str()).map_err(|_| ())?;
        let mut argv: Vec<CString> = Vec::with_capacity(start.args.len() + 1);
        argv.push(program.clone());
        for arg in &start.args {
            argv.push(CString::new(arg.as_str()).map_err(|_| ())?);
        }
        let mut pointers: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
        pointers.push(std::ptr::null());
        let mut env: Vec<(CString, CString)> = Vec::with_capacity(start.env.len());
        for (name, value) in &start.env {
            env.push((
                CString::new(name.as_str()).map_err(|_| ())?,
                CString::new(value.as_str()).map_err(|_| ())?,
            ));
        }
        Ok(Self {
            program,
            _argv: argv,
            pointers,
            env,
            cwd: CString::new(start.cwd.as_str()).map_err(|_| ())?,
        })
    }
}

/// Child-side tail shared by PTY and pipe spawns: reset signal mask and
/// dispositions, close inherited parent fds, apply cwd and env, then exec.
/// Callers have already bound stdio.
fn exec_child(child: &ChildCommand) -> ! {
    unsafe {
        let mut set = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
        if libc::sigemptyset(set.as_mut_ptr()) == 0 {
            let set = set.assume_init();
            libc::sigprocmask(libc::SIG_SETMASK, &set, std::ptr::null_mut());
        }
        for sig in [
            libc::SIGHUP,
            libc::SIGINT,
            libc::SIGQUIT,
            libc::SIGPIPE,
            libc::SIGTERM,
            libc::SIGTSTP,
            libc::SIGTTIN,
            libc::SIGTTOU,
        ] {
            libc::signal(sig, libc::SIG_DFL);
        }
        #[cfg(target_os = "linux")]
        let closed = libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) == 0;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let closed = false;
        #[cfg(not(target_os = "macos"))]
        if !closed {
            let max_fd = libc::sysconf(libc::_SC_OPEN_MAX);
            let cap = if max_fd > 2 && max_fd < 65536 {
                max_fd
            } else {
                65536
            };
            let mut fd: libc::c_int = 3;
            while i64::from(fd) < cap {
                libc::close(fd);
                fd += 1;
            }
        }
        if libc::chdir(child.cwd.as_ptr()) != 0 {
            libc::_exit(127);
        }
        for (name, value) in &child.env {
            libc::setenv(name.as_ptr(), value.as_ptr(), 1);
        }
        libc::execvp(child.program.as_ptr(), child.pointers.as_ptr());
        libc::_exit(127);
    }
}

fn pipe_pair() -> Result<(libc::c_int, libc::c_int), ()> {
    let mut fds = [-1; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(());
    }
    for fd in fds {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags < 0 || libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
                libc::close(fds[0]);
                libc::close(fds[1]);
                return Err(());
            }
        }
    }
    Ok((fds[0], fds[1]))
}

fn make_winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

pub(crate) fn set_winsize(fd: RawFd, cols: u16, rows: u16) -> bool {
    let ws = make_winsize(cols, rows);
    unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &ws) == 0 }
}

pub(crate) fn decode_status(status: i32) -> (u32, Option<i32>) {
    if libc::WIFEXITED(status) {
        (libc::WEXITSTATUS(status) as u32, None)
    } else if libc::WIFSIGNALED(status) {
        let signal = libc::WTERMSIG(status);
        ((128 + signal) as u32, Some(signal))
    } else {
        (1, None)
    }
}

pub(crate) fn wait_for_pid(pid: i32) -> (u32, Option<i32>) {
    reap_child(pid).unwrap_or((127, None))
}

fn reap_child(pid: i32) -> Result<(u32, Option<i32>), ()> {
    loop {
        let mut status = 0i32;
        let result = unsafe { libc::waitpid(pid, &mut status, 0) };
        if result == pid {
            return Ok(decode_status(status));
        }
        if result == -1 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(());
        }
    }
}

pub(crate) fn kill_pid(pid: u32, signal: i32) {
    if pid == 0 {
        return;
    }
    unsafe {
        libc::kill(pid as i32, signal);
    }
}

pub(crate) fn kill_group(pid: u32, signal: i32) {
    if pid <= 1 {
        return;
    }
    unsafe {
        // The leader may not have completed setsid yet; signal it directly
        // as well as its group.
        libc::kill(pid as i32, signal);
        libc::kill(-(pid as i32), signal);
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn group_empty(pid: u32) -> bool {
    if pid <= 1 {
        return true;
    }
    let result = unsafe { libc::kill(-(pid as i32), 0) };
    if result == 0 {
        return false;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(target_os = "macos")]
fn wait_for_exit_unreaped(pid: i32) -> Result<u32, ()> {
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if result == 0 {
            if info.si_pid != pid {
                return Err(());
            }
            let status = unsafe { info.si_status() } as u32;
            return Ok(match info.si_code {
                libc::CLD_EXITED => status,
                libc::CLD_KILLED | libc::CLD_DUMPED => 128 + status,
                _ => return Err(()),
            });
        }
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return Err(());
        }
    }
}

#[cfg(target_os = "macos")]
fn pinned_group_empty(pid: u32) -> Result<bool, ()> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return Err(());
    }
    let mut pids = [0i32; 2];
    let count = unsafe {
        libc::proc_listpgrppids(
            pid as i32,
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(&pids) as i32,
        )
    };
    if count <= 0 {
        return Err(());
    }
    Ok(count == 1 && pids[0] == pid as i32)
}

#[cfg(target_os = "macos")]
// A separate shell job can share the session while leaving its original
// process group. A snapshot can veto retirement, never authorize signaling.
fn visible_session_peer(pid: u32) -> Result<bool, ()> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return Err(());
    }
    let estimate = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if estimate <= 0 {
        return Err(());
    }
    let mut capacity = (estimate as usize).checked_add(64).ok_or(())?;
    loop {
        if capacity > 65_536 {
            return Err(());
        }
        let mut pids = vec![0i32; capacity];
        let count = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                std::mem::size_of_val(pids.as_slice()) as i32,
            )
        };
        if count <= 0 || count as usize > capacity {
            return Err(());
        }
        if count as usize == capacity {
            capacity = capacity.checked_mul(2).ok_or(())?;
            continue;
        }
        let mut found_leader = false;
        for &other in &pids[..count as usize] {
            if other == pid as i32 {
                found_leader = true;
                continue;
            }
            if other <= 0 {
                continue;
            }
            let sid = unsafe { libc::getsid(other) };
            if sid == pid as i32 {
                return Ok(true);
            }
            if sid < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) {
                return Err(());
            }
        }
        return if found_leader { Ok(false) } else { Err(()) };
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
struct CustodySession {
    valid: Arc<AtomicBool>,
    reap: Option<mpsc::Sender<()>>,
    failed: bool,
    last_check: Option<Instant>,
    empty_checks: u8,
    last_kill: Option<Instant>,
}

fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let result = unsafe { libc::kill(pid as i32, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Spawn `start` on a fresh PTY in its own session. The child calls
/// `setsid`, adopts the slave as its controlling terminal, dups it onto
/// stdio, chdirs, applies the environment, and execs. Returns the session
/// leader pid (== pgid) and the parent-side master fd.
pub(crate) fn spawn_posix_pty(start: &Start) -> Result<SpawnedPty, ()> {
    spawn_pty(start, None)
}

fn spawn_pty(start: &Start, gate: Option<(RawFd, RawFd)>) -> Result<SpawnedPty, ()> {
    let child = ChildCommand::new(start)?;
    let ws = make_winsize(start.cols, start.rows);
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let opened = unsafe {
        #[cfg(target_os = "linux")]
        let ws_ptr: *const libc::winsize = &ws;
        #[cfg(not(target_os = "linux"))]
        let mut ws_copy = ws;
        #[cfg(not(target_os = "linux"))]
        let ws_ptr: *mut libc::winsize = &mut ws_copy;
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            ws_ptr,
        )
    };
    if opened != 0 || master < 0 || slave < 0 {
        if master >= 0 {
            unsafe { libc::close(master) };
        }
        if slave >= 0 {
            unsafe { libc::close(slave) };
        }
        return Err(());
    }
    // The openpty winsize already applies; set it explicitly so the
    // initial size is guaranteed even where openpty ignores the argument.
    unsafe {
        libc::ioctl(slave, libc::TIOCSWINSZ, &ws);
    }
    let pid = fork_child(&child, gate, ChildStdio::Pty(slave));
    if pid < 0 {
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return Err(());
    }
    unsafe {
        libc::close(slave);
    }
    Ok(SpawnedPty {
        pid: pid as u32,
        master: unsafe { File::from_raw_fd(master) },
    })
}

/// Spawn in a separate session. Match Windows pipe mode by keeping diagnostics
/// out of the protocol stream, even when a diagnostic is itself valid JSON,
/// unless the caller asked for a command's output and errors together. A kept
/// stderr gets a pipe of its own.
fn spawn_posix_pipe(start: &Start, gate: Option<(RawFd, RawFd)>) -> Result<SpawnedPipe, ()> {
    let child = ChildCommand::new(start)?;
    let stderr = File::options()
        .write(true)
        .open("/dev/null")
        .map_err(|_| ())?;
    let (stdin_read, stdin_write) = pipe_pair()?;
    let (stdout_read, stdout_write) = match pipe_pair() {
        Ok(pair) => pair,
        Err(()) => {
            unsafe {
                libc::close(stdin_read);
                libc::close(stdin_write);
            }
            return Err(());
        }
    };
    let errors = if start.mode == StartMode::PipeTail {
        match pipe_pair() {
            // SAFETY: both descriptors are new and owned only here.
            Ok((read, write)) => {
                Some(unsafe { (File::from_raw_fd(read), File::from_raw_fd(write)) })
            }
            Err(()) => {
                unsafe {
                    for fd in [stdin_read, stdin_write, stdout_read, stdout_write] {
                        libc::close(fd);
                    }
                }
                return Err(());
            }
        }
    } else {
        None
    };
    let stderr_fd = if start.mode == StartMode::PipeMerged {
        stdout_write
    } else {
        errors
            .as_ref()
            .map_or_else(|| stderr.as_raw_fd(), |(_, write)| write.as_raw_fd())
    };
    let pid = fork_child(
        &child,
        gate,
        ChildStdio::Pipe([stdin_read, stdout_write, stderr_fd]),
    );
    if pid < 0 {
        unsafe {
            for fd in [stdin_read, stdin_write, stdout_read, stdout_write] {
                libc::close(fd);
            }
        }
        return Err(());
    }
    unsafe {
        libc::close(stdin_read);
        libc::close(stdout_write);
    }
    Ok(SpawnedPipe {
        pid: pid as u32,
        reader: unsafe { File::from_raw_fd(stdout_read) },
        writer: unsafe { File::from_raw_fd(stdin_write) },
        // Drops the parent's write end, so the child's exit ends the pipe.
        errors: errors.map(|(read, _write)| read),
    })
}

/// Keeps a child's stderr drained. Dropping it ends the thread even while a
/// descendant still holds the pipe, so nothing ever waits for one.
struct StderrDrain {
    tail: StderrTail,
    _stop: File,
}

fn drain_stderr(mut errors: File) -> Result<StderrDrain, ()> {
    let (stopped, stop) = pipe_pair()?;
    // SAFETY: both descriptors are new and owned only here.
    let (stopped, stop) = unsafe { (File::from_raw_fd(stopped), File::from_raw_fd(stop)) };
    let tail = StderrTail::default();
    let kept = tail.clone();
    thread::spawn(move || {
        let mut buffer = [0u8; MAX_STDERR_TAIL_BYTES];
        loop {
            let mut waits = [errors.as_raw_fd(), stopped.as_raw_fd()].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
            // SAFETY: both descriptors stay open for the life of this thread.
            if unsafe { libc::poll(waits.as_mut_ptr(), 2, -1) } < 0 {
                if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                break;
            }
            if waits[1].revents != 0 {
                break;
            }
            match std::io::Read::read(&mut errors, &mut buffer) {
                Ok(0) => break,
                Ok(n) => kept.push(&buffer[..n]),
                Err(error) if error.raw_os_error() == Some(libc::EINTR) => {}
                Err(_) => break,
            }
        }
    });
    Ok(StderrDrain { tail, _stop: stop })
}

fn posix_session_identity() -> Result<String, ()> {
    #[cfg(target_os = "macos")]
    let boot = {
        let mut bytes = [0u8; 37];
        let mut size = bytes.len();
        let result = unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
                bytes.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if result != 0 || size != bytes.len() || bytes[36] != 0 {
            return Err(());
        }
        Uuid::try_parse_ascii(&bytes[..36]).map_err(|_| ())?
    };
    #[cfg(target_os = "linux")]
    let boot = {
        let value = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map_err(|_| ())?;
        Uuid::parse_str(value.trim()).map_err(|_| ())?
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let boot = Uuid::nil();
    if boot.is_nil() {
        return Err(());
    }
    let uid = unsafe { libc::getuid() };
    Ok(format!("posix:{boot}:{uid}"))
}

fn session_boot(session: &str) -> Option<Uuid> {
    let (boot, uid) = session.strip_prefix("posix:")?.split_once(':')?;
    uid.parse::<u32>().ok()?;
    Uuid::parse_str(boot).ok().filter(|id| !id.is_nil())
}

// ---------------------------------------------------------------------------
// Retained output (mirrors the Windows retention model).
// ---------------------------------------------------------------------------

struct Retained {
    disconnect_byte: u64,
    from: u64,
    to: u64,
    bytes: VecDeque<u8>,
    // Streaming UTF-16 accounting for the appended byte stream. The decoder
    // holds incomplete UTF-8 sequences across chunk boundaries, so its cursor
    // maps raw byte offsets to the UTF-16 units a terminal consumer observes.
    text: Utf8StreamDecoder,
}

impl Retained {
    fn new() -> Self {
        Self {
            disconnect_byte: 0,
            from: 0,
            to: 0,
            bytes: VecDeque::new(),
            text: Utf8StreamDecoder::new(),
        }
    }
    /// Append the newly seen suffix of `data` and return the UTF-16 units it
    /// decoded to, so OSC extraction can scan the same decoded stream that
    /// retention counts.
    fn append(&mut self, from: u64, data: &[u8]) -> Result<Vec<u16>, ()> {
        if from == self.to {
            self.bytes.extend(data.iter().copied());
            let units = self.text.push(data);
            self.to += data.len() as u64;
            Ok(units)
        } else if from < self.to {
            let skip = (self.to - from) as usize;
            if skip < data.len() {
                let rest = &data[skip..];
                self.bytes.extend(rest.iter().copied());
                let units = self.text.push(rest);
                self.to += rest.len() as u64;
                Ok(units)
            } else {
                Ok(Vec::new())
            }
        } else {
            Err(())
        }
    }
    /// Cursor over every byte appended to this record, in both raw bytes and
    /// UTF-16 code units. Acknowledged leading bytes are drained from
    /// `bytes` but stay counted by the cursor, matching terminal output
    /// length semantics.
    fn text_cursor(&self) -> TextCursor {
        self.text.cursor()
    }
    fn acknowledge(&mut self, high_water: u64) -> usize {
        if high_water <= self.from {
            return 0;
        }
        let drain = (high_water.min(self.to) - self.from) as usize;
        let drained = drain.min(self.bytes.len());
        self.bytes.drain(..drained);
        self.from += drained as u64;
        if self.bytes.capacity() > OUTPUT_CHUNK && self.bytes.len() < self.bytes.capacity() / 4 {
            self.bytes.shrink_to_fit();
        }
        drained
    }
    fn copy_chunk(&self, from: u64, limit: usize) -> (u64, Vec<u8>) {
        if from < self.from || from >= self.to {
            return (from.max(self.from).min(self.to), Vec::new());
        }
        let offset = (from - self.from) as usize;
        let end = (offset + limit).min(self.bytes.len());
        (from, self.bytes.range(offset..end).copied().collect())
    }
    fn len(&self) -> usize {
        self.bytes.len()
    }
}

/// Append one raw PTY chunk to retention and scan its decoded text for OSC
/// events. `handle_output` and the live-PTY tests share this path.
fn append_and_scan(
    retained: &mut Retained,
    osc: &mut TerminalOsc,
    from: u64,
    data: &[u8],
) -> Result<ScannedOutput, ()> {
    let units = retained.append(from, data)?;
    Ok(osc.scan(&units))
}

// ---------------------------------------------------------------------------
// Daemon state.
// ---------------------------------------------------------------------------

struct EventQueues {
    control: VecDeque<MainEvent>,
    output: VecDeque<MainEvent>,
    senders: usize,
}

#[derive(Default)]
struct OutputBudget {
    bytes: Mutex<usize>,
    ready: Condvar,
}

struct ReaderFlow {
    budget: Arc<OutputBudget>,
    pending: AtomicUsize,
    paused: AtomicBool,
    closing: AtomicBool,
    stopped: AtomicBool,
}

impl ReaderFlow {
    fn new(budget: &Arc<OutputBudget>) -> Self {
        Self {
            budget: Arc::clone(budget),
            pending: AtomicUsize::new(0),
            paused: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
        }
    }

    // Count queued chunks as well as output already in replay storage. A
    // closing pipe may drain its tail, but still shares the daemon limit.
    fn reserve(&self, bytes: usize) -> bool {
        let mut total = self.budget.bytes.lock().unwrap_or_else(|e| e.into_inner());
        while !self.stopped.load(Ordering::Acquire) {
            if *total + bytes <= ROOT_RETAINED
                && (self.closing.load(Ordering::Acquire)
                    || (!self.paused.load(Ordering::Acquire)
                        && self.pending.load(Ordering::Relaxed) < MAX_RETAINED))
            {
                *total += bytes;
                self.pending.fetch_add(bytes, Ordering::Relaxed);
                return true;
            }
            total = self
                .budget
                .ready
                .wait(total)
                .unwrap_or_else(|e| e.into_inner());
        }
        false
    }

    fn release(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let mut total = self.budget.bytes.lock().unwrap_or_else(|e| e.into_inner());
        let prior = self.pending.fetch_sub(bytes, Ordering::Relaxed);
        let full = *total > ROOT_RETAINED - OUTPUT_CHUNK;
        *total -= bytes;
        if full || (prior >= MAX_RETAINED && prior - bytes < MAX_RETAINED) {
            self.budget.ready.notify_all();
        }
    }

    fn wake(&self) {
        let _guard = self.budget.bytes.lock().unwrap_or_else(|e| e.into_inner());
        self.budget.ready.notify_all();
    }

    fn resume(&self) {
        if self.paused.swap(false, Ordering::Release) {
            self.wake();
        }
    }

    fn drain(&self) {
        self.closing.store(true, Ordering::Release);
        self.wake();
    }

    fn stop(&self) {
        if !self.stopped.swap(true, Ordering::Release) {
            self.wake();
        }
    }
}

impl Drop for ReaderFlow {
    fn drop(&mut self) {
        let pending = *self.pending.get_mut();
        self.release(pending);
    }
}

struct EventQueueShared {
    budget: Arc<OutputBudget>,
    lock: Mutex<EventQueues>,
    cv: Condvar,
}

struct EventSender {
    shared: Arc<EventQueueShared>,
}

impl EventSender {
    fn send(&self, event: MainEvent) -> Result<(), ()> {
        let mut guard = self
            .shared
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match event {
            MainEvent::Output { .. } | MainEvent::Eof { .. } | MainEvent::Exited { .. } => {
                guard.output.push_back(event);
            }
            MainEvent::Connected { .. }
            | MainEvent::Request { .. }
            | MainEvent::Disconnected { .. }
            | MainEvent::Protocol { .. }
            | MainEvent::InputWritten { .. } => {
                guard.control.push_back(event);
            }
        }
        self.shared.cv.notify_one();
        Ok(())
    }
}

impl Clone for EventSender {
    fn clone(&self) -> Self {
        let mut guard = self
            .shared
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.senders = guard.senders.saturating_add(1);
        Self {
            shared: Arc::clone(&self.shared),
        }
    }
}

impl Drop for EventSender {
    fn drop(&mut self) {
        let mut guard = self
            .shared
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.senders = guard.senders.saturating_sub(1);
        if guard.senders == 0 {
            self.shared.cv.notify_all();
        }
    }
}

struct EventReceiver {
    shared: Arc<EventQueueShared>,
}

impl EventReceiver {
    fn recv(&self) -> Result<MainEvent, mpsc::RecvError> {
        let mut guard = self
            .shared
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if let Some(event) = guard.control.pop_front() {
                return Ok(event);
            }
            if let Some(event) = guard.output.pop_front() {
                return Ok(event);
            }
            if guard.senders == 0 {
                return Err(mpsc::RecvError);
            }
            guard = self
                .shared
                .cv
                .wait(guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn recv_timeout(&self, timeout: Duration) -> Result<MainEvent, mpsc::RecvTimeoutError> {
        let mut guard = self
            .shared
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(event) = guard.control.pop_front() {
                return Ok(event);
            }
            if let Some(event) = guard.output.pop_front() {
                return Ok(event);
            }
            if guard.senders == 0 {
                return Err(mpsc::RecvTimeoutError::Disconnected);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(mpsc::RecvTimeoutError::Timeout);
            }
            let (next_guard, wait_res) = self
                .shared
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard = next_guard;
            if wait_res.timed_out() && guard.control.is_empty() && guard.output.is_empty() {
                if guard.senders == 0 {
                    return Err(mpsc::RecvTimeoutError::Disconnected);
                }
                return Err(mpsc::RecvTimeoutError::Timeout);
            }
        }
    }
}

fn event_queue() -> (EventSender, EventReceiver) {
    let shared = Arc::new(EventQueueShared {
        budget: Arc::new(OutputBudget::default()),
        lock: Mutex::new(EventQueues {
            control: VecDeque::new(),
            output: VecDeque::new(),
            senders: 1,
        }),
        cv: Condvar::new(),
    });
    (
        EventSender {
            shared: Arc::clone(&shared),
        },
        EventReceiver { shared },
    )
}

enum MainEvent {
    Connected {
        id: u64,
        shutdown: UnixStream,
        authority: Authority,
        incarnation: u64,
        writer: ConnectionWriter,
        written: Arc<AtomicU64>,
        sent: Arc<AtomicU64>,
        writer_done: Arc<AtomicBool>,
    },
    Request {
        id: u64,
        request: Box<Request>,
    },
    Disconnected {
        id: u64,
    },
    Protocol {
        id: u64,
    },
    Output {
        generation: String,
        from: u64,
        data: Vec<u8>,
    },
    Eof {
        generation: String,
    },
    Exited {
        generation: String,
        code: u32,
    },
    InputWritten {
        generation: String,
        bytes: usize,
    },
}

struct Controller {
    execution: Execution,
    stream_ids: HashSet<String>,
    pid: u32,
    reader: File,
    tty: bool,
    input_tx: Option<mpsc::Sender<Vec<u8>>>,
    reader_thread: Option<JoinHandle<()>>,
    waiter_thread: Option<JoinHandle<()>>,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    session: CustodySession,
    input_thread: Option<JoinHandle<()>>,
    errors: Option<StderrDrain>,
    retained: Retained,
    osc: TerminalOsc,
    rules: TerminalRules,
    flow: Arc<ReaderFlow>,
    orphaned: bool,
    owner_connection: u64,
    lease_deadline: Instant,
    next_input: u64,
    input_outstanding_bytes: usize,
    input_outstanding_chunks: usize,
    cols: u16,
    rows: u16,
    exited: Option<u32>,
    exited_sent: bool,
    reader_eof: bool,
    closing: bool,
    closing_since: Option<Instant>,
    sigkill_sent: bool,
    skip_before: Option<u64>,
}

impl Drop for Controller {
    fn drop(&mut self) {
        self.flow.stop();
    }
}

impl Controller {
    fn signal_custody(&mut self, signal: i32) {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let session = &mut self.session;
            if !session.valid.load(Ordering::Acquire) {
                session.failed = true;
                return;
            }
            if signal == libc::SIGKILL {
                if session
                    .last_kill
                    .is_some_and(|last| last.elapsed() < Duration::from_millis(50))
                {
                    return;
                }
                session.last_kill = Some(Instant::now());
            }
            #[cfg(target_os = "linux")]
            if session.failed || scan_session(self.pid, Some(signal)).is_err() {
                session.failed = true;
                let _ = signal_owned_group(self.pid, signal);
            }
            #[cfg(target_os = "macos")]
            kill_group(self.pid, signal);
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        kill_group(self.pid, signal);
    }

    fn custody_empty(&mut self) -> bool {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let session = &mut self.session;
            if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION
                && session.reap.is_none()
                && session.empty_checks >= 2
                && !session.failed
            {
                return true;
            }
            if session.failed || !session.valid.load(Ordering::Acquire) {
                return false;
            }
            #[cfg(target_os = "macos")]
            if self.exited.is_none() {
                return false;
            }
            if session.empty_checks >= 2 {
                return true;
            }
            let interval = if cfg!(target_os = "macos") { 100 } else { 25 };
            if session
                .last_check
                .is_some_and(|last| last.elapsed() < Duration::from_millis(interval))
            {
                return false;
            }
            session.last_check = Some(Instant::now());
            #[cfg(target_os = "linux")]
            let peers = scan_session(self.pid, None);
            #[cfg(target_os = "macos")]
            let peers = match pinned_group_empty(self.pid) {
                Ok(true) => visible_session_peer(self.pid),
                Ok(false) => Ok(true),
                Err(()) => Err(()),
            };
            match peers {
                Ok(false) => session.empty_checks += 1,
                Ok(true) => session.empty_checks = 0,
                Err(_) => session.failed = true,
            }
            session.empty_checks >= 2
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        group_empty(self.pid)
    }

    fn retry_kill(&self) -> bool {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION
            && self.session.reap.is_none()
            && self.session.empty_checks >= 2
            && !self.session.failed
        {
            return false;
        }
        cfg!(any(target_os = "linux", target_os = "macos")) || !self.sigkill_sent
    }
}

struct FinalRecord {
    flow: Arc<ReaderFlow>,
    execution: Execution,
    output: Retained,
}

struct Replay {
    execution: Execution,
    position: u64,
    end: u64,
}

struct ConnectionWriter(crossbeam_channel::Sender<Vec<u8>>);

impl ConnectionWriter {
    fn send(&self, bytes: Vec<u8>) -> Result<(), ()> {
        // A brief PTY burst can fill the queue before the writer is scheduled.
        // Bound the wait so a stalled owner cannot prevent custody checks.
        self.0
            .send_timeout(bytes, Duration::from_millis(100))
            .map_err(|_| ())
    }
}

struct Connection {
    id: u64,
    shutdown: UnixStream,
    writer: ConnectionWriter,
    written: Arc<AtomicU64>,
    sent: Arc<AtomicU64>,
    writer_done: Arc<AtomicBool>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.shutdown.shutdown(std::net::Shutdown::Both);
    }
}

fn merge(mut base: Value, other: Value) -> Value {
    if let (Some(a), Some(b)) = (base.as_object_mut(), other.as_object()) {
        a.extend(b.clone());
    }
    base
}

fn same_execution(a: &Execution, b: &Execution) -> bool {
    a.operation_seq == b.operation_seq
        && a.operation_id.eq_ignore_ascii_case(&b.operation_id)
        && a.generation_id.eq_ignore_ascii_case(&b.generation_id)
        && a.lease_id.eq_ignore_ascii_case(&b.lease_id)
}
fn same_launch(a: &Execution, b: &Execution) -> bool {
    a.operation_seq == b.operation_seq
        && a.operation_id.eq_ignore_ascii_case(&b.operation_id)
        && a.generation_id.eq_ignore_ascii_case(&b.generation_id)
}
fn same_live(a: &Execution, b: &Execution) -> bool {
    same_execution(a, b) && a.stream_id.eq_ignore_ascii_case(&b.stream_id)
}
/// Whether a request names this ended execution. A host that connects after a
/// crash knows the launch and its lease from the inventory, but not the stream.
fn same_final(a: &Execution, b: &Execution) -> bool {
    if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION {
        same_execution(a, b)
    } else {
        same_launch(a, b)
    }
}
fn launch_refusal(recorded: bool) -> Value {
    // Only a committed refusal can release the host's pending claim.
    let detail = if recorded {
        NOT_ADMITTED_DETAIL
    } else {
        "terminal launch failed"
    };
    json!({"code":"launch","detail":detail})
}

fn process_identity_live(pid: u32) -> bool {
    process_alive(pid) && unsafe { libc::getpgid(pid as i32) } == pid as i32
}

fn reconcile(record: &crate::store::Record, session: &str) -> Result<(), ()> {
    if let (Some(current), Some(previous)) = (session_boot(session), session_boot(&record.session))
        && current != previous
    {
        return Ok(());
    }
    // After losing the controller a numeric PID can be reused. Even an
    // empty original group cannot rule out jobs in other process groups.
    Err(())
}

struct Daemon {
    store: Store,
    identity: Identity,
    instance: String,
    evidence: Arc<Mutex<Evidence>>,
    events: EventReceiver,
    controller_events: EventSender,
    controllers: HashMap<String, Controller>,
    finals: HashMap<String, FinalRecord>,
    replays: VecDeque<Replay>,
    current: Option<Connection>,
    offered: Option<Authority>,
    offered_incarnation: u64,
    active: Option<Authority>,
    barrier_sent: bool,
    recovery: Option<crate::recovery::RecoverySnapshot>,
    recovery_at: Instant,
    classify_after: u64,
    ending: bool,
    fatal: bool,
    shutdown_reply: bool,
    shutdown_sent: bool,
    instance_closed: bool,
    ending_deadline: Option<Instant>,
    stopping: Arc<AtomicBool>,
}

impl Daemon {
    fn refresh_evidence(&self) {
        if let Ok(mut snapshot) = self.evidence.lock() {
            snapshot.highest_epoch = self.store.highest_epoch;
            snapshot.highest_incarnation = self.store.highest_incarnation;
            snapshot.authority = self.store.authority.clone();
            snapshot.highest_seq = self.store.highest_seq;
        }
    }

    fn send_frame(&mut self, kind: &str, fields: Value) -> Result<(), ()> {
        let bytes = crate::protocol::encode_control_frame(
            &self.identity,
            crate::protocol::framing(),
            kind,
            fields,
        )?;
        self.send_encoded(bytes)
    }

    fn send_encoded(&mut self, bytes: Vec<u8>) -> Result<(), ()> {
        let Some(connection) = &self.current else {
            return Err(());
        };
        if connection.writer.send(bytes).is_err() {
            if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION {
                self.orphan_all();
                self.current = None;
                self.active = None;
                self.offered = None;
                self.recovery = None;
                self.barrier_sent = false;
            }
            return Err(());
        }
        connection.sent.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    fn deliverable(&self, controller: &Controller) -> bool {
        !self.ending && self.active.is_some() && !controller.orphaned && self.current.is_some()
    }

    fn inventory(&self) -> Result<Value, ()> {
        let mut inventory = self.store.inventory()?;
        let items = inventory["items"].as_array_mut().ok_or(())?;
        for item in items {
            let Some(id) = item["executionGenerationId"].as_str().map(str::to_owned) else {
                return Err(());
            };
            let key = id.to_ascii_lowercase();
            if let Some(controller) = self.controllers.get(&key) {
                let remaining = controller
                    .lease_deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(u128::from(crate::protocol::MAX_SAFE_INTEGER))
                    as u64;
                item["remainingLeaseMs"] = json!(remaining);
                if controller.orphaned && item["state"] == "running" {
                    item["state"] = json!("orphaned");
                }
            }
            if let Some(record) = self.finals.get(&key) {
                item["finalFromByte"] = json!(record.output.from);
                item["finalToByte"] = json!(record.output.to);
            }
        }
        Ok(inventory)
    }

    fn recovery_stale(&mut self, snapshot_id: &str) {
        let _ = self.send_frame("inventory-stale", json!({"snapshotId":snapshot_id}));
        self.orphan_all();
        self.active = None;
        self.recovery = None;
        self.offered = None;
        // Keep this connection fenced until the host reconnects. Existing
        // controllers remain owned and continue their normal lease cleanup.
        self.barrier_sent = true;
    }

    fn recovery_request(&mut self, authority: Authority, fields: Value, step: &str) {
        if self.offered.is_none() && self.active.is_none() {
            return;
        }
        if self.offered.as_ref() != Some(&authority) || self.current.is_none() {
            self.invalid_protocol();
            return;
        }
        let Some(mut snapshot) = self.recovery.take() else {
            self.invalid_protocol();
            return;
        };
        if !snapshot.is_current(&self.store) {
            let Some(id) = fields["snapshotId"].as_str() else {
                self.invalid_protocol();
                return;
            };
            self.recovery_stale(id);
            return;
        }
        let result = match step {
            "next" => {
                let controllers = &self.controllers;
                let finals = &self.finals;
                let at = self.recovery_at;
                snapshot.next(&self.store, &fields, |item| {
                    let id = item["executionGenerationId"]
                        .as_str()
                        .ok_or(())?
                        .to_ascii_lowercase();
                    if let Some(controller) = controllers.get(&id) {
                        let remaining = controller
                            .lease_deadline
                            .saturating_duration_since(at)
                            .as_millis()
                            .min(u128::from(crate::protocol::MAX_SAFE_INTEGER))
                            as u64;
                        item["remainingLeaseMs"] = json!(remaining);
                        if controller.orphaned && item["state"] == "running" {
                            item["state"] = json!("orphaned");
                        }
                    }
                    let disposition = self.store.final_disposition(&id)?;
                    let (name, range) = match disposition {
                        crate::store::FinalDisposition::Unknown => ("unknown", None),
                        crate::store::FinalDisposition::Acknowledged => ("acknowledged", None),
                        crate::store::FinalDisposition::Gap => ("gap", None),
                        crate::store::FinalDisposition::Pending(from, to) => {
                            let record = finals.get(&id).ok_or(())?;
                            if record.output.from != from || record.output.to != to {
                                return Err(());
                            }
                            ("pending", Some((from, to)))
                        }
                    };
                    item["outputDisposition"] = json!(name);
                    item["finalFromByte"] = json!(range.map(|r| r.0));
                    item["finalToByte"] = json!(range.map(|r| r.1));
                    Ok(())
                })
            }
            "commit" => snapshot.commit(&self.store, &fields),
            "open" => snapshot.open(&self.store, &fields),
            _ => Err(()),
        };
        match result {
            Ok(mut frame) => {
                let Some(kind) = frame["type"].as_str().map(str::to_owned) else {
                    self.invalid_protocol();
                    return;
                };
                if step == "open" {
                    self.active = Some(authority);
                    self.refresh_evidence();
                }
                self.recovery = Some(snapshot);
                if self.send_frame(&kind, std::mem::take(&mut frame)).is_err() {
                    self.invalid_protocol();
                }
            }
            Err(()) => self.invalid_protocol(),
        }
    }

    fn classify(&mut self, session: &str) -> Result<bool, ()> {
        let live: HashSet<String> = self.controllers.keys().cloned().collect();
        let records =
            if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION {
                self.store.unsettled_page(self.classify_after, 128)?
            } else {
                self.store.records()?
            };
        let complete = records.len() < 128;
        for record in records {
            self.classify_after = record.execution.operation_seq;
            if matches!(record.state.as_str(), "retired" | "not-admitted")
                || live.contains(&record.execution.generation_id.to_ascii_lowercase())
            {
                continue;
            }
            if reconcile(&record, session).is_ok() {
                self.store.transition(
                    &record.execution.generation_id,
                    "retired",
                    None,
                    true,
                    None,
                )?;
            } else if record.state != "unresolved" {
                self.store.transition(
                    &record.execution.generation_id,
                    "unresolved",
                    None,
                    false,
                    Some("kernel identity unresolved"),
                )?;
            }
        }
        Ok(complete
            || crate::protocol::protocol_version() != crate::protocol::INVENTORY_PROTOCOL_VERSION)
    }

    fn orphan_all(&mut self) {
        self.replays.clear();
        for controller in self.controllers.values_mut() {
            if controller.exited.is_none()
                || crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
            {
                controller.flow.resume();
                controller.orphaned = true;
                controller.retained.disconnect_byte = controller.retained.to;
                controller.skip_before = None;
            }
        }
    }

    fn reject_control(&mut self, execution: &Execution, detail: &str) {
        let _ = self.send_frame(
            "error",
            merge(
                execution.fields(),
                json!({"code":"control","detail":detail}),
            ),
        );
    }

    fn invalid_protocol(&mut self) {
        if self.ending {
            return;
        }
        if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION {
            self.orphan_all();
            self.current = None;
            self.active = None;
            self.offered = None;
            self.recovery = None;
            self.barrier_sent = false;
            return;
        }
        let _ = self.send_frame(
            "error",
            json!({"code":"protocol","detail":"invalid request or executor state"}),
        );
        self.fatal = true;
        self.begin_shutdown();
    }

    fn begin_shutdown(&mut self) {
        if self.ending {
            return;
        }
        self.ending = true;
        self.active = None;
        self.stopping.store(true, Ordering::Release);
        self.ending_deadline = Some(Instant::now() + DRAIN);
        let keys: Vec<String> = self.controllers.keys().cloned().collect();
        for key in keys {
            self.begin_close(&key);
        }
    }

    fn begin_close(&mut self, key: &str) {
        let Some(controller) = self.controllers.get_mut(key) else {
            return;
        };
        if controller.closing {
            return;
        }
        controller.closing = true;
        controller.closing_since = Some(Instant::now());
        controller.flow.drain();
        controller.signal_custody(libc::SIGTERM);
        if self
            .store
            .transition(
                &controller.execution.generation_id,
                "retiring",
                None,
                false,
                None,
            )
            .is_err()
        {
            self.retirement_write_failed(key);
        }
    }

    fn retirement_write_failed(&mut self, key: &str) {
        if !self.ending
            && let Some(controller) = self.controllers.get(key)
            && !controller.orphaned
        {
            let fields = merge(
                controller.execution.fields(),
                json!({"code":"retirement","detail":"retirement state unavailable"}),
            );
            let _ = self.send_frame("error", fields);
        }
        self.fatal = true;
        self.begin_shutdown();
    }

    fn finish_controller(&mut self, key: String) {
        let Some(mut controller) = self.controllers.remove(&key) else {
            return;
        };
        let generation = controller.execution.generation_id.clone();
        let group_gone = controller.custody_empty();
        let v6 = crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION;
        let resources_joined = if v6 && group_gone && controller.exited.is_some() {
            controller.flow.stop();
            drop(controller.input_tx.take());
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            drop(controller.session.reap.take());
            let mut joined = true;
            for thread in [
                controller.reader_thread.take(),
                controller.waiter_thread.take(),
                controller.input_thread.take(),
            ]
            .into_iter()
            .flatten()
            {
                joined &= thread.join().is_ok();
            }
            joined
        } else {
            true
        };
        let disposition_recorded =
            if v6 && group_gone && controller.exited.is_some() && resources_joined {
                if self.ending && controller.retained.len() > 0 {
                    self.store.mark_final_gap(&generation).is_ok()
                } else {
                    let range = (controller.retained.len() > 0)
                        .then_some((controller.retained.from, controller.retained.to));
                    self.store.set_final_range(&generation, range).is_ok()
                }
            } else {
                true
            };
        let retired = group_gone
            && controller.exited.is_some()
            && resources_joined
            && disposition_recorded
            && self
                .store
                .transition(&generation, "retired", None, true, None)
                .is_ok();
        if !retired {
            let _ = self.store.transition(
                &generation,
                "unresolved",
                None,
                false,
                Some("retirement unconfirmed"),
            );
            if !self.ending && !controller.orphaned {
                let fields = merge(
                    controller.execution.fields(),
                    json!({"code":"retirement","detail":"retirement unconfirmed"}),
                );
                let _ = self.send_frame("error", fields);
            } else if !self.ending
                && controller.orphaned
                && v6
                && self.current.is_some()
                && self.active.is_some()
            {
                let _ = self.send_frame(
                    "reconcile-unresolved",
                    json!({
                        "operationId": controller.execution.operation_id,
                        "operationSeq": controller.execution.operation_seq,
                        "executionGenerationId": controller.execution.generation_id,
                        "leaseId": controller.execution.lease_id,
                        "state": "unresolved",
                    }),
                );
            }
            self.fatal = true;
            self.begin_shutdown();
        }
        controller.flow.stop();
        drop(controller.input_tx.take());
        if controller
            .reader_thread
            .as_ref()
            .is_some_and(|t| t.is_finished())
            && let Some(thread) = controller.reader_thread.take()
        {
            let _ = thread.join();
        }
        let retained = std::mem::replace(&mut controller.retained, Retained::new());
        if retained.len() > 0 && !self.ending && (!v6 || retired) {
            self.finals.insert(
                key.clone(),
                FinalRecord {
                    flow: Arc::clone(&controller.flow),
                    execution: controller.execution.clone(),
                    output: retained,
                },
            );
        }
        if retired
            && !self.ending
            && self.current.is_some()
            && (!controller.orphaned || (v6 && self.active.is_some()))
        {
            let fields = if v6 {
                merge(
                    controller.execution.fields(),
                    json!({"proof":{
                        "executorConfirmed":true,"kernelEmpty":true,
                        "resourcesJoined":true,"launchEffectsFenced":true
                    }}),
                )
            } else {
                controller.execution.fields()
            };
            let kind = if controller.orphaned {
                "orphan-retired"
            } else {
                "retired"
            };
            let _ = self.send_frame(kind, fields);
        }
        self.refresh_evidence();
    }

    fn handle_output(&mut self, generation: &str, from: u64, data: Vec<u8>) {
        let base_deliverable = !self.ending && self.active.is_some() && self.current.is_some();
        let appended_from: u64;
        let mut gap = false;
        let mut osc_events = Vec::new();
        let mut status_match = None;
        let mut auto_response_match = None;
        {
            let Some(controller) = self.controllers.get_mut(generation) else {
                return;
            };
            appended_from = controller.retained.to;
            // Scan output as it arrives, whether or not a client is attached,
            // so controller OSC and rule state never depend on delivery.
            match append_and_scan(&mut controller.retained, &mut controller.osc, from, &data) {
                Ok(scanned) => {
                    osc_events = scanned.events;
                    if !controller.rules.is_empty() {
                        (status_match, auto_response_match) =
                            controller.rules.evaluate(&scanned.text);
                    }
                    debug_assert!(
                        controller.retained.text_cursor().bytes.0 as u64 <= controller.retained.to,
                        "UTF-16 cursor exceeded the retained PTY byte stream"
                    );
                }
                Err(()) => gap = true,
            }
        }
        if gap {
            // A gap means the reader and retention disagree: retire through
            // the close path instead of delivering corrupt frames.
            let key = generation.to_owned();
            self.begin_close(&key);
            return;
        }
        let Some(controller) = self.controllers.get_mut(generation) else {
            return;
        };
        if !base_deliverable || controller.orphaned {
            return;
        }
        let (mut frame_from, mut frame_data) = (appended_from, data);
        let end = frame_from + frame_data.len() as u64;
        if frame_from < from {
            // Overlap trimmed by append: deliver only the newly added suffix.
            let skip = (from - appended_from) as usize;
            if skip >= frame_data.len() {
                return;
            }
            frame_data.drain(..skip);
            frame_from = appended_from;
        }
        if let Some(skip_before) = controller.skip_before {
            if end <= skip_before {
                return;
            }
            if frame_from < skip_before {
                frame_data.drain(..(skip_before - frame_from) as usize);
                frame_from = skip_before;
            }
            controller.skip_before = None;
        }
        if frame_data.is_empty() {
            return;
        }
        let osc_frame = controller
            .osc
            .frame(&self.identity, &controller.execution, &osc_events);
        let Ok(bytes) = crate::protocol::encode_output_frame(
            &self.identity,
            crate::protocol::framing(),
            &controller.execution,
            frame_from,
            &frame_data,
        ) else {
            return;
        };
        let frames = live_frames(
            &self.identity,
            crate::protocol::framing(),
            &controller.execution,
            osc_frame,
            bytes,
            status_match.as_ref(),
            auto_response_match.as_ref(),
        );
        for frame in frames.into_iter().flatten() {
            let _ = self.send_encoded(frame);
        }
    }

    fn flush_exited(&mut self, generation: &str) {
        let base_deliverable = !self.ending && self.active.is_some() && self.current.is_some();
        let Some(controller) = self.controllers.get_mut(generation) else {
            return;
        };
        if controller.exited_sent || !base_deliverable || controller.orphaned {
            return;
        }
        let Some(code) = controller.exited else {
            return;
        };
        controller.exited_sent = true;
        let fields = merge(controller.execution.fields(), json!({"exitCode":code}));
        let _ = self.send_frame("exited", fields);
    }

    fn handle_exited(&mut self, generation: &str, code: u32) {
        let Some(controller) = self.controllers.get_mut(generation) else {
            return;
        };
        if controller.exited.is_some() {
            return;
        }
        controller.exited = Some(code);
        let recorded = self.store.transition(
            &controller.execution.generation_id,
            "exited",
            Some(code),
            false,
            None,
        );
        // Natural exit still owes group cleanup (descendants may linger).
        if !controller.closing {
            controller.closing = true;
            controller.closing_since = Some(Instant::now());
            controller.flow.drain();
            controller.signal_custody(libc::SIGTERM);
        }
        if recorded.is_err() {
            self.retirement_write_failed(generation);
        } else if controller.reader_eof {
            self.flush_exited(generation);
        }
    }

    fn handle_request(&mut self, request: Request, _session: &str) {
        if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION
            && self.active.is_none()
            && !matches!(
                &request,
                Request::InventoryNext(..)
                    | Request::InventoryCommit(..)
                    | Request::RecoveryOpen(..)
            )
        {
            self.invalid_protocol();
            return;
        }
        match request {
            Request::InventoryNext(authority, fields) => {
                self.recovery_request(authority, fields, "next")
            }
            Request::InventoryCommit(authority, fields) => {
                self.recovery_request(authority, fields, "commit")
            }
            Request::RecoveryOpen(authority, fields) => {
                self.recovery_request(authority, fields, "open")
            }
            Request::Open(authority) => {
                if !self.barrier_sent
                    || self.offered.as_ref() != Some(&authority)
                    || self.current.is_none()
                    || self
                        .store
                        .open_incarnation(&authority, self.offered_incarnation)
                        .is_err()
                {
                    self.invalid_protocol();
                    return;
                }
                self.active = Some(authority.clone());
                self.refresh_evidence();
                if self.send_frame("opened", authority.fields()).is_err() {
                    self.invalid_protocol();
                }
            }
            Request::Inventory(authority) => {
                if crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
                {
                    self.invalid_protocol();
                    return;
                }
                if self.active.as_ref() != Some(&authority)
                    && !(self.barrier_sent && self.offered.as_ref() == Some(&authority))
                {
                    self.invalid_protocol();
                    return;
                }
                match self.inventory() {
                    Ok(inventory) => {
                        if self
                            .send_frame("inventory", merge(authority.fields(), inventory))
                            .is_err()
                        {
                            self.invalid_protocol();
                        }
                    }
                    Err(()) => self.invalid_protocol(),
                }
            }
            Request::Shutdown(authority) => {
                if self.current.is_none() {
                    return;
                }
                if self.active.as_ref() != Some(&authority)
                    && !(self.barrier_sent && self.offered.as_ref() == Some(&authority))
                {
                    self.invalid_protocol();
                    return;
                }
                self.shutdown_reply = true;
                self.begin_shutdown();
            }
            Request::Start {
                authority,
                execution,
                scope,
                start,
                rules,
            } => self.handle_start(authority, execution, scope, start, rules),
            Request::Readopt {
                authority,
                execution,
                executor_instance_id,
                executor_store_id,
                pid,
                creation_ticks,
                incarnation,
                new_lease_id,
                committed_high_water_byte,
                preserved_stream_generation_id,
            } => self.handle_readopt(
                authority,
                execution,
                executor_instance_id,
                executor_store_id,
                pid,
                creation_ticks,
                incarnation,
                new_lease_id,
                committed_high_water_byte,
                preserved_stream_generation_id,
            ),
            Request::Renew(execution) => {
                let key = execution.generation_id.to_ascii_lowercase();
                let current_id = self.current.as_ref().map(|c| c.id).unwrap_or(0);
                let ok = self.controllers.get_mut(&key).is_some_and(|controller| {
                    same_launch(&controller.execution, &execution)
                        && same_live(&controller.execution, &execution)
                        && !controller.orphaned
                        && controller.owner_connection == current_id
                        && self.active.is_some()
                        && Instant::now() < controller.lease_deadline
                        && controller.exited.is_none()
                });
                if ok {
                    if let Some(controller) = self.controllers.get_mut(&key) {
                        controller.lease_deadline = Instant::now() + LEASE;
                    }
                    let _ = self.send_frame(
                        "renewed",
                        merge(
                            execution.fields(),
                            json!({"remainingLeaseMs":LEASE.as_millis() as u64}),
                        ),
                    );
                } else {
                    self.reject_control(&execution, "stale execution control");
                }
            }
            Request::StderrTake { execution, take_id } => {
                // Like an acknowledgement, a stale request is never an error:
                // only the live owner gets the text, anyone else an empty tail.
                let current_id = self.current.as_ref().map(|c| c.id).unwrap_or(0);
                let bytes = self
                    .controllers
                    .get(&execution.generation_id.to_ascii_lowercase())
                    .filter(|controller| {
                        same_live(&controller.execution, &execution)
                            && !controller.orphaned
                            && controller.owner_connection == current_id
                            && self.active.is_some()
                            && Instant::now() < controller.lease_deadline
                    })
                    .and_then(|controller| controller.errors.as_ref())
                    .map(|errors| errors.tail.take())
                    .unwrap_or_default();
                let _ = self.send_frame(
                    "stderr",
                    merge(execution.fields(), reply_fields(take_id, &bytes)),
                );
            }
            Request::OutputAck {
                execution,
                committed_high_water_byte,
            } => {
                let key = execution.generation_id.to_ascii_lowercase();
                let v6 = crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION;
                if let Some(controller) = self.controllers.get_mut(&key) {
                    if same_launch(&controller.execution, &execution)
                        && (!v6 || same_live(&controller.execution, &execution))
                        && (!v6
                            || (!controller.orphaned
                                && self
                                    .current
                                    .as_ref()
                                    .is_some_and(|c| c.id == controller.owner_connection)))
                    {
                        controller
                            .flow
                            .release(controller.retained.acknowledge(committed_high_water_byte));
                    }
                } else if let Some(record) = self.finals.get_mut(&key)
                    && same_final(&record.execution, &execution)
                {
                    if v6 && committed_high_water_byte > record.output.from {
                        let high = committed_high_water_byte.min(record.output.to);
                        let range = (high < record.output.to).then_some((high, record.output.to));
                        if self.store.set_final_range(&key, range).is_err() {
                            self.invalid_protocol();
                            return;
                        }
                    }
                    record
                        .flow
                        .release(record.output.acknowledge(committed_high_water_byte));
                    if record.output.from >= record.output.to {
                        self.finals.remove(&key);
                    }
                }
            }
            Request::CollectFinal {
                execution,
                committed_high_water_byte,
            } => {
                let key = execution.generation_id.to_ascii_lowercase();
                if let Some(record) = self.finals.get(&key)
                    && same_final(&record.execution, &execution)
                {
                    let position = committed_high_water_byte.max(record.output.from);
                    if position < record.output.to {
                        self.replays.push_back(Replay {
                            execution: record.execution.clone(),
                            position,
                            end: record.output.to,
                        });
                    }
                }
            }
            Request::RetireOrphan {
                authority,
                operation_id,
                operation_seq,
                generation_id,
                lease_id,
            } => self.handle_orphan_reconcile(
                authority,
                operation_id,
                operation_seq,
                generation_id,
                lease_id,
                true,
                _session,
            ),
            Request::ReconcileScope {
                authority,
                operation_id,
                operation_seq,
                generation_id,
                lease_id,
            } => self.handle_orphan_reconcile(
                authority,
                operation_id,
                operation_seq,
                generation_id,
                lease_id,
                false,
                _session,
            ),
            Request::Action { execution, action } => self.handle_action(execution, action),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_orphan_reconcile(
        &mut self,
        authority: Authority,
        operation_id: String,
        operation_seq: u64,
        generation_id: String,
        lease_id: String,
        retire_live_orphan: bool,
        session: &str,
    ) {
        if self.active.as_ref() != Some(&authority) || self.current.is_none() {
            self.invalid_protocol();
            return;
        }
        let matches_id = |exec: &Execution| {
            exec.operation_seq == operation_seq
                && exec.operation_id.eq_ignore_ascii_case(&operation_id)
                && exec.generation_id.eq_ignore_ascii_case(&generation_id)
                && exec.lease_id.eq_ignore_ascii_case(&lease_id)
        };
        let key = generation_id.to_ascii_lowercase();
        if let Some(controller) = self.controllers.get(&key) {
            if retire_live_orphan && controller.orphaned && matches_id(&controller.execution) {
                self.begin_close(&key);
                return;
            }
            let state = if controller.orphaned {
                "orphaned"
            } else {
                "running"
            };
            let _ = self.send_frame(
                "reconcile-unresolved",
                json!({
                    "operationId": operation_id,
                    "operationSeq": operation_seq,
                    "executionGenerationId": generation_id,
                    "leaseId": lease_id,
                    "state": state,
                }),
            );
            return;
        }
        let send_retired = |daemon: &mut Self| {
            let _ = daemon.send_frame(
                "orphan-retired",
                json!({
                    "operationId": operation_id,
                    "operationSeq": operation_seq,
                    "executionGenerationId": generation_id,
                    "leaseId": lease_id,
                    "proof": {
                        "executorConfirmed": true,
                        "kernelEmpty": true,
                        "resourcesJoined": true,
                        "launchEffectsFenced": true,
                    },
                }),
            );
        };
        match self.store.record_by_generation(&generation_id) {
            Ok(Some(record)) if matches_id(&record.execution) => {
                if record.state == "retired" && record.proof {
                    send_retired(self);
                } else if matches!(
                    record.state.as_str(),
                    "starting" | "running" | "exited" | "retiring" | "unresolved"
                ) && reconcile(&record, session).is_ok()
                    && self
                        .store
                        .transition(&record.execution.generation_id, "retired", None, true, None)
                        .is_ok()
                {
                    self.refresh_evidence();
                    send_retired(self);
                } else {
                    let _ = self.send_frame(
                        "reconcile-unresolved",
                        json!({
                            "operationId": operation_id,
                            "operationSeq": operation_seq,
                            "executionGenerationId": generation_id,
                            "leaseId": lease_id,
                            "state": record.state,
                        }),
                    );
                }
            }
            Ok(_) => {
                let _ = self.send_frame(
                    "reconcile-unresolved",
                    json!({
                        "operationId": operation_id,
                        "operationSeq": operation_seq,
                        "executionGenerationId": generation_id,
                        "leaseId": lease_id,
                        "state": "missing",
                    }),
                );
            }
            Err(()) => self.invalid_protocol(),
        }
    }

    fn handle_start(
        &mut self,
        authority: Authority,
        execution: Execution,
        scope: String,
        start: Start,
        rules: StartRules,
    ) {
        if self.active.as_ref() != Some(&authority) || self.current.is_none() {
            self.invalid_protocol();
            return;
        }
        let owner = self.current.as_ref().map(|c| c.id).unwrap_or(0);
        let overlap = match self.store.overlapping_record(&execution) {
            Ok(record) => record,
            Err(()) => {
                self.invalid_protocol();
                return;
            }
        };
        if let Some(record) = overlap {
            if record.state == "not-admitted"
                && same_execution(&record.execution, &execution)
                && record.scope == scope
            {
                let _ = self.send_frame("error", merge(execution.fields(), launch_refusal(true)));
            } else {
                self.invalid_protocol();
            }
            return;
        }
        let saturated = self.store.migration_id().is_none() && self.store.saturated;
        if saturated || execution.operation_seq <= self.store.highest_seq {
            if saturated {
                let _ = self.send_frame(
                    "error",
                    merge(
                        execution.fields(),
                        json!({"code":"launch","detail":"terminal launch failed"}),
                    ),
                );
                return;
            }
            self.invalid_protocol();
            return;
        }
        match self.store.scope_busy(&scope) {
            Ok(false) => (),
            _ => {
                self.invalid_protocol();
                return;
            }
        }
        // The PID is not known before fork. This is the shortest possible
        // persisted job name, so it cannot saturate before the actual PID
        // would. Admission checks the real job name again after the fork.
        let spawned = match self.store.has_capacity(&execution, &scope, "pgid:1") {
            Ok(true) => spawn_held(&start),
            Ok(false) if self.store.migration_id().is_some() => Err(()),
            Ok(false) => {
                let _ = self.send_frame("error", merge(execution.fields(), launch_refusal(false)));
                return;
            }
            Err(()) => {
                self.invalid_protocol();
                return;
            }
        };
        match spawned {
            Ok((spawned, mut gate)) => {
                let pid = spawned.pid();
                let creation = now_ms().max(1).to_string();
                let job = if crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
                {
                    format!(
                        "pgid:{pid}:{}",
                        execution.generation_id.to_ascii_lowercase()
                    )
                } else {
                    format!("pgid:{pid}")
                };
                match self
                    .store
                    .admit(&authority, &execution, &scope, &job, start.cols, start.rows)
                {
                    Ok(true) => {
                        if self
                            .store
                            .started(&execution.generation_id, pid, &creation)
                            .is_err()
                        {
                            kill_group(pid, libc::SIGKILL);
                            let _ = wait_for_pid(pid as i32);
                            self.invalid_protocol();
                            return;
                        }
                        self.refresh_evidence();
                        let key = execution.generation_id.to_ascii_lowercase();
                        let events = self.events_tx();
                        match start_controller(
                            execution.clone(),
                            spawned,
                            owner,
                            start.cols,
                            start.rows,
                            rules,
                            &events,
                        ) {
                            Ok(controller) => {
                                self.controllers.insert(key, controller);
                                if gate.write_all(&[1]).is_err() {
                                    self.invalid_protocol();
                                    return;
                                }
                                let fields = merge(
                                    execution.fields(),
                                    json!({"pid":pid,"creationTicks":creation,"cols":start.cols,"rows":start.rows,"outputByteCursor":0}),
                                );
                                let _ = self.send_frame("started", fields);
                            }
                            Err(()) => {
                                // The child is still behind the launch gate and cannot have descendants.
                                drop(gate);
                                kill_pid(pid, libc::SIGKILL);
                                if reap_child(pid as i32).is_err()
                                    || self
                                        .store
                                        .transition(
                                            &execution.generation_id,
                                            "retired",
                                            None,
                                            true,
                                            None,
                                        )
                                        .is_err()
                                {
                                    self.invalid_protocol();
                                    return;
                                }
                                self.refresh_evidence();
                                let _ = self.send_frame(
                                    "error",
                                    merge(
                                        execution.fields(),
                                        json!({"code":"launch","detail":"terminal launch failed"}),
                                    ),
                                );
                            }
                        }
                    }
                    Ok(false) => {
                        kill_group(pid, libc::SIGKILL);
                        let _ = wait_for_pid(pid as i32);
                        let _ = self.send_frame(
                            "error",
                            merge(
                                execution.fields(),
                                json!({"code":"launch","detail":"terminal launch failed"}),
                            ),
                        );
                    }
                    Err(()) => {
                        kill_group(pid, libc::SIGKILL);
                        let _ = wait_for_pid(pid as i32);
                        self.invalid_protocol();
                    }
                }
            }
            Err(()) => {
                let job = format!("pgid:0:{}", execution.generation_id.to_ascii_lowercase());
                match self
                    .store
                    .refuse(&authority, &execution, &scope, &job, start.cols, start.rows)
                {
                    Ok(recorded) => {
                        if recorded {
                            self.refresh_evidence();
                        }
                        let _ = self.send_frame(
                            "error",
                            merge(execution.fields(), launch_refusal(recorded)),
                        );
                    }
                    Err(()) => self.invalid_protocol(),
                }
            }
        }
    }

    fn events_tx(&self) -> EventSender {
        // The listener and connection threads hold clones of the same
        // sender; controllers need one too. The daemon keeps a dedicated
        // clone in a thread-local-free field set at construction time via
        // `controller_events` below.
        self.controller_events.clone()
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_readopt(
        &mut self,
        authority: Authority,
        execution: Execution,
        executor_instance_id: String,
        executor_store_id: String,
        pid: u32,
        creation_ticks: String,
        incarnation: u64,
        new_lease_id: String,
        committed_high_water_byte: u64,
        preserved_stream_generation_id: String,
    ) {
        let key = execution.generation_id.to_ascii_lowercase();
        let current_id = self.current.as_ref().map(|c| c.id).unwrap_or(0);
        let refused = |daemon: &mut Self| {
            daemon.reject_control(&execution, "stale execution control");
        };
        if self.active.as_ref() != Some(&authority)
            || incarnation != self.offered_incarnation
            || current_id == 0
            || executor_instance_id != self.instance
            || executor_store_id != self.store.store_id
        {
            refused(self);
            return;
        }
        let record = self
            .store
            .record_by_generation(&execution.generation_id)
            .ok()
            .flatten();
        let Some(record) = record else {
            refused(self);
            return;
        };
        let Some(controller) = self.controllers.get_mut(&key) else {
            refused(self);
            return;
        };
        if !controller.orphaned
            || Instant::now() >= controller.lease_deadline
            || record.state != "running"
            || record.pid != Some(pid)
            || record.creation.as_deref() != Some(creation_ticks.as_str())
            || !controller
                .execution
                .lease_id
                .eq_ignore_ascii_case(&execution.lease_id)
            || controller
                .stream_ids
                .contains(&execution.stream_id.to_ascii_lowercase())
            || !process_identity_live(pid)
        {
            refused(self);
            return;
        }
        let pid_for_closure = pid;
        let recorded = self.store.record_readoption(
            Readoption {
                authority: &authority,
                operation: &execution.operation_id,
                sequence: execution.operation_seq,
                generation: &execution.generation_id,
                old_lease: &execution.lease_id,
                new_lease: &new_lease_id,
                stream: &execution.stream_id,
            },
            || process_identity_live(pid_for_closure),
        );
        if recorded.is_err() {
            refused(self);
            return;
        }
        self.refresh_evidence();
        let Some(controller) = self.controllers.get_mut(&key) else {
            refused(self);
            return;
        };
        let preserved = controller.retained.from <= committed_high_water_byte
            && controller
                .execution
                .stream_id
                .eq_ignore_ascii_case(&preserved_stream_generation_id);
        let retained_from = controller.retained.from;
        let retained_to = controller.retained.to;
        let disconnect_byte = controller.retained.disconnect_byte;
        let replay_from = committed_high_water_byte.max(retained_from);
        let mut reply = execution.clone();
        reply.lease_id = new_lease_id.clone();
        if preserved {
            reply.stream_id = preserved_stream_generation_id.clone();
        } else {
            controller.execution.stream_id = execution.stream_id.clone();
        }
        controller.execution.lease_id = new_lease_id;
        controller
            .stream_ids
            .insert(execution.stream_id.to_ascii_lowercase());
        controller.orphaned = false;
        controller.owner_connection = current_id;
        controller.lease_deadline = Instant::now() + LEASE;
        controller.skip_before = Some(retained_to);
        let highest_input_seq = controller.next_input - 1;
        let (cols, rows) = (controller.cols, controller.rows);
        let replay_execution = controller.execution.clone();
        let frame = merge(
            reply.fields(),
            json!({"retainedFromByte":retained_from,"retainedToByte":retained_to,
                "disconnectByte":disconnect_byte,"replayFromByte":replay_from,
                "continuity":if preserved { "preserved" } else { "replaced" },
                "highestInputSeq":highest_input_seq,"cols":cols,"rows":rows}),
        );
        if self.send_frame("readopted", frame).is_err() {
            self.invalid_protocol();
            return;
        }
        if replay_from < retained_to {
            self.replays.push_back(Replay {
                execution: replay_execution,
                position: replay_from,
                end: retained_to,
            });
        }
    }

    fn handle_action(&mut self, execution: Execution, action: Action) {
        let key = execution.generation_id.to_ascii_lowercase();
        let current_id = self.current.as_ref().map(|c| c.id).unwrap_or(0);
        if !self.controllers.contains_key(&key) {
            // No live controller: a close against a terminal record is a
            // no-op, a stale lease is a scoped rejection, anything else
            // overlapping live evidence is protocol-invalid.
            match self.store.overlapping_record(&execution) {
                Ok(Some(record)) => {
                    if same_launch(&record.execution, &execution)
                        && !record
                            .execution
                            .lease_id
                            .eq_ignore_ascii_case(&execution.lease_id)
                    {
                        self.reject_control(&execution, "stale execution control");
                        return;
                    }
                    if matches!(action, Action::Close)
                        && record.state == "retired"
                        && same_execution(&record.execution, &execution)
                    {
                        return;
                    }
                    let live_overlap = !(same_execution(&record.execution, &execution)
                        && matches!(record.state.as_str(), "retired" | "not-admitted"));
                    if live_overlap {
                        self.invalid_protocol();
                    }
                }
                Ok(None) => (),
                Err(()) => self.invalid_protocol(),
            }
            return;
        }
        let launch_mismatch = self
            .controllers
            .get(&key)
            .is_some_and(|controller| !same_launch(&controller.execution, &execution));
        let stale = self.controllers.get(&key).is_some_and(|controller| {
            !same_live(&controller.execution, &execution)
                || self.active.is_none()
                || controller.orphaned
                || controller.owner_connection != current_id
                || Instant::now() >= controller.lease_deadline
        });
        if launch_mismatch {
            self.invalid_protocol();
            return;
        }
        if stale {
            self.reject_control(&execution, "stale execution control");
            return;
        }
        let Some(controller) = self.controllers.get_mut(&key) else {
            return;
        };
        match action {
            Action::Input { seq, bytes } => {
                if controller.exited.is_some() || controller.closing {
                    return;
                }
                if seq != controller.next_input {
                    self.reject_control(&execution, "stale execution control");
                    return;
                }
                controller.next_input += 1;
                if controller.input_outstanding_bytes + bytes.len() > MAX_INPUT_BYTES
                    || controller.input_outstanding_chunks >= MAX_INPUT_CHUNKS
                {
                    self.reject_control(&execution, "terminal input budget exhausted");
                    self.begin_close(&key);
                    return;
                }
                controller.input_outstanding_bytes += bytes.len();
                controller.input_outstanding_chunks += 1;
                if let Some(tx) = &controller.input_tx
                    && tx.send(bytes).is_err()
                {
                    self.begin_close(&key);
                }
            }
            Action::Resize { cols, rows } => {
                if controller.tty && controller.exited.is_none() && !controller.closing {
                    set_winsize(controller.reader.as_raw_fd(), cols, rows);
                    controller.cols = cols;
                    controller.rows = rows;
                }
            }
            Action::Pause => {
                if controller.exited.is_none() && !controller.closing {
                    controller.flow.paused.store(true, Ordering::Release);
                }
            }
            Action::Resume => {
                controller.flow.resume();
            }
            Action::Clear => {}
            Action::Close => {
                self.begin_close(&key);
            }
        }
    }

    fn process_replays(&mut self) {
        if self.current.is_none() {
            return;
        }
        for _ in 0..16 {
            let Some(mut replay) = self.replays.pop_front() else {
                return;
            };
            if replay.position >= replay.end {
                continue;
            }
            let limit = (replay.end - replay.position).min(REPLAY_CHUNK as u64) as usize;
            let key = replay.execution.generation_id.to_ascii_lowercase();
            let chunk = if let Some(controller) = self.controllers.get(&key) {
                controller.retained.copy_chunk(replay.position, limit)
            } else if let Some(record) = self.finals.get(&key) {
                record.output.copy_chunk(replay.position, limit)
            } else {
                (replay.position, Vec::new())
            };
            let (from, data) = chunk;
            if data.is_empty() {
                continue;
            }
            replay.position = from + data.len() as u64;
            let bytes = match crate::protocol::encode_output_frame(
                &self.identity,
                crate::protocol::framing(),
                &replay.execution,
                from,
                &data,
            ) {
                Ok(bytes) => bytes,
                Err(()) => {
                    self.invalid_protocol();
                    return;
                }
            };
            if self.send_encoded(bytes).is_err() {
                self.invalid_protocol();
                return;
            }
            if replay.position < replay.end {
                self.replays.push_front(replay);
            }
        }
    }

    fn tick(&mut self, session: &str) {
        // Lease expiry retires the execution through the close path.
        let expired: Vec<String> = self
            .controllers
            .iter()
            .filter(|(_, c)| !c.closing && c.exited.is_none() && Instant::now() >= c.lease_deadline)
            .map(|(k, _)| k.clone())
            .collect();
        for key in expired {
            self.begin_close(&key);
        }
        // Escalate SIGTERM to SIGKILL and enforce the closing deadline.
        let mut timed_out: Vec<String> = Vec::new();
        for (key, controller) in self.controllers.iter_mut() {
            if controller.closing
                && let Some(since) = controller.closing_since
            {
                if controller.retry_kill() && since.elapsed() >= KILL_ESCALATION {
                    controller.signal_custody(libc::SIGKILL);
                    controller.sigkill_sent = true;
                }
                if since.elapsed() >= DRAIN {
                    timed_out.push(key.clone());
                }
            }
        }
        for key in timed_out {
            if let Some(mut controller) = self.controllers.remove(&key) {
                let generation = controller.execution.generation_id.clone();
                let _ = self.store.transition(
                    &generation,
                    "unresolved",
                    None,
                    false,
                    Some("retirement deadline exceeded"),
                );
                let v6 = crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION;
                if v6 {
                    let _ = self.store.mark_final_gap(&generation);
                }
                let fields = merge(
                    controller.execution.fields(),
                    json!({"code":"retirement","detail":"retirement deadline exceeded"}),
                );
                let _ = self.send_frame("error", fields);
                controller.flow.stop();
                let retained = std::mem::replace(&mut controller.retained, Retained::new());
                if retained.len() > 0 && !v6 {
                    self.finals.insert(
                        key.clone(),
                        FinalRecord {
                            flow: Arc::clone(&controller.flow),
                            execution: controller.execution.clone(),
                            output: retained,
                        },
                    );
                }
            }
            self.fatal = true;
            self.begin_shutdown();
        }
        // Finish controllers whose process and output stream are done and
        // whose process group is empty. Defer while a v6 recovery snapshot is
        // in flight before `open` so an orphan finishing mid-transfer neither
        // invalidates the snapshot revision nor drops its `orphan-retired` frame.
        let done: Vec<String> = if self.recovery.is_some() && self.active.is_none() && !self.ending
        {
            Vec::new()
        } else {
            self.controllers
                .iter()
                .filter(|(_, c)| c.exited.is_some() && c.reader_eof)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for key in done {
            let empty = self
                .controllers
                .get_mut(&key)
                .is_some_and(Controller::custody_empty);
            if empty {
                if crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
                {
                    let Some(controller) = self.controllers.get_mut(&key) else {
                        continue;
                    };
                    controller.flow.stop();
                    drop(controller.input_tx.take());
                    #[cfg(any(target_os = "linux", target_os = "macos"))]
                    drop(controller.session.reap.take());
                    if [
                        &controller.reader_thread,
                        &controller.waiter_thread,
                        &controller.input_thread,
                    ]
                    .iter()
                    .any(|thread| thread.as_ref().is_some_and(|thread| !thread.is_finished()))
                    {
                        continue;
                    }
                }
                self.finish_controller(key);
            } else if let Some(controller) = self.controllers.get_mut(&key)
                && controller.retry_kill()
            {
                controller.signal_custody(libc::SIGKILL);
                controller.sigkill_sent = true;
            }
        }
        self.process_replays();
        // Barrier: classify prior-boot evidence, then publish inventory.
        if !self.barrier_sent
            && self.current.is_some()
            && let Some(authority) = self.offered.clone()
        {
            match self.classify(session) {
                Ok(true) => (),
                Ok(false) => return,
                Err(()) => {
                    self.fatal = true;
                    self.begin_shutdown();
                    return;
                }
            }
            if crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION {
                let binding = crate::recovery::SnapshotBinding {
                    root_id: self.identity.root_id.clone(),
                    authority,
                    executor_instance_id: self.instance.clone(),
                    incarnation: self.offered_incarnation,
                    snapshot_id: Uuid::new_v4().to_string(),
                };
                match crate::recovery::RecoverySnapshot::begin(&self.store, binding) {
                    Ok(snapshot) => {
                        self.recovery_at = Instant::now();
                        let frame = snapshot.begin_frame();
                        if self.send_frame("inventory-begin", frame).is_err() {
                            self.invalid_protocol();
                            return;
                        }
                        self.recovery = Some(snapshot);
                        self.barrier_sent = true;
                    }
                    Err(()) => self.invalid_protocol(),
                }
                return;
            }
            match self.inventory() {
                Ok(inventory) => {
                    if self
                        .send_frame("barrier", merge(authority.fields(), inventory))
                        .is_err()
                    {
                        self.invalid_protocol();
                        return;
                    }
                    self.barrier_sent = true;
                }
                Err(()) => {
                    self.invalid_protocol();
                }
            }
        }
    }

    fn finished(&self) -> bool {
        if !self.ending || !self.controllers.is_empty() {
            return false;
        }
        match &self.current {
            None => true,
            Some(connection) => {
                connection.writer_done.load(Ordering::Acquire)
                    || connection.written.load(Ordering::Acquire)
                        >= connection.sent.load(Ordering::Acquire)
            }
        }
    }

    fn event_wait(&self) -> Option<Duration> {
        if self.ending
            || !self.replays.is_empty()
            || (self.current.is_some() && !self.barrier_sent)
            || self
                .controllers
                .values()
                .any(|c| c.closing || c.exited.is_some())
        {
            return Some(POLL);
        }
        self.controllers
            .values()
            .map(|c| c.lease_deadline)
            .min()
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
    }

    fn run(&mut self, session: &str) -> bool {
        let mut last_tick = Instant::now();
        self.refresh_evidence();
        loop {
            let received = if let Some(wait) = self.event_wait() {
                match self.events.recv_timeout(wait) {
                    Ok(event) => Some(event),
                    Err(mpsc::RecvTimeoutError::Timeout) => None,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        self.fatal = true;
                        self.refresh_evidence();
                        break;
                    }
                }
            } else {
                match self.events.recv() {
                    Ok(event) => Some(event),
                    Err(_) => {
                        self.fatal = true;
                        self.refresh_evidence();
                        break;
                    }
                }
            };
            let is_control_or_exit = match received {
                Some(event) => {
                    let ctrl = !matches!(event, MainEvent::Output { .. });
                    self.handle_event(event, session);
                    ctrl
                }
                None => true,
            };
            if self.fatal {
                self.begin_shutdown();
            }
            if is_control_or_exit
                || self.ending
                || !self.replays.is_empty()
                || !self.barrier_sent
                || last_tick.elapsed() >= POLL
            {
                self.refresh_evidence();
                self.tick(session);
                last_tick = Instant::now();
            }
            if self.ending && self.controllers.is_empty() && !self.instance_closed {
                self.instance_closed = true;
                self.fatal |= self.store.close_instance(&self.instance).is_err();
                self.refresh_evidence();
            }
            if self.ending
                && self.controllers.is_empty()
                && self.shutdown_reply
                && !self.fatal
                && !self.shutdown_sent
            {
                self.fatal |= self.send_frame("shutdown-complete", json!({})).is_err();
                self.shutdown_sent = true;
            }
            if self.finished() {
                return !self.fatal;
            }
            if self.ending
                && self
                    .ending_deadline
                    .is_some_and(|deadline| Instant::now() >= deadline)
            {
                for controller in self.controllers.values() {
                    let _ = self.store.transition(
                        &controller.execution.generation_id,
                        "unresolved",
                        None,
                        false,
                        Some("retirement deadline exceeded"),
                    );
                }
                return false;
            }
        }
        false
    }

    fn handle_event(&mut self, event: MainEvent, session: &str) {
        match event {
            MainEvent::Connected {
                id,
                shutdown,
                authority,
                incarnation,
                writer,
                written,
                sent,
                writer_done,
            } => {
                self.orphan_all();
                self.current = Some(Connection {
                    id,
                    shutdown,
                    writer,
                    written,
                    sent,
                    writer_done,
                });
                self.offered = Some(authority);
                self.offered_incarnation = incarnation;
                self.active = None;
                self.barrier_sent = false;
                self.recovery = None;
                self.classify_after = 0;
                if crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
                {
                    let Some(authority) = self.offered.as_ref() else {
                        return;
                    };
                    if self.store.open_incarnation(authority, incarnation).is_err() {
                        self.current = None;
                        self.offered = None;
                        return;
                    }
                    self.refresh_evidence();
                }
            }
            MainEvent::Request { id, request } => {
                if self.current.as_ref().is_some_and(|c| c.id == id) {
                    self.handle_request(*request, session);
                }
            }
            MainEvent::Disconnected { id } => {
                if self.current.as_ref().is_some_and(|c| c.id == id) {
                    self.orphan_all();
                    self.current = None;
                    self.active = None;
                    self.offered = None;
                    self.barrier_sent = false;
                    self.recovery = None;
                }
            }
            MainEvent::Protocol { id } => {
                if self.current.as_ref().is_some_and(|c| c.id == id) {
                    self.invalid_protocol();
                }
            }
            MainEvent::Output {
                generation,
                from,
                data,
            } => self.handle_output(&generation, from, data),
            MainEvent::Eof { generation } => {
                if let Some(controller) = self.controllers.get_mut(&generation) {
                    controller.reader_eof = true;
                }
                self.flush_exited(&generation);
            }
            MainEvent::Exited { generation, code } => self.handle_exited(&generation, code),
            MainEvent::InputWritten { generation, bytes } => {
                if let Some(controller) = self.controllers.get_mut(&generation) {
                    controller.input_outstanding_bytes =
                        controller.input_outstanding_bytes.saturating_sub(bytes);
                    controller.input_outstanding_chunks =
                        controller.input_outstanding_chunks.saturating_sub(1);
                }
            }
        }
    }
}

fn start_controller(
    execution: Execution,
    spawned: SpawnedStdio,
    owner_connection: u64,
    cols: u16,
    rows: u16,
    rules: StartRules,
    events: &EventSender,
) -> Result<Controller, ()> {
    let generation = execution.generation_id.to_ascii_lowercase();
    let (pid, reader, writer, tty, errors) = spawned.into_parts()?;
    let reader_master = reader.try_clone().map_err(|_| ())?;
    let errors = errors.map(drain_stderr).transpose()?;
    let write_master = writer;
    let flow = Arc::new(ReaderFlow::new(&events.shared.budget));

    let reader_events = events.clone();
    let reader_generation = generation.clone();
    let reader_flow = Arc::clone(&flow);
    let reader_thread = thread::spawn(move || {
        let mut input = reader_master;
        let fd = input.as_raw_fd();
        let mut buffer = vec![0u8; OUTPUT_CHUNK];
        let mut cursor: u64 = 0;
        let mut last_send: Option<Instant> = None;
        loop {
            if !reader_flow.reserve(0) {
                break;
            }
            match input.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    let mut filled = n;
                    let mut saw_eof = false;
                    if filled < OUTPUT_CHUNK && !reader_flow.stopped.load(Ordering::Acquire) {
                        let burst_deadline = last_send
                            .filter(|t| t.elapsed() < Duration::from_millis(8))
                            .map(|_| Instant::now() + Duration::from_millis(2));
                        while filled < OUTPUT_CHUNK && !reader_flow.stopped.load(Ordering::Acquire)
                        {
                            let timeout_ms: libc::c_int = if let Some(deadline) = burst_deadline {
                                let now = Instant::now();
                                if now >= deadline {
                                    break;
                                }
                                i32::try_from((deadline - now).as_millis().clamp(1, 2)).unwrap_or(2)
                            } else {
                                0
                            };
                            let mut pfd = libc::pollfd {
                                fd,
                                events: libc::POLLIN,
                                revents: 0,
                            };
                            let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                            if rc < 0 {
                                if std::io::Error::last_os_error().raw_os_error()
                                    == Some(libc::EINTR)
                                {
                                    continue;
                                }
                                break;
                            }
                            if rc == 0 || (pfd.revents & libc::POLLIN) == 0 {
                                break;
                            }
                            match input.read(&mut buffer[filled..]) {
                                Ok(0) => {
                                    saw_eof = true;
                                    break;
                                }
                                Ok(more) => filled += more,
                                Err(error) if error.raw_os_error() == Some(libc::EINTR) => continue,
                                Err(_) => {
                                    saw_eof = true;
                                    break;
                                }
                            }
                        }
                    }
                    if !reader_flow.reserve(filled) {
                        break;
                    }
                    let from = cursor;
                    cursor += filled as u64;
                    if reader_events
                        .send(MainEvent::Output {
                            generation: reader_generation.clone(),
                            from,
                            data: buffer[..filled].to_vec(),
                        })
                        .is_err()
                    {
                        return;
                    }
                    last_send = Some(Instant::now());
                    if saw_eof {
                        break;
                    }
                }
                Err(error) if error.raw_os_error() == Some(libc::EINTR) => continue,
                Err(_) => break,
            }
        }
        let _ = reader_events.send(MainEvent::Eof {
            generation: reader_generation,
        });
    });

    let waiter_events = events.clone();
    let waiter_generation = generation.clone();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let (session, reap, valid) = {
        let (tx, rx) = mpsc::channel();
        let valid = Arc::new(AtomicBool::new(true));
        (
            CustodySession {
                valid: Arc::clone(&valid),
                reap: Some(tx),
                failed: false,
                last_check: None,
                empty_checks: 0,
                last_kill: None,
            },
            rx,
            valid,
        )
    };
    let waiter_thread = thread::spawn(move || {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let code = match wait_for_exit_unreaped(pid as i32) {
                Ok(code) => code,
                Err(_) => {
                    valid.store(false, Ordering::Release);
                    127
                }
            };
            let _ = waiter_events.send(MainEvent::Exited {
                generation: waiter_generation,
                code,
            });
            let _ = reap.recv();
            valid.store(false, Ordering::Release);
            let _ = wait_for_pid(pid as i32);
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let (code, _) = wait_for_pid(pid as i32);
            let _ = waiter_events.send(MainEvent::Exited {
                generation: waiter_generation,
                code,
            });
        }
    });

    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>();
    let input_events = events.clone();
    let input_generation = generation.clone();
    let input_thread = thread::spawn(move || {
        let mut output = write_master;
        while let Ok(bytes) = input_rx.recv() {
            let len = bytes.len();
            if output.write_all(&bytes).is_err() {
                break;
            }
            let _ = input_events.send(MainEvent::InputWritten {
                generation: input_generation.clone(),
                bytes: len,
            });
        }
    });

    Ok(Controller {
        stream_ids: HashSet::from([execution.stream_id.to_ascii_lowercase()]),
        execution,
        pid,
        reader,
        tty,
        input_tx: Some(input_tx),
        reader_thread: Some(reader_thread),
        waiter_thread: Some(waiter_thread),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        session,
        input_thread: Some(input_thread),
        errors,
        retained: Retained::new(),
        osc: TerminalOsc::new(),
        rules: TerminalRules::new(rules),
        flow,
        orphaned: false,
        owner_connection,
        lease_deadline: Instant::now() + LEASE,
        next_input: 1,
        input_outstanding_bytes: 0,
        input_outstanding_chunks: 0,
        cols,
        rows,
        exited: None,
        exited_sent: false,
        reader_eof: false,
        closing: false,
        closing_since: None,
        sigkill_sent: false,
        skip_before: None,
    })
}

fn reject(output: &mut UnixStream, reason: &str) {
    let frame = json!({"type":"connect-reject", "reason":reason, "detail":"Connection rejected"});
    let _ = writeln!(output, "{frame}");
    let _ = output.flush();
}

struct HandshakeReader {
    stream: UnixStream,
    deadline: Option<Instant>,
}

impl Read for HandshakeReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if let Some(deadline) = self.deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(std::io::ErrorKind::TimedOut.into());
            }
            self.stream.set_read_timeout(Some(remaining))?;
        }
        self.stream.read(buf)
    }
}

fn connection_thread(
    stream: UnixStream,
    id: u64,
    provisioning: Arc<v3::Provisioning>,
    evidence: Arc<Mutex<Evidence>>,
    handshakes: Arc<Mutex<Handshakes>>,
    stopping: Arc<AtomicBool>,
    events: EventSender,
) {
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let Ok(mut write_half) = stream.try_clone() else {
        return;
    };
    let Ok(shutdown) = stream.try_clone() else {
        return;
    };
    if write_half
        .set_write_timeout(Some(HANDSHAKE_TIMEOUT))
        .is_err()
    {
        return;
    }
    let mut input = BufReader::new(HandshakeReader {
        stream,
        deadline: Some(deadline),
    });
    let snapshot = evidence
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_else(|_| Evidence {
            store_id: String::new(),
            boot_id: String::new(),
            creation_ticks: "1".into(),
            highest_epoch: 0,
            highest_incarnation: 0,
            authority: None,
            highest_seq: 0,
        });
    let nonce = {
        let mut state = handshakes.lock().unwrap_or_else(|error| error.into_inner());
        match state.nonce() {
            Ok(value) => value,
            Err(()) => {
                reject(&mut write_half, "authentication");
                return;
            }
        }
    };
    let mut challenge = json!({"type":"server-challenge", "executorInstanceId":provisioning.executor_instance_id,
        "executorStoreId":snapshot.store_id, "executorVersion":env!("CARGO_PKG_VERSION"),
        "pipeEndpoint":provisioning.endpoint, "protocolVersion":provisioning.protocol_version, "serverNonce":nonce,
        "pid":std::process::id(), "creationTicks":snapshot.creation_ticks, "bootId":snapshot.boot_id, "highestAcceptedEpoch":snapshot.highest_epoch,
        "highestAdmittedOperationSeq":snapshot.highest_seq, "capabilities":v3::capabilities(provisioning.protocol_version)});
    if let Some(id) = &provisioning.migration_id {
        challenge["migrationId"] = json!(id);
    }
    let challenge = challenge.to_string();
    if writeln!(write_half, "{challenge}")
        .and_then(|()| write_half.flush())
        .is_err()
    {
        return;
    }
    let connect = match crate::protocol::read_frame(&mut input) {
        Ok(Some(bytes)) => match v3::Connect::parse(&bytes) {
            Ok(value) => value,
            Err(()) => {
                reject(&mut write_half, "protocol");
                return;
            }
        },
        _ => {
            reject(&mut write_half, "protocol");
            return;
        }
    };
    let proof = {
        if stopping.load(Ordering::Acquire) {
            reject(&mut write_half, "authentication");
            return;
        }
        let current = evidence
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let mut state = handshakes.lock().unwrap_or_else(|error| error.into_inner());
        match state.authenticate(
            &provisioning,
            &connect,
            challenge.as_bytes(),
            current.highest_epoch,
            current.authority.as_deref(),
            current.highest_incarnation,
        ) {
            Ok(proof) => proof,
            Err(reason) => {
                reject(&mut write_half, reason);
                return;
            }
        }
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero()
        || write_half.set_write_timeout(Some(remaining)).is_err()
        || writeln!(
            write_half,
            "{}",
            json!({"type":"connect-accept","serverProof":hex(&proof)})
        )
        .and_then(|()| write_half.flush())
        .is_err()
    {
        let _ = events.send(MainEvent::Disconnected { id });
        return;
    }
    input.get_mut().deadline = None;
    if input.get_ref().stream.set_read_timeout(None).is_err()
        || write_half.set_write_timeout(None).is_err()
    {
        return;
    }
    let (writer_tx, writer_rx) =
        if provisioning.protocol_version == crate::protocol::INVENTORY_PROTOCOL_VERSION {
            crossbeam_channel::bounded::<Vec<u8>>(16)
        } else {
            crossbeam_channel::unbounded::<Vec<u8>>()
        };
    let written = Arc::new(AtomicU64::new(0));
    let sent = Arc::new(AtomicU64::new(0));
    let writer_done = Arc::new(AtomicBool::new(false));
    {
        let writer_written = written.clone();
        let writer_flag = writer_done.clone();
        thread::spawn(move || {
            let mut output = write_half;
            for frame in writer_rx {
                if output
                    .write_all(&frame)
                    .and_then(|()| output.flush())
                    .is_err()
                {
                    break;
                }
                writer_written.fetch_add(1, Ordering::AcqRel);
            }
            let _ = output.shutdown(std::net::Shutdown::Both);
            writer_flag.store(true, Ordering::Release);
        });
    }
    if events
        .send(MainEvent::Connected {
            id,
            shutdown,
            authority: connect.authority,
            incarnation: connect.incarnation,
            writer: ConnectionWriter(writer_tx),
            written,
            sent,
            writer_done,
        })
        .is_err()
    {
        return;
    }
    loop {
        let event = match crate::protocol::read_frame(&mut input) {
            Ok(Some(bytes)) => match v3::parse(&bytes, &provisioning.root_id) {
                Ok(request) => MainEvent::Request {
                    id,
                    request: Box::new(request.into()),
                },
                Err(()) => MainEvent::Protocol { id },
            },
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                MainEvent::Protocol { id }
            }
            _ => MainEvent::Disconnected { id },
        };
        let terminal = !matches!(event, MainEvent::Request { .. });
        if events.send(event).is_err() || terminal {
            return;
        }
    }
}

fn accept_control(listener: &UnixListener) -> std::io::Result<UnixStream> {
    #[cfg(target_os = "macos")]
    let _accept = {
        // Wait without holding up launches. The actual accept is nonblocking
        // in case the peer disconnects between readiness and taking the lock.
        let mut wait = libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: the listener and the single pollfd stay live for the call.
        if unsafe { libc::poll(&mut wait, 1, -1) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
        CONTROL_ACCEPT.lock().unwrap_or_else(|e| e.into_inner())
    };
    listener.accept().map(|(stream, _)| stream)
}

fn listener_thread(
    listener: UnixListener,
    provisioning: Arc<v3::Provisioning>,
    evidence: Arc<Mutex<Evidence>>,
    handshakes: Arc<Mutex<Handshakes>>,
    stopping: Arc<AtomicBool>,
    events: EventSender,
) {
    let mut next_id: u64 = 1;
    let connections = Arc::new(());
    while !stopping.load(Ordering::Acquire) {
        match accept_control(&listener) {
            Ok(stream) => {
                if stopping.load(Ordering::Acquire) {
                    break;
                }
                if Arc::strong_count(&connections) > crate::protocol::MAX_CONNECTIONS {
                    continue;
                }
                let connection_guard = Arc::clone(&connections);
                let _ = stream.set_nonblocking(false);
                let id = next_id;
                next_id = next_id.wrapping_add(1).max(1);
                let thread_provisioning = provisioning.clone();
                let thread_evidence = evidence.clone();
                let thread_handshakes = handshakes.clone();
                let thread_stopping = stopping.clone();
                let thread_events = events.clone();
                thread::spawn(move || {
                    let _connection = connection_guard;
                    connection_thread(
                        stream,
                        id,
                        thread_provisioning,
                        thread_evidence,
                        thread_handshakes,
                        thread_stopping,
                        thread_events,
                    );
                });
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::Interrupted
                        | std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::ConnectionReset
                ) =>
            {
                continue;
            }
            Err(_) => break,
        }
    }
}

pub fn serve(provisioning: v3::Provisioning, path: PathBuf) -> bool {
    let instance = provisioning.executor_instance_id.clone();
    let Ok(identity) = Identity::new(provisioning.root_id.clone()) else {
        return false;
    };
    let boot = Uuid::new_v4().to_string();
    let creation = now_ms().max(1).to_string();
    let session = match posix_session_identity() {
        Ok(session) => session,
        Err(()) => return false,
    };
    let initialize = || -> Result<Store, StoreOpenError> {
        let store = if let Some(migration) = &provisioning.migration_id {
            Store::open_v6(
                &path,
                &identity.root_id,
                provisioning.create,
                &instance,
                &boot,
                (std::process::id(), &creation),
                &session,
                migration,
            )?
        } else {
            Store::open(
                &path,
                &identity.root_id,
                provisioning.create,
                &instance,
                &boot,
                (std::process::id(), &creation),
                &session,
            )?
        };
        for (prior, pid, _ticks, _prior_session) in store.unclosed_instances(&instance)? {
            if process_alive(pid) {
                return Err(StoreOpenError::Invalid);
            }
            store.close_instance(&prior)?;
        }
        Ok(store)
    };
    let mut store = match initialize() {
        Ok(store) => store,
        Err(error) => {
            let detail = match error {
                StoreOpenError::Busy => "executor store busy",
                StoreOpenError::Invalid => "executor store unavailable",
            };
            let frame = identity.frame("error", json!({"code":"control","detail":detail}));
            let _ = writeln!(std::io::stdout().lock(), "{frame}");
            return false;
        }
    };
    if (provisioning.migration_id.is_none() && store.enable_readoption().is_err())
        || store.bind_incarnation_instance(&instance).is_err()
    {
        return false;
    }
    let evidence = Arc::new(Mutex::new(Evidence {
        store_id: store.store_id.clone(),
        boot_id: boot.clone(),
        creation_ticks: creation.clone(),
        highest_epoch: store.highest_epoch,
        highest_incarnation: store.highest_incarnation,
        authority: store.authority.clone(),
        highest_seq: store.highest_seq,
    }));
    let endpoint = PathBuf::from(&provisioning.endpoint);
    if let Some(parent) = endpoint.parent()
        && !parent.as_os_str().is_empty()
    {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::remove_file(&endpoint);
    let listener = match UnixListener::bind(&endpoint) {
        Ok(listener) => listener,
        Err(_) => return false,
    };
    #[cfg(target_os = "macos")]
    if listener.set_nonblocking(true).is_err() {
        let _ = std::fs::remove_file(&endpoint);
        return false;
    }
    let _ = std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600));
    let (events_tx, events_rx) = event_queue();
    let stopping = Arc::new(AtomicBool::new(false));
    let handshakes = Arc::new(Mutex::new(Handshakes::default()));
    let provisioning_arc = Arc::new(provisioning);
    {
        let listener_provisioning = provisioning_arc.clone();
        let listener_evidence = evidence.clone();
        let listener_handshakes = handshakes.clone();
        let listener_stopping = stopping.clone();
        let listener_events = events_tx.clone();
        thread::spawn(move || {
            listener_thread(
                listener,
                listener_provisioning,
                listener_evidence,
                listener_handshakes,
                listener_stopping,
                listener_events,
            );
        });
    }
    let mut ready = identity.frame(
        "service-ready",
        json!({"executorVersion":env!("CARGO_PKG_VERSION"),
            "protocolVersion":provisioning_arc.protocol_version,"platform":crate::platform(),"arch":crate::arch(),"pid":std::process::id(),"creationTicks":creation,
            "bootId":boot,"executorInstanceId":instance,"executorStoreId":store.store_id,
            "highestAcceptedEpoch":store.highest_epoch,"highestAdmittedOperationSeq":store.highest_seq,
            "capabilities":v3::capabilities(provisioning_arc.protocol_version)}),
    );
    if let Some(id) = &provisioning_arc.migration_id {
        ready["migrationId"] = json!(id);
    }
    if writeln!(std::io::stdout().lock(), "{ready}").is_err() {
        stopping.store(true, Ordering::Release);
        let _ = std::fs::remove_file(&endpoint);
        return false;
    }
    let mut daemon = Daemon {
        store,
        identity,
        instance: instance.clone(),
        evidence,
        events: events_rx,
        controller_events: events_tx,
        controllers: HashMap::new(),
        finals: HashMap::new(),
        replays: VecDeque::new(),
        current: None,
        offered: None,
        offered_incarnation: 0,
        active: None,
        barrier_sent: false,
        recovery: None,
        recovery_at: Instant::now(),
        classify_after: 0,
        ending: false,
        fatal: false,
        shutdown_reply: false,
        shutdown_sent: false,
        instance_closed: false,
        ending_deadline: None,
        stopping: stopping.clone(),
    };
    let ok = daemon.run(&session);
    stopping.store(true, Ordering::Release);
    let _ = std::os::unix::net::UnixStream::connect(&endpoint);
    let _ = std::fs::remove_file(&endpoint);
    ok
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use poracode_terminal::{OscEvent, TerminalStatus};

    #[test]
    fn hmac_matches_an_independent_sha256_vector() {
        let result = hmac_sha256(&[0x0b; 32], b"Hi There");
        assert_eq!(
            hex(&result),
            "198a607eb44bfbc69903a0f1cf2bbdc5ba0aa3f3d9ae3c1c7a3b1696a0b68cf7"
        );
        assert_eq!(
            hex(&hmac_sha256(&[0; 32], b"")),
            "b613679a0814d9ec772f95d778c35fc5ff1697c493715653c6c712144292c5ad"
        );
    }

    #[test]
    fn only_a_recorded_refusal_claims_non_admission() {
        assert_eq!(
            launch_refusal(false),
            json!({"code":"launch","detail":"terminal launch failed"})
        );
        assert_eq!(
            launch_refusal(true),
            json!({"code":"launch","detail":"terminal launch not admitted"})
        );
    }

    #[test]
    fn cancelled_launch_gate_prevents_pty_and_pipe_exec() -> Result<(), &'static str> {
        for mode in [StartMode::Pty, StartMode::Pipe] {
            let start = Start {
                command: "/bin/sh".into(),
                args: vec!["-c".into(), "exit 42".into()],
                cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                env: Default::default(),
                cols: 80,
                rows: 24,
                mode,
            };
            let (spawned, gate) = spawn_held(&start).unwrap();
            // Only drop the parent's writer. EOF also requires the child to
            // have closed its own copy before waiting for admission.
            drop(gate);
            let pid = spawned.pid() as i32;
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut status = 0;
            loop {
                // SAFETY: this test is the only owner and reaper of this PID.
                let result = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                if result == pid {
                    break;
                }
                if result < 0 {
                    assert_eq!(
                        std::io::Error::last_os_error().raw_os_error(),
                        Some(libc::EINTR)
                    );
                }
                if Instant::now() >= deadline {
                    kill_pid(spawned.pid(), libc::SIGKILL);
                    let _ = reap_child(pid);
                    return Err("child did not exit after losing the launch gate");
                }
                thread::sleep(POLL);
            }
            assert_eq!(decode_status(status), (127, None));
        }
        Ok(())
    }

    #[test]
    fn spawn_echoes_on_a_pty_and_resizes() {
        let start = Start {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf 'cols-test'; read line; printf \"got:%s\" \"$line\"".into(),
            ],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pty,
        };
        let spawned = spawn_posix_pty(&start).unwrap();
        assert!(spawned.pid > 0);
        let deadline = Instant::now() + Duration::from_secs(2);
        while unsafe { libc::getpgid(spawned.pid as i32) } != spawned.pid as i32 {
            assert!(Instant::now() < deadline, "child never became group leader");
            thread::sleep(Duration::from_millis(5));
        }
        set_winsize(spawned.master.as_raw_fd(), 100, 40);
        let mut master = spawned.master;
        master.write_all(b"hello\n").unwrap();
        let mut output = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            match master.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    output.extend_from_slice(&buffer[..n]);
                    if output.windows(9).any(|w| w == b"got:hello") {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        assert!(String::from_utf8_lossy(&output).contains("got:hello"));
        let (code, _) = wait_for_pid(spawned.pid as i32);
        assert_eq!(code, 0);
    }

    #[test]
    fn live_pty_output_extracts_osc_title_cwd_and_program_status() {
        let start = Start {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf '\\033]0;Build\\007\\033]7;file://host/work/project\\007\\033]7501;state=working:app=demo\\033\\\\visible\\n'".into(),
            ],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pty,
        };
        let spawned = spawn_posix_pty(&start).unwrap();
        let mut master = spawned.master;
        let mut retained = Retained::new();
        let mut osc = TerminalOsc::new();
        let mut events = Vec::new();
        let mut cursor = 0u64;
        let mut buffer = [0u8; 1024];
        loop {
            match master.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk =
                        append_and_scan(&mut retained, &mut osc, cursor, &buffer[..n]).unwrap();
                    cursor += n as u64;
                    events.extend(chunk.events);
                }
                Err(error) if error.raw_os_error() == Some(libc::EINTR) => continue,
                Err(_) => break,
            }
        }
        let _ = wait_for_pid(spawned.pid as i32);
        assert!(
            events.contains(&OscEvent::Title {
                code: 0,
                text: "Build".to_string()
            }),
            "OSC 0 title is extracted from live PTY output: {events:?}"
        );
        assert!(
            events.contains(&OscEvent::Cwd {
                path: "/work/project".to_string()
            }),
            "OSC 7 cwd is extracted from live PTY output: {events:?}"
        );
        assert!(
            events.contains(&OscEvent::ProgramStatus {
                code: 7501,
                state: poracode_terminal::OscProgramState::Working,
                kind: None,
                app: Some("demo".to_string())
            }),
            "OSC 7501 program status is extracted from live PTY output: {events:?}"
        );
        assert_eq!(osc.latest_title.as_deref(), Some("Build"));
        assert_eq!(osc.latest_cwd.as_deref(), Some("/work/project"));
        assert_eq!(retained.to, cursor, "retention and PTY cursor agree");
    }

    fn live_status_rules() -> StartRules {
        let mut fields = json!({
            "statusRules": [{
                "id": "ready",
                "status": "needs_reply",
                "attention": "needs_reply",
                "priority": 10,
                "condition": "always",
                "kind": "regex",
                "pattern": "^ready-for-prompt",
                "hints": {"corroborated": true}
            }],
            "autoResponseRules": [{
                "id": "confirm",
                "response": "yes\n",
                "priority": 5,
                "condition": "needs_reply",
                "kind": "substring",
                "pattern": "ready-for-prompt"
            }]
        })
        .as_object()
        .cloned()
        .unwrap();
        crate::protocol::take_start_rules(&mut fields).unwrap()
    }

    #[test]
    fn live_pty_output_triggers_status_and_auto_response_frames() {
        let identity = Identity::new("3b241101-e2bb-4255-8caf-4136c566a962".to_owned()).unwrap();
        let execution = Execution {
            operation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            operation_seq: 1,
            generation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            lease_id: "3b241101-e2bb-4255-8caf-4136c566a964".into(),
            stream_id: "3b241101-e2bb-4255-8caf-4136c566a965".into(),
        };
        let start = Start {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf '\\033[32mready-for-prompt\\033[0m\\n'".into(),
            ],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pty,
        };
        let mut rules = TerminalRules::new(live_status_rules());
        let spawned = spawn_posix_pty(&start).unwrap();
        let mut master = spawned.master;
        let mut retained = Retained::new();
        let mut osc = TerminalOsc::new();
        let mut stripped = String::new();
        let mut status_match = None;
        let mut auto_response_match = None;
        let mut cursor = 0u64;
        let mut buffer = [0u8; 1024];
        loop {
            match master.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    // The daemon evaluates each chunk; accumulating here makes
                    // the test independent of where the PTY read boundary lands.
                    let scanned =
                        append_and_scan(&mut retained, &mut osc, cursor, &buffer[..n]).unwrap();
                    cursor += n as u64;
                    stripped.push_str(&scanned.text);
                    let (status, auto_response) = rules.evaluate(&stripped);
                    if status.is_some() {
                        status_match = status;
                    }
                    if auto_response.is_some() {
                        auto_response_match = auto_response;
                    }
                    if status_match.is_some() && auto_response_match.is_some() {
                        break;
                    }
                }
                Err(error) if error.raw_os_error() == Some(libc::EINTR) => continue,
                Err(_) => break,
            }
        }
        let _ = wait_for_pid(spawned.pid as i32);
        let matched = status_match
            .as_ref()
            .expect("live PTY output matches the status rule");
        assert_eq!(matched.rule_id, "ready");
        assert_eq!(matched.status, TerminalStatus::NeedsReply);
        assert_eq!(
            matched.attention,
            poracode_terminal::StatusAttention::NeedsReply
        );
        assert_eq!(matched.corroborated, Some(true));
        assert!(
            !stripped.contains('\x1b'),
            "status rules evaluate ANSI-stripped text: {stripped:?}"
        );
        let auto_matched = auto_response_match
            .as_ref()
            .expect("auto-response observes the new status");
        assert_eq!(auto_matched.rule_id, "confirm");

        let frames: Vec<_> = live_frames(
            &identity,
            crate::protocol::Framing::Ndjson,
            &execution,
            None,
            b"raw output".to_vec(),
            status_match.as_ref(),
            auto_response_match.as_ref(),
        )
        .into_iter()
        .flatten()
        .collect();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[1], b"raw output");
        let status_frame: Value =
            serde_json::from_slice(&frames[0][..frames[0].len() - 1]).unwrap();
        assert_eq!(status_frame["type"], "terminal-status");
        assert_eq!(
            status_frame["executionGenerationId"],
            execution.generation_id
        );
        assert_eq!(status_frame["ruleId"], "ready");
        assert_eq!(status_frame["status"], "needs_reply");
        assert_eq!(status_frame["attention"], "needs_reply");
        assert_eq!(status_frame["corroborated"], true);
        let auto_frame: Value = serde_json::from_slice(&frames[2][..frames[2].len() - 1]).unwrap();
        assert_eq!(auto_frame["type"], "terminal-auto-response");
        assert_eq!(auto_frame["ruleId"], "confirm");
        assert_eq!(auto_frame["response"], "yes\n");
    }

    #[test]
    fn pty_output_binary_frames_deliver_raw_terminal_bytes() {
        use crate::protocol::{Framing, MAX_FRAME_BYTES};
        use poracode_framing::{Frame, FrameLimit, decode_frame};

        let start = Start {
            command: "/bin/sh".into(),
            args: vec!["-c".into(), "printf 'A\\377\\033[0mB'".into()],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pty,
        };
        let spawned = spawn_posix_pty(&start).unwrap();
        let mut master = spawned.master;
        let mut output = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            match master.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => output.extend_from_slice(&buffer[..n]),
                Err(_) => break,
            }
        }
        let _ = wait_for_pid(spawned.pid as i32);
        assert!(
            output.windows(2).any(|bytes| bytes == b"A\xff"),
            "the PTY must deliver the raw non-UTF-8 byte"
        );

        let identity = Identity::new("3b241101-e2bb-4255-8caf-4136c566a962".to_owned()).unwrap();
        let execution = Execution {
            operation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            operation_seq: 1,
            generation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            lease_id: "3b241101-e2bb-4255-8caf-4136c566a964".into(),
            stream_id: "3b241101-e2bb-4255-8caf-4136c566a965".into(),
        };
        let frame = crate::protocol::encode_output_frame(
            &identity,
            Framing::Binary,
            &execution,
            7,
            &output,
        )
        .unwrap();
        let (decoded, consumed) = decode_frame(FrameLimit::new(MAX_FRAME_BYTES), &frame)
            .unwrap()
            .unwrap();
        assert_eq!(consumed, frame.len());
        match decoded {
            Frame::PtyOutput(output_frame) => {
                assert_eq!(output_frame.exec_id, execution.generation_id);
                assert_eq!(output_frame.from_byte, 7);
                assert_eq!(output_frame.to_byte, 7 + output.len() as u64);
                assert_eq!(output_frame.data, output);
            }
            Frame::Json(_) => assert_eq!(decoded.kind(), poracode_framing::FRAME_KIND_PTY_OUTPUT),
        }
    }

    #[test]
    fn retained_output_tracks_utf16_cursor_across_split_multibyte_chunks() {
        let mut retained = Retained::new();
        // "a😀café" split inside the emoji and inside the final é. The emoji is
        // one scalar but two UTF-16 code units; é is one unit over two bytes.
        assert!(retained.append(0, b"a\xf0\x9f").is_ok());
        let cursor = retained.text_cursor();
        assert_eq!((cursor.bytes.0, cursor.utf16.0), (3, 1));
        assert!(
            retained
                .append(cursor.bytes.0 as u64, b"\x98\x80caf\xc3")
                .is_ok()
        );
        let cursor = retained.text_cursor();
        assert_eq!((cursor.bytes.0, cursor.utf16.0), (9, 6));
        assert!(retained.append(cursor.bytes.0 as u64, b"\xa9").is_ok());
        let cursor = retained.text_cursor();
        assert_eq!((cursor.bytes.0, cursor.utf16.0), (10, 7));
        assert_eq!(retained.to, 10);
        // A duplicate overlapping chunk advances neither cursor.
        assert!(retained.append(0, b"a\xf0\x9f").is_ok());
        let cursor = retained.text_cursor();
        assert_eq!((cursor.bytes.0, cursor.utf16.0), (10, 7));
        // Acknowledging leading bytes drains retention but never rewinds the
        // UTF-16 output cursor, which is cumulative for the stream.
        retained.acknowledge(4);
        let cursor = retained.text_cursor();
        assert_eq!((cursor.bytes.0, cursor.utf16.0), (10, 7));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reconciliation_does_not_signal_an_unverified_persisted_group() {
        use std::os::unix::process::CommandExt;

        let mut child = std::process::Command::new("/bin/sleep")
            .arg("10")
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = child.id();
        let session = posix_session_identity().unwrap();
        let record = crate::store::Record {
            execution: Execution {
                operation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
                operation_seq: 1,
                generation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
                lease_id: "3b241101-e2bb-4255-8caf-4136c566a964".into(),
                stream_id: "3b241101-e2bb-4255-8caf-4136c566a965".into(),
            },
            scope: "test".into(),
            state: "running".into(),
            pid: Some(pid),
            creation: None,
            job: format!("pgid:{pid}"),
            session: session.clone(),
            proof: false,
            exit_code: None,
        };
        let unresolved = reconcile(&record, &session).is_err();
        let alive = child.try_wait().unwrap().is_none();
        let _ = child.kill();
        let _ = child.wait();
        assert!(reconcile(&record, &session).is_err());
        assert!(reconcile(&record, "posix:123456:0").is_err());
        assert!(reconcile(&record, "posix:malformed:0").is_err());
        assert!(reconcile(&record, &format!("posix:{}:0", Uuid::new_v4())).is_ok());
        assert!(
            unresolved && alive,
            "unverified process groups must not be signaled"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pty_close_retires_background_job_in_another_process_group() {
        let start = Start {
            command: "/bin/sh".into(),
            args: vec![
                "-i".into(),
                "-c".into(),
                "sleep 10 </dev/null >/dev/null 2>&1 & printf 'CHILD:%s\\n' \"$!\"; wait".into(),
            ],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pty,
        };
        let execution = Execution {
            operation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            operation_seq: 1,
            generation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            lease_id: "3b241101-e2bb-4255-8caf-4136c566a964".into(),
            stream_id: "3b241101-e2bb-4255-8caf-4136c566a965".into(),
        };
        let (spawned, mut gate) = spawn_held(&start).unwrap();
        gate.write_all(&[1]).unwrap();
        let pid = spawned.pid();
        let (events, rx) = event_queue();
        let mut controller = start_controller(
            execution,
            spawned,
            1,
            80,
            24,
            StartRules::default(),
            &events,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut output = Vec::new();
        let mut child = None;
        while Instant::now() < deadline {
            if let Ok(MainEvent::Output { data, .. }) = rx.recv_timeout(Duration::from_millis(100))
            {
                output.extend_from_slice(&data);
                let text = String::from_utf8_lossy(&output);
                if let Some((_, rest)) = text.split_once("CHILD:") {
                    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
                    if rest[digits.len()..].starts_with(['\r', '\n']) {
                        child = digits.parse::<u32>().ok();
                        break;
                    }
                }
            }
        }
        let child_fd = child.and_then(|child| {
            let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, child, 0) };
            (fd >= 0).then(|| unsafe { File::from_raw_fd(fd as RawFd) })
        });
        let separate_group = child.is_some_and(|child| unsafe {
            libc::getsid(child as i32) == pid as i32 && libc::getpgid(child as i32) != pid as i32
        });
        controller.signal_custody(libc::SIGTERM);
        controller.signal_custody(libc::SIGKILL);
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut exited = false;
        while Instant::now() < deadline && !exited {
            if let Ok(MainEvent::Exited { .. }) = rx.recv_timeout(Duration::from_millis(50)) {
                exited = true;
            }
        }
        // A killed job stays visible until its new parent reaps it, so poll as the
        // runtime does.
        let mut empty = false;
        while exited && !empty && Instant::now() < deadline {
            empty = controller.custody_empty();
            thread::sleep(Duration::from_millis(30));
        }
        let child_exited = child_fd.as_ref().is_some_and(|fd| {
            let mut poll = libc::pollfd {
                fd: fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            unsafe { libc::poll(&mut poll, 1, 1000) > 0 && poll.revents & libc::POLLIN != 0 }
        });
        if let Some(fd) = child_fd {
            unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    fd.as_raw_fd(),
                    libc::SIGKILL,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                );
            }
        }
        if !exited {
            controller.signal_custody(libc::SIGKILL);
        }
        drop(controller);
        assert!(
            separate_group,
            "background job must have a separate process group"
        );

        assert!(
            exited && empty && child_exited,
            "close must retire the owned session"
        );
    }

    #[test]
    fn merged_pipe_mode_returns_stderr_with_stdout_in_order() {
        let read = |mode| {
            let start = Start {
                command: "/bin/sh".into(),
                args: vec!["-c".into(), "echo one; echo two >&2; echo three".into()],
                cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                env: std::collections::BTreeMap::new(),
                cols: 80,
                rows: 24,
                mode,
            };
            let mut spawned = spawn_posix_pipe(&start, None).unwrap();
            let mut text = String::new();
            std::io::Read::read_to_string(&mut spawned.reader, &mut text).unwrap();
            let mut status = 0;
            assert_eq!(
                unsafe { libc::waitpid(spawned.pid as i32, &mut status, 0) },
                spawned.pid as i32
            );
            text
        };
        assert_eq!(read(StartMode::PipeMerged), "one\ntwo\nthree\n");
        assert_eq!(read(StartMode::Pipe), "one\nthree\n");
    }

    #[test]
    fn a_stderr_flood_is_drained_and_only_its_end_is_kept() {
        let start = Start {
            command: "/bin/sh".into(),
            // Far more than a pipe holds, then the reply, while a detached
            // child keeps the stderr pipe open.
            args: vec![
                "-c".into(),
                "i=0; while [ $i -lt 20000 ]; do echo 0123456789012345678901234567890 >&2; \
                 i=$((i+1)); done; echo last-words >&2; sleep 30 >/dev/null & echo done"
                    .into(),
            ],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::PipeTail,
        };
        let mut spawned = spawn_posix_pipe(&start, None).unwrap();
        let errors = drain_stderr(spawned.errors.take().unwrap()).unwrap();
        let mut text = String::new();
        std::io::Read::read_to_string(&mut spawned.reader, &mut text).unwrap();
        assert_eq!(text, "done\n");
        let mut status = 0;
        assert_eq!(
            unsafe { libc::waitpid(spawned.pid as i32, &mut status, 0) },
            spawned.pid as i32
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut kept = Vec::new();
        while !kept.ends_with(b"last-words\n") {
            assert!(Instant::now() < deadline, "the tail never arrived");
            kept.extend(errors.tail.take());
            thread::sleep(Duration::from_millis(10));
        }
        let tail = errors.tail.clone();
        // Ending the drain waits for no one, the pipe's other holder included.
        drop(errors);
        assert!(tail.take().len() <= MAX_STDERR_TAIL_BYTES);
        kill_group(spawned.pid, libc::SIGKILL);
    }

    #[test]
    fn pipe_mode_round_trips_raw_stdin_and_retires_the_group_on_close() {
        let start = Start {
            command: "/bin/sh".into(),
            args: vec!["-c".into(), "echo diagnostic >&2; exec cat".into()],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pipe,
        };
        let execution = Execution {
            operation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            operation_seq: 1,
            generation_id: "3b241101-e2bb-4255-8caf-4136c566a963".into(),
            lease_id: "3b241101-e2bb-4255-8caf-4136c566a964".into(),
            stream_id: "3b241101-e2bb-4255-8caf-4136c566a965".into(),
        };
        let (spawned, mut gate) = spawn_held(&start).unwrap();
        gate.write_all(&[1]).unwrap();
        assert!(matches!(&spawned, SpawnedStdio::Pipe(_)));
        let pid = spawned.pid();
        let (events, event_rx) = event_queue();
        let mut controller = start_controller(
            execution,
            spawned,
            1,
            80,
            24,
            StartRules::default(),
            &events,
        )
        .unwrap();
        // The child must lead its own group so close can signal descendants.
        let deadline = Instant::now() + Duration::from_secs(2);
        while unsafe { libc::getpgid(pid as i32) } != pid as i32 {
            assert!(
                Instant::now() < deadline,
                "pipe child never became its own group leader"
            );
            thread::sleep(Duration::from_millis(5));
        }

        let payload = b"alpha\nbeta\n";
        controller
            .input_tx
            .as_ref()
            .unwrap()
            .send(payload.to_vec())
            .unwrap();
        let mut output = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while output.len() < payload.len() && Instant::now() < deadline {
            match event_rx.recv_timeout(Duration::from_millis(100)) {
                Ok(MainEvent::Output { data, .. }) => output.extend_from_slice(&data),
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert_eq!(
            output, payload,
            "pipe stdio must round-trip bytes without PTY CR/LF translation or echo"
        );

        // The close path signals the leader and its whole group.
        controller.signal_custody(libc::SIGTERM);
        let mut exited = None;
        let mut eof = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while (exited.is_none() || !eof) && Instant::now() < deadline {
            match event_rx.recv_timeout(Duration::from_millis(100)) {
                Ok(MainEvent::Exited { code, .. }) => exited = Some(code),
                Ok(MainEvent::Eof { .. }) => eof = true,
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert_eq!(exited, Some(128 + libc::SIGTERM as u32));
        controller.exited = exited;
        assert!(eof, "pipe stdout must reach EOF after close");
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            assert_eq!(
                unsafe {
                    libc::waitid(
                        libc::P_PID,
                        pid as libc::id_t,
                        &mut info,
                        libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
                    )
                },
                0,
                "leader must remain waitable until custody is released"
            );
            #[cfg(target_os = "linux")]
            assert_eq!(unsafe { info.si_pid() }, pid as i32);
            #[cfg(target_os = "macos")]
            assert_eq!(info.si_pid, pid as i32);
            assert_eq!(info.si_code, libc::CLD_KILLED);
            assert_eq!(unsafe { info.si_status() }, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while !controller.custody_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        assert!(
            controller.custody_empty(),
            "close must leave no live session members"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn separate_job_control_group_vetoes_retirement() {
        let (mut owner, peer_socket) = UnixStream::pair().unwrap();
        let leader = unsafe { libc::fork() };
        if leader == 0 {
            unsafe {
                libc::close(owner.as_raw_fd());
                if libc::setsid() < 0 {
                    libc::_exit(127);
                }
                let child = libc::fork();
                if child == 0 {
                    let mut wait = libc::pollfd {
                        fd: peer_socket.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    };
                    libc::poll(&mut wait, 1, 10_000);
                    libc::_exit(0);
                }
                if child < 0 || libc::setpgid(child, child) < 0 {
                    libc::_exit(127);
                }
                libc::_exit(0);
            }
        }
        drop(peer_socket);
        assert!(leader > 0);
        let exited = wait_for_exit_unreaped(leader);
        let empty_group = pinned_group_empty(leader as u32);
        let peer = visible_session_peer(leader as u32);
        owner.shutdown(std::net::Shutdown::Write).unwrap();
        let drained = std::io::copy(&mut owner, &mut std::io::sink());
        wait_for_pid(leader);
        assert_eq!(exited, Ok(0));
        assert_eq!(empty_group, Ok(true));
        assert_eq!(peer, Ok(true));
        assert!(drained.is_ok());
    }

    #[test]
    fn shared_output_budget_wakes_on_ack_resume_and_stop() {
        let budget = Arc::new(OutputBudget::default());
        let readers: Vec<_> = (0..ROOT_RETAINED / MAX_RETAINED)
            .map(|_| ReaderFlow::new(&budget))
            .collect();
        for reader in &readers {
            assert!(reader.reserve(MAX_RETAINED));
        }
        let next = ReaderFlow::new(&budget);
        let (tx, rx) = mpsc::channel();
        thread::scope(|scope| {
            scope.spawn(|| tx.send(next.reserve(1)).unwrap());
            assert!(matches!(
                rx.recv_timeout(Duration::from_millis(50)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ));
            readers[0].release(1);
            assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
            drop(readers);
            assert_eq!(*budget.bytes.lock().unwrap(), 1);
            next.paused.store(true, Ordering::Release);
            scope.spawn(|| tx.send(next.reserve(1)).unwrap());
            assert!(matches!(
                rx.recv_timeout(Duration::from_millis(50)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ));
            next.resume();
            assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
            next.paused.store(true, Ordering::Release);
            scope.spawn(|| tx.send(next.reserve(1)).unwrap());
            next.stop();
            assert!(!rx.recv_timeout(Duration::from_secs(2)).unwrap());
        });
        drop(next);
        assert_eq!(*budget.bytes.lock().unwrap(), 0);
    }

    #[test]
    fn closing_pipe_drains_eof_even_when_retained_reaches_max_retained_and_output_ack_unblocks() {
        let start = Start {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                // Write slightly more than MAX_RETAINED (4 MiB) + newline marker, then block.
                "dd if=/dev/zero bs=65536 count=66 2>/dev/null | tr '\\0' 'a'; read line".into(),
            ],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: std::collections::BTreeMap::new(),
            cols: 80,
            rows: 24,
            mode: StartMode::Pipe,
        };
        let execution = Execution {
            operation_id: "3b241101-e2bb-4255-8caf-4136c566a973".into(),
            operation_seq: 1,
            generation_id: "3b241101-e2bb-4255-8caf-4136c566a973".into(),
            lease_id: "3b241101-e2bb-4255-8caf-4136c566a974".into(),
            stream_id: "3b241101-e2bb-4255-8caf-4136c566a975".into(),
        };
        let (spawned, mut gate) = spawn_held(&start).unwrap();
        gate.write_all(&[1]).unwrap();
        let (events, event_rx) = event_queue();
        let mut controller = start_controller(
            execution,
            spawned,
            1,
            80,
            24,
            StartRules::default(),
            &events,
        )
        .unwrap();

        let mut retained = Retained::new();
        let mut osc = TerminalOsc::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while (retained.len() as u64) < MAX_RETAINED as u64 && Instant::now() < deadline {
            match event_rx.recv_timeout(Duration::from_millis(50)) {
                Ok(MainEvent::Output { from, data, .. }) => {
                    let _ = append_and_scan(&mut retained, &mut osc, from, &data);
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert!(
            retained.len() >= MAX_RETAINED,
            "expected retained bytes >= {}, got {}",
            MAX_RETAINED,
            retained.len()
        );

        // An ACK must wake a saturated reader and deliver the remaining bytes.
        controller.flow.release(retained.acknowledge(retained.to));
        assert!(matches!(
            event_rx.recv_timeout(Duration::from_secs(2)),
            Ok(MainEvent::Output { .. })
        ));

        // Even a paused reader must drain EOF when closing.
        controller.flow.paused.store(true, Ordering::Release);
        controller.closing = true;
        controller.flow.drain();
        controller.signal_custody(libc::SIGTERM);

        let mut exited = None;
        let mut eof = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while (exited.is_none() || !eof) && Instant::now() < deadline {
            match event_rx.recv_timeout(Duration::from_millis(50)) {
                Ok(MainEvent::Exited { code, .. }) => exited = Some(code),
                Ok(MainEvent::Eof { .. }) => eof = true,
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert!(exited.is_some(), "child must exit on SIGTERM");
        controller.exited = exited;
        assert!(
            eof,
            "closing must unblock the reader so the pipe reaches EOF"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while !controller.custody_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        assert!(
            controller.custody_empty(),
            "close must leave no live session members"
        );
    }

    #[test]
    fn handshake_reader_rejects_expired_deadline() {
        let (stream, mut peer) = UnixStream::pair().unwrap();
        peer.write_all(b"hello").unwrap();
        let mut reader = HandshakeReader {
            stream,
            deadline: Some(Instant::now()),
        };
        let mut buf = [0; 5];
        assert_eq!(
            reader.read(&mut buf).unwrap_err().kind(),
            std::io::ErrorKind::TimedOut
        );
    }

    #[test]
    fn bounded_writer_waits_for_capacity_and_rejects_a_stalled_peer() {
        let (tx, rx) = crossbeam_channel::bounded(1);
        let writer = ConnectionWriter(tx);
        writer.send(vec![1]).unwrap();
        thread::scope(|scope| {
            let pending = scope.spawn(|| writer.send(vec![2]));
            thread::sleep(Duration::from_millis(10));
            assert_eq!(rx.recv().unwrap(), vec![1]);
            pending.join().unwrap().unwrap();
        });
        assert!(writer.send(vec![3]).is_err());
        assert_eq!(rx.recv().unwrap(), vec![2]);
    }

    #[test]
    fn dropping_connection_unblocks_stale_reader() {
        let (stream, mut peer) = UnixStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let (writer, _receiver) = crossbeam_channel::unbounded();
        let connection = Connection {
            id: 1,
            shutdown: stream,
            writer: ConnectionWriter(writer),
            written: Arc::new(AtomicU64::new(0)),
            sent: Arc::new(AtomicU64::new(0)),
            writer_done: Arc::new(AtomicBool::new(false)),
        };
        drop(connection);
        assert_eq!(peer.read(&mut [0; 1]).unwrap(), 0);
    }

    #[test]
    fn event_queue_wakes_timed_wait_when_control_arrives() {
        let (tx, rx) = event_queue();
        let receiver = thread::spawn(move || rx.recv_timeout(Duration::from_secs(30)));
        tx.send(MainEvent::Disconnected { id: 42 }).unwrap();
        assert!(matches!(
            receiver.join().unwrap(),
            Ok(MainEvent::Disconnected { id: 42 })
        ));
    }

    #[test]
    fn event_queue_prioritizes_control_ahead_of_queued_output_fifo() {
        let (tx, rx) = event_queue();
        tx.send(MainEvent::Output {
            generation: "g1".into(),
            from: 0,
            data: b"out-1".to_vec(),
        })
        .unwrap();
        tx.send(MainEvent::Output {
            generation: "g1".into(),
            from: 5,
            data: b"out-2".to_vec(),
        })
        .unwrap();
        tx.send(MainEvent::InputWritten {
            generation: "g1".into(),
            bytes: 3,
        })
        .unwrap();
        tx.send(MainEvent::Disconnected { id: 42 }).unwrap();

        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(50)),
            Ok(MainEvent::InputWritten { bytes: 3, .. })
        ));
        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(50)),
            Ok(MainEvent::Disconnected { id: 42 })
        ));
        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(50)),
            Ok(MainEvent::Output { from: 0, .. })
        ));
        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(50)),
            Ok(MainEvent::Output { from: 5, .. })
        ));
    }
}
