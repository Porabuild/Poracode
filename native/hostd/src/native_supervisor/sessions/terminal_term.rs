//! The `TERM` an agent's terminal starts with.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

use super::super::binary_exec::{hidden_command, run_command_with_timeout};
use super::super::wsl::exec_args;

const GHOSTTY: &str = "xterm-ghostty";
const FALLBACK: &str = "xterm-256color";
const PROBE_TIMEOUT: Duration = Duration::from_millis(250);

/// Whether each machine has the entry: the host, or a WSL distribution.
type Known = Mutex<HashMap<Option<String>, bool>>;

/// `xterm-ghostty` where the CLI's machine has that terminfo entry, which lets
/// it use what the terminal view supports, such as the kitty keyboard protocol.
pub(super) fn terminal_term(distro: Option<&str>) -> &'static str {
    static KNOWN: LazyLock<Known> = LazyLock::new(Known::default);
    remembered(&KNOWN, distro, || probe(distro))
}

/// A probe that gave no answer is asked again at the next launch.
fn remembered(
    known: &Known,
    distro: Option<&str>,
    probe: impl FnOnce() -> Option<bool>,
) -> &'static str {
    let key = distro.map(str::to_owned);
    let cached = known
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&key)
        .copied();
    let found = cached.or_else(|| {
        let found = probe()?;
        known
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(key, found);
        Some(found)
    });
    if found == Some(true) {
        GHOSTTY
    } else {
        FALLBACK
    }
}

fn probe(distro: Option<&str>) -> Option<bool> {
    let mut command = match distro {
        Some(distro) => {
            let script = format!("infocmp -x {GHOSTTY} >/dev/null 2>&1");
            let mut command = hidden_command("wsl.exe");
            command.args(exec_args(distro, None, ["sh", "-lc", &script]));
            command
        }
        // Windows programs do not read terminfo.
        None if cfg!(windows) => return Some(false),
        None => {
            let mut command = hidden_command("infocmp");
            command.args(["-x", GHOSTTY]);
            command
        }
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let output = run_command_with_timeout(command, PROBE_TIMEOUT).ok()?;
    Some(output.status.success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ghostty_is_named_only_where_its_entry_was_found_and_is_asked_once() {
        let known = Known::default();
        assert_eq!(remembered(&known, None, || None), FALLBACK);
        assert_eq!(remembered(&known, None, || Some(true)), GHOSTTY);
        assert_eq!(remembered(&known, None, || Some(false)), GHOSTTY);
        assert_eq!(remembered(&known, Some("Ubuntu"), || Some(false)), FALLBACK);
        assert_eq!(remembered(&known, Some("Ubuntu"), || Some(true)), FALLBACK);
    }
}
