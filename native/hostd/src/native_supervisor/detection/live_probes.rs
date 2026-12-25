//! The processes detection is waiting for right now: agents that capability
//! probes talk to, and one-shot questions such as `--version`.
//!
//! Dropping an [`InteractiveProbe`](super::binary::InteractiveProbe) or a
//! timeout stops the process group, but a host that exits while a probe thread
//! is waiting gets to neither. A probed server such as `opencode serve`, or a
//! CLI that hangs, does not exit on its own,
//! so the host stops whatever is still listed here on its way out. Windows needs
//! no list: closing the host's last job handle ends the probe's processes.

use std::collections::BTreeSet;
use std::sync::{Mutex, MutexGuard};

#[derive(Default)]
struct State {
    closed: bool,
    groups: BTreeSet<libc::pid_t>,
}

pub(super) struct LiveProbes(Mutex<State>);

static LIVE: LiveProbes = LiveProbes::new();

/// Stop every probe that is still running and refuse new ones. The host is
/// exiting.
pub(in crate::native_supervisor) fn stop_live_probes() {
    LIVE.close();
}

/// Lists one probe's process group until dropped. Drop it before the group
/// leader is reaped, while the ID still belongs to the probe.
pub(in crate::native_supervisor) struct ProbeLease {
    probes: &'static LiveProbes,
    group: libc::pid_t,
}

/// List the process group led by `pid`, or `None` when the host is exiting and
/// the caller has to stop the group itself.
pub(in crate::native_supervisor) fn lease(pid: u32) -> Option<ProbeLease> {
    LIVE.lease(pid)
}

impl LiveProbes {
    const fn new() -> Self {
        Self(Mutex::new(State {
            closed: false,
            groups: BTreeSet::new(),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn lease(&'static self, pid: u32) -> Option<ProbeLease> {
        let group = libc::pid_t::try_from(pid).ok().filter(|group| *group > 0)?;
        let mut state = self.state();
        if state.closed {
            return None;
        }
        state.groups.insert(group);
        Some(ProbeLease {
            probes: self,
            group,
        })
    }

    fn close(&self) {
        let mut state = self.state();
        state.closed = true;
        for group in std::mem::take(&mut state.groups) {
            // SAFETY: a listed group's leader is unreaped, so the ID is still
            // the probe's own; leases end under this same lock.
            unsafe {
                libc::killpg(group, libc::SIGKILL);
            }
        }
    }
}

impl Drop for ProbeLease {
    fn drop(&mut self) {
        self.probes.state().groups.remove(&self.group);
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command};

    fn sleeper() -> Child {
        Command::new("sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap()
    }

    #[test]
    fn closing_stops_listed_groups_only_and_refuses_new_ones() {
        static PROBES: LiveProbes = LiveProbes::new();
        let (mut listed, mut released) = (sleeper(), sleeper());
        let _lease = PROBES.lease(listed.id()).unwrap();
        drop(PROBES.lease(released.id()).unwrap());

        PROBES.close();

        assert!(!listed.wait().unwrap().success());
        assert!(released.try_wait().unwrap().is_none());
        assert!(PROBES.lease(released.id()).is_none());
        released.kill().unwrap();
        released.wait().unwrap();
    }
}
