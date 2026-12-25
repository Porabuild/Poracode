//! Kimi asks "Trust this folder?" on the first launch in a folder and takes no
//! flag to skip it. It trusts a folder that already has its marker, so the
//! marker is written before a launch.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest as _, Sha256};

use super::ProviderSessionConfig;

/// Trust the project of a session.
pub(super) fn trust_for_session(config: &ProviderSessionConfig) {
    if let Some(wsl) = &config.wsl {
        let home = config.env.get("KIMI_CODE_HOME").map(String::as_str);
        trust_distro_folder(&wsl.distro, &wsl.cwd, home);
        return;
    }
    let variable = |name: &str| {
        config
            .env
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok())
            .filter(|value| !value.trim().is_empty())
    };
    if let Some(home) = kimi_home(&variable, cfg!(windows)) {
        trust_folder(&home, &config.cwd);
    }
}

/// `KIMI_CODE_HOME`, else `.kimi-code` under the user's home.
pub(super) fn kimi_home(
    variable: &dyn Fn(&str) -> Option<String>,
    windows: bool,
) -> Option<PathBuf> {
    let set = |name: &str| variable(name).filter(|value| !value.trim().is_empty());
    let user_home = if windows { "USERPROFILE" } else { "HOME" };
    set("KIMI_CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| set(user_home).map(|home| PathBuf::from(home).join(".kimi-code")))
}

/// Mirrors Kimi's own key for a working directory. A drift only costs the
/// marker: Kimi then shows its dialog.
fn work_dir_key(work_dir: &str) -> String {
    let normalized = work_dir.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    let base = normalized.rsplit('/').next().unwrap_or(normalized);
    let mut slug = String::new();
    let mut replaced = false;
    for c in base.to_lowercase().chars() {
        let kept = c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
        // One dash stands for a whole run of other characters.
        if kept {
            slug.push(c);
        } else if !replaced {
            slug.push('-');
        }
        replaced = !kept;
    }
    let slug: String = slug.trim_matches('-').chars().take(40).collect();
    let slug = match slug.trim_matches('-') {
        "" | "." | ".." => "workspace",
        slug => slug,
    };
    let hash: String = Sha256::digest(normalized.as_bytes())
        .iter()
        .take(6)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("wd_{slug}_{hash}")
}

/// Kimi hashes the directory it finds itself in, with links resolved.
fn resolved(cwd: &str) -> String {
    let Ok(real) = std::fs::canonicalize(cwd) else {
        return cwd.to_owned();
    };
    let real = real.to_string_lossy();
    let real = real.strip_prefix(r"\\?\").unwrap_or(&real);
    // Only a link changes the path. Windows would also report another casing,
    // which the launched process does not see.
    if cfg!(windows) && real.eq_ignore_ascii_case(cwd) {
        cwd.to_owned()
    } else {
        real.to_owned()
    }
}

/// Mark a folder of a distribution as trusted, from inside it. `launch_home`
/// is the `KIMI_CODE_HOME` the launch sets, if any.
#[cfg(windows)]
pub(super) fn trust_distro_folder(distro: &str, cwd: &str, launch_home: Option<&str>) {
    let login =
        crate::native_supervisor::git_workspace::wsl_full_login_env(distro).unwrap_or_default();
    let home = launch_home.or_else(|| login.get("KIMI_CODE_HOME").map(String::as_str));
    let run =
        |script: &str| crate::native_supervisor::detection_usage::run_wsl_script(distro, script);
    trust_through(&run, home, cwd);
}

/// Only a Windows host has distributions.
#[cfg(not(windows))]
pub(super) fn trust_distro_folder(_: &str, _: &str, _: Option<&str>) {}

#[cfg(any(windows, test))]
fn trust_through(run: &dyn Fn(&str) -> Option<String>, home: Option<&str>, cwd: &str) {
    use crate::native_supervisor::detection_usage::quote_posix_sh;
    if !cwd.starts_with('/') {
        return;
    }
    // Kimi hashes the directory it finds itself in, with links resolved.
    let quoted = quote_posix_sh(cwd);
    let Some(printed) = run(&format!(
        "readlink -f -- {quoted} 2>/dev/null || printf %s {quoted}"
    )) else {
        return;
    };
    let root = Some(printed.trim_end_matches(['\r', '\n']))
        .filter(|root| root.starts_with('/'))
        .unwrap_or(cwd);
    let home = home
        .filter(|home| !home.trim().is_empty())
        .map_or_else(|| r#""$HOME"/.kimi-code"#.to_owned(), quote_posix_sh);
    let key = work_dir_key(root);
    let record = quote_posix_sh(&trust_record(root));
    // An existing marker is kept.
    run(&format!(
        "dir={home}/workspace-trust\nmarker=\"$dir\"/{key}\n\
         [ -e \"$marker\" ] || {{ mkdir -p \"$dir\" && printf %s {record} > \"$marker\"; }}\n"
    ));
}

fn trust_record(root: &str) -> String {
    let trusted_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    format!(
        r#"{{"root":{},"trustedAt":{trusted_at}}}"#,
        serde_json::Value::from(root)
    )
}

/// Mark `cwd` as trusted under `kimi_home`. An existing marker is kept.
pub(super) fn trust_folder(kimi_home: &Path, cwd: &str) {
    if cwd.is_empty() {
        return;
    }
    let root = resolved(cwd);
    let directory = kimi_home.join("workspace-trust");
    if std::fs::create_dir_all(&directory).is_err() {
        return;
    }
    let record = trust_record(&root);
    let marker = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(directory.join(work_dir_key(&root)));
    // Best effort: a missed marker only means Kimi shows its dialog.
    if let Ok(mut marker) = marker {
        let _ = marker.write_all(record.as_bytes());
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_trusted_under_the_key_kimi_looks_for() {
        // Keys produced by the encoding Kimi uses.
        assert_eq!(
            work_dir_key(r"C:\Work\My Project (2)\"),
            "wd_my-project-2_e5424ca15948"
        );
        assert_eq!(work_dir_key("/home/me/..."), "wd_..._9b0c033f908e");
        let dir = tempfile::tempdir().expect("fixture");
        let project = dir.path().join("project");
        std::fs::create_dir(&project).expect("project");
        let cwd = project.to_string_lossy().into_owned();
        let home = dir.path().join("kimi");
        trust_folder(&home, &cwd);
        let marker = home
            .join("workspace-trust")
            .join(work_dir_key(&resolved(&cwd)));
        let first = std::fs::read_to_string(&marker).expect("marker");
        let record: serde_json::Value = serde_json::from_str(&first).expect("record");
        assert_eq!(record["root"], resolved(&cwd));
        trust_folder(&home, &cwd);
        assert_eq!(std::fs::read_to_string(&marker).expect("marker"), first);
    }

    #[test]
    fn a_distribution_folder_is_trusted_under_its_resolved_path() {
        let scripts = std::cell::RefCell::new(Vec::new());
        let run = |script: &str| {
            scripts.borrow_mut().push(script.to_owned());
            Some("/srv/real project\n".to_owned())
        };
        trust_through(&run, None, "/home/me/link");
        trust_through(&run, Some("/opt/kimi"), "/home/me/link");
        trust_through(&run, None, r"C:\work");

        let scripts = scripts.borrow();
        assert_eq!(scripts.len(), 4, "{scripts:?}");
        assert!(scripts[0].contains("readlink -f -- '/home/me/link'"));
        let key = work_dir_key("/srv/real project");
        assert!(
            scripts[1].contains(&format!("\"$dir\"/{key}")),
            "{}",
            scripts[1]
        );
        assert!(scripts[1].contains(r#""root":"/srv/real project""#));
        assert!(scripts[1].starts_with(r#"dir="$HOME"/.kimi-code/workspace-trust"#));
        assert!(scripts[3].starts_with("dir='/opt/kimi'/workspace-trust"));
    }
}
