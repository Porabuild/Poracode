//! A command may fork a new session outside its original process group.
//! Adopt those descendants in this dedicated helper. Never wait for another
//! worker's command: spawning and identifying adopted children share a lock.
use std::{
    collections::BTreeMap,
    io,
    process::{Child, Command},
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

static LEADERS: OnceLock<Mutex<BTreeMap<u32, usize>>> = OnceLock::new();

pub(super) fn enable() -> io::Result<()> {
    // SAFETY: scalar arguments only. This mode owns all child processes.
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    LEADERS.get_or_init(Mutex::default);
    Ok(())
}

pub(crate) struct Leader(u32);

pub(crate) fn spawn(command: &mut Command) -> io::Result<(Child, Leader)> {
    let mut leaders = LEADERS
        .get()
        .map(|lock| lock.lock().unwrap_or_else(|e| e.into_inner()));
    let child = command.spawn()?;
    let pid = child.id();
    if let Some(active) = &mut leaders {
        // A reaped PID can be recycled before its old guard is dropped.
        *active.entry(pid).or_default() += 1;
    }
    Ok((child, Leader(pid)))
}

impl Drop for Leader {
    fn drop(&mut self) {
        let Some(lock) = LEADERS.get() else { return };
        {
            let mut active = lock.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(count) = active.get_mut(&self.0) {
                *count -= 1;
                if *count == 0 {
                    active.remove(&self.0);
                }
            }
        }
        let deadline = Instant::now() + Duration::from_secs(1);
        while sweep(lock) && Instant::now() < deadline {
            // A killed child can in turn leave adopted grandchildren.
            thread::sleep(Duration::from_millis(2));
        }
    }
}

fn sweep(lock: &Mutex<BTreeMap<u32, usize>>) -> bool {
    let active = lock.lock().unwrap_or_else(|e| e.into_inner());
    let owner = std::process::id();
    // Linux reparents orphans to the subreaper's live thread-group leader.
    // Some kernels omit the per-task children file.
    let candidates: Vec<i32> =
        match std::fs::read_to_string(format!("/proc/self/task/{owner}/children")) {
            Ok(children) => children
                .split_ascii_whitespace()
                .filter_map(|s| s.parse().ok())
                .collect(),
            Err(_) => crate::process::proc_table()
                .into_iter()
                .filter(|stat| stat.ppid == owner as i32)
                .map(|stat| stat.pid)
                .collect(),
        };
    let mut found = false;
    for pid in candidates {
        if pid <= 1 || active.contains_key(&(pid as u32)) {
            continue;
        }
        // Only unreaped, directly adopted children are eligible. No other
        // sweep can reap a candidate while we hold the leader lock.
        if !crate::process::read_stat(pid).is_some_and(|s| s.ppid == owner as i32) {
            continue;
        }
        found = true;
        // SAFETY: pid is positive and pinned by our exclusive wait ownership.
        unsafe {
            libc::kill(pid, libc::SIGKILL);
            libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG);
        }
    }
    found
}
