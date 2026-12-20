use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

pub(super) struct Job {
    pub label: String,
    pub plist: String,
    pub arguments: Vec<String>,
}

fn path_text(path: &Path) -> Result<&str, String> {
    let text = path.to_str().ok_or("Service paths must be Unicode.")?;
    if !path.is_absolute()
        || text
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}'))
    {
        return Err("Service paths must be absolute XML text.".into());
    }
    Ok(text)
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Response {
    version: u32,
    job: Option<LoadedJob>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LoadedJob {
    label: String,
    program: String,
    arguments: Vec<String>,
    pid: u32,
    #[serde(rename = "lastExitStatus")]
    _last_exit_status: i64,
    on_demand: bool,
    session: String,
}

impl Job {
    pub fn new(
        root: &Path,
        executable: &Path,
        home: &Path,
        uid: u32,
        nonce: &str,
    ) -> Result<Self, String> {
        let root = path_text(root)?;
        let executable = path_text(executable)?;
        let home = path_text(home)?;
        let namespace = root.strip_suffix(".host-v1").unwrap_or(root);
        if namespace
            .rsplit_once('/')
            .is_none_or(|(_, name)| matches!(name, "" | "." | ".."))
        {
            return Err("Service root must have a profile namespace.".into());
        }
        if uid == 0
            || nonce.len() != 48
            || !nonce
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("Invalid macOS service account or registration nonce.".into());
        }
        let prefix = Path::new(executable)
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .ok_or("Service launcher must be under current/bin.")?;
        let prefix = path_text(prefix)?;
        let namespace_json = serde_json::to_string(namespace).map_err(|error| error.to_string())?;
        let identity = format!(r#"[{namespace_json},{{"kind":"uid","id":"{uid}"}}]"#);
        let hash = crate::service_files::digest(identity.as_bytes());
        let label = format!("poracode-{}", &hash[..32]);
        let arguments = vec![
            "/usr/bin/env".into(),
            "-i".into(),
            "-C".into(),
            prefix.into(),
            format!("HOME={home}"),
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin".into(),
            format!("PORACODE_BASE_DIR={namespace}"),
            format!("PORACODE_SERVICE_REGISTRATION_NONCE={nonce}"),
            executable.into(),
            "serve".into(),
            "--root".into(),
            root.into(),
        ];
        let strings: String = arguments
            .iter()
            .map(|argument| format!("<string>{}</string>", xml(argument)))
            .collect();
        let plist = [
            r#"<?xml version="1.0" encoding="UTF-8"?>"#,
            r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#,
            r#"<plist version="1.0"><dict>"#,
            &format!("<key>Label</key><string>{label}</string>"),
            "<key>Program</key><string>/usr/bin/env</string>",
            &format!("<key>ProgramArguments</key><array>{strings}</array>"),
            "<key>RunAtLoad</key><true/>",
            "<key>KeepAlive</key><false/>",
            "<key>LimitLoadToSessionType</key><string>Aqua</string>",
            "</dict></plist>",
            "",
        ]
        .join("\n");
        Ok(Self {
            label,
            plist,
            arguments,
        })
    }

    pub fn loaded(&self, value: &Value) -> Result<Option<u32>, String> {
        if value.get("job").is_none() {
            return Err("Invalid launchd identity response.".into());
        }
        let response: Response = serde_json::from_value(value.clone())
            .map_err(|_| "Invalid launchd identity response.")?;
        if response.version != 1 {
            return Err("Unsupported launchd identity response.".into());
        }
        let Some(job) = response.job else {
            return Ok(None);
        };
        if job.label != self.label
            || job.program != "/usr/bin/env"
            || job.arguments.len() > 512
            || job.arguments != self.arguments
            || !job.on_demand
            || job.session != "Aqua"
        {
            return Err("Loaded launchd job differs from the registered service.".into());
        }
        Ok(Some(job.pid))
    }
}

#[cfg(all(test, unix))]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use serde_json::json;

    fn fixture() -> Job {
        Job::new(
            Path::new("/Users/alice/profile.host-v1"),
            Path::new("/Users/alice/prefix/current/bin/poracode"),
            Path::new("/Users/alice"),
            501,
            &"a".repeat(48),
        )
        .expect("job")
    }

    fn response(job: &Job, pid: u32) -> Value {
        json!({
            "version": 1,
            "job": {
                "label": job.label,
                "program": "/usr/bin/env",
                "arguments": job.arguments,
                "pid": pid,
                "lastExitStatus": 0,
                "onDemand": true,
                "session": "Aqua"
            }
        })
    }

    #[test]
    fn node_identity_and_plist_arguments() {
        let job = fixture();
        assert_eq!(job.label, "poracode-f60ac81a27ac84321bb1ae079c25c974");
        assert_eq!(job.arguments[3], "/Users/alice/prefix");
        assert_eq!(job.arguments[6], "PORACODE_BASE_DIR=/Users/alice/profile");
        assert_eq!(
            &job.arguments[9..],
            ["serve", "--root", "/Users/alice/profile.host-v1"]
        );
        assert!(
            job.plist
                .contains("<key>LimitLoadToSessionType</key><string>Aqua</string>")
        );
        assert!(job.plist.contains("<key>KeepAlive</key><false/>"));
        let escaped = Job::new(
            Path::new("/Users/a&b/profile.host-v1"),
            Path::new("/Users/a&b/prefix/current/bin/poracode"),
            Path::new("/Users/a&b"),
            501,
            &"a".repeat(48),
        )
        .expect("escaped job");
        assert!(escaped.plist.contains("/Users/a&amp;b"));
        assert!(!escaped.plist.contains("/Users/a&b"));
    }

    #[test]
    fn loaded_requires_exact_identity() {
        let job = fixture();
        assert_eq!(
            job.loaded(&json!({"version": 1, "job": null}))
                .expect("absent"),
            None
        );
        assert_eq!(job.loaded(&response(&job, 0)).expect("inactive"), Some(0));
        assert_eq!(job.loaded(&response(&job, 123)).expect("active"), Some(123));
        for (field, value) in [
            ("label", json!("foreign")),
            ("program", json!("/bin/sh")),
            ("arguments", json!(["/usr/bin/env"])),
            ("onDemand", json!(false)),
            ("session", json!("Background")),
            ("extra", json!(true)),
        ] {
            let mut changed = response(&job, 123);
            changed["job"][field] = value;
            assert!(job.loaded(&changed).is_err());
        }
        assert!(job.loaded(&json!({"version": 1})).is_err());
        assert!(job.loaded(&json!({"version": 2, "job": null})).is_err());
    }

    #[test]
    fn rejects_invalid_account_nonce_and_paths() {
        let root = Path::new("/Users/alice/profile.host-v1");
        let exe = Path::new("/Users/alice/prefix/current/bin/poracode");
        let home = Path::new("/Users/alice");
        assert!(Job::new(root, exe, home, 0, &"a".repeat(48)).is_err());
        assert!(Job::new(root, exe, home, 501, "invalid").is_err());
        let custom = Job::new(
            Path::new("/Users/alice/profile"),
            exe,
            home,
            501,
            &"a".repeat(48),
        )
        .expect("custom root");
        assert_eq!(custom.label, fixture().label);
        assert_eq!(
            custom.arguments[6],
            "PORACODE_BASE_DIR=/Users/alice/profile"
        );
        assert_eq!(custom.arguments[11], "/Users/alice/profile");
        for invalid in ["/", "/.host-v1", "/Users/alice/", "/Users/alice/.."] {
            assert!(Job::new(Path::new(invalid), exe, home, 501, &"a".repeat(48)).is_err());
        }
        assert!(
            Job::new(
                root,
                exe,
                Path::new("/Users/alice\nother"),
                501,
                &"a".repeat(48)
            )
            .is_err()
        );
    }
}
