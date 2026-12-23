//! Where provider probes run: on this host, or inside one WSL distribution.
//!
//! A probe reads files and variables and starts the agent's CLI. Inside
//! [`run_in`] all of these mean the distribution's, so one probe implementation
//! serves both.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use crate::native_supervisor::binary_exec::hidden_command;
use crate::native_supervisor::wsl::to_wsl_unc_path;
use crate::native_supervisor::wsl_launch::WslTarget;

/// Where probes start inside a distribution.
pub(crate) const PROBE_CWD: &str = "/tmp";

/// The distribution a probe runs in.
pub(crate) struct ProbeDistro {
    pub(crate) name: String,
    /// The login shell's environment.
    pub(crate) env: BTreeMap<String, String>,
    /// The user's home as the host reads it.
    pub(crate) home: PathBuf,
}

thread_local! {
    static CURRENT: RefCell<Option<Arc<ProbeDistro>>> = const { RefCell::new(None) };
}

pub(crate) fn current() -> Option<Arc<ProbeDistro>> {
    CURRENT.with_borrow(Clone::clone)
}

/// Run `probe` on this thread against `distro`. A probe that starts threads
/// passes [`current`] on to them.
pub(crate) fn run_in<T>(distro: Option<Arc<ProbeDistro>>, probe: impl FnOnce() -> T) -> T {
    struct Restore(Option<Arc<ProbeDistro>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT.set(self.0.take());
        }
    }
    let _restore = Restore(CURRENT.replace(distro));
    probe()
}

/// A variable of the environment the probed CLI sees.
pub(crate) fn host_env(key: &str) -> Option<String> {
    match current() {
        Some(distro) => distro.env.get(key).cloned(),
        None => std::env::var(key).ok(),
    }
}

/// A path named by a variable the probed CLI reads, as the host opens it.
pub(crate) fn host_path(value: &str) -> PathBuf {
    current()
        .filter(|_| value.starts_with('/'))
        .and_then(|distro| to_wsl_unc_path(&distro.name, value).ok())
        .map_or_else(|| PathBuf::from(value), PathBuf::from)
}

/// The command that runs `bin` in the probed distribution, through the login
/// shell as a launch does. One that cannot be built fails to start.
pub(super) fn distro_command(
    distro: &ProbeDistro,
    bin: &Path,
    args: &[&str],
    env: &BTreeMap<String, String>,
) -> Command {
    let target = WslTarget {
        distro: distro.name.clone(),
        cwd: PROBE_CWD.to_owned(),
    };
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let Ok(process) = target.process(&bin.to_string_lossy(), &args, env) else {
        return Command::new("");
    };
    let mut command = hidden_command(process.program);
    command
        .args(process.args)
        .env_clear()
        .envs(process.env)
        .current_dir(process.cwd);
    command
}
