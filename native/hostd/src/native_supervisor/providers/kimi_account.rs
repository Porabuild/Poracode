//! Kimi sign-out: releases without the ACP `logout` RPC keep a token file that
//! their own `/logout` deletes.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::detection::binary::user_home_dir;

const CREDENTIAL: &str = "credentials/kimi-code.json";

pub(super) fn remove_token(target: &AgentTarget) -> Result<(), String> {
    match target {
        AgentTarget::Native => {
            let home = std::env::var_os("KIMI_CODE_HOME")
                .map(PathBuf::from)
                .or_else(|| user_home_dir().map(|home| home.join(".kimi-code")))
                .ok_or_else(|| "The home folder is unknown.".to_owned())?;
            remove_file(&home.join(CREDENTIAL))
        }
        AgentTarget::Wsl(_) => {
            let script = format!("rm -f -- \"${{KIMI_CODE_HOME:-$HOME/.kimi-code}}/{CREDENTIAL}\"");
            target
                .run(
                    "sh",
                    &["-c", &script],
                    &BTreeMap::new(),
                    Duration::from_secs(30),
                )
                .map(|_| ())
        }
    }
}

fn remove_file(path: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot remove the saved Kimi sign-in: {error}")),
    }
}
