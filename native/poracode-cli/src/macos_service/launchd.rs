use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::Manager;

const QUERY: &str = r#"
ObjC.import('Foundation');
ObjC.import('ServiceManagement');
function run(args) {
  if (args.length !== 1 || !/^poracode-[a-f0-9]{32}$/.test(args[0])) throw Error('Invalid service label');
  var reference = $.SMJobCopyDictionary($.kSMDomainUserLaunchd, $(args[0]));
  var object = ObjC.castRefToObject(reference);
  var job = object ? ObjC.deepUnwrap(object) : null;
  return JSON.stringify({version:1, job:job ? {
    label:job.Label, program:job.Program, arguments:job.ProgramArguments,
    pid:job.PID || 0, lastExitStatus:job.LastExitStatus || 0,
    onDemand:job.OnDemand, session:job.LimitLoadToSessionType
  } : null});
}"#;

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT: u64 = 1024 * 1024;

fn valid_label(label: &str) -> bool {
    label.strip_prefix("poracode-").is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn run(command: &mut Command) -> Result<Vec<u8>, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "Could not initialize launchd operations.")?;
    runtime
        .block_on(async {
            tokio::time::timeout(TIMEOUT, async {
                let mut child = command
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|_| "Could not start the selected launchd operation.")?;
                let stdout = child.stdout.take().ok_or("Missing launchd output pipe.")?;
                let mut reader = stdout.take(MAX_OUTPUT + 1);
                let mut bytes = Vec::new();
                let (status, _) = tokio::try_join!(child.wait(), reader.read_to_end(&mut bytes))
                    .map_err(|_| "The selected launchd operation failed.")?;
                if !status.success() {
                    return Err("The selected launchd operation failed.");
                }
                if bytes.len() as u64 > MAX_OUTPUT {
                    return Err("Launchd output exceeded the limit.");
                }
                Ok(bytes)
            })
            .await
            .map_err(|_| "The selected launchd operation timed out.")?
        })
        .map_err(str::to_owned)
}

pub(super) struct Launchd(pub u32);

impl Launchd {
    fn domain(&self) -> Result<String, String> {
        if super::process::account()?.0 != self.0 {
            return Err("Launchd requires the selected graphical user.".into());
        }
        Ok(format!("gui/{}", self.0))
    }

    fn target(&self, label: &str) -> Result<String, String> {
        if !valid_label(label) {
            return Err("Invalid launchd service label.".into());
        }
        Ok(format!("{}/{label}", self.domain()?))
    }
}

impl Manager for Launchd {
    fn query(&self, label: &str) -> Result<Value, String> {
        self.target(label)?;
        let bytes = run(Command::new("/usr/bin/osascript").args([
            "-l",
            "JavaScript",
            "-e",
            QUERY,
            "--",
            label,
        ]))?;
        serde_json::from_slice(&bytes).map_err(|_| "Invalid launchd identity response.".into())
    }

    fn bootstrap(&self, plist: &Path) -> Result<(), String> {
        if !plist.is_absolute()
            || plist
                .extension()
                .is_none_or(|extension| extension != "plist")
            || plist
                .to_str()
                .is_none_or(|path| path.chars().any(char::is_control))
        {
            return Err("Invalid launchd plist path.".into());
        }
        run(Command::new("/bin/launchctl")
            .args(["bootstrap", &self.domain()?])
            .arg(plist))?;
        Ok(())
    }

    fn bootout(&self, label: &str) -> Result<(), String> {
        run(Command::new("/bin/launchctl").args(["bootout", &self.target(label)?]))?;
        Ok(())
    }

    fn enable(&self, label: &str, enabled: bool) -> Result<(), String> {
        let action = if enabled { "enable" } else { "disable" };
        run(Command::new("/bin/launchctl").args([action, &self.target(label)?]))?;
        Ok(())
    }

    fn start(&self, label: &str) -> Result<(), String> {
        run(Command::new("/bin/launchctl").args(["kickstart", &self.target(label)?]))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_labels() {
        let label = "poracode-0123456789abcdef0123456789abcdef";
        assert!(valid_label(label));
        assert!(!valid_label(&format!("{label}\n")));
        assert!(!valid_label(&label.to_uppercase()));
    }
}
