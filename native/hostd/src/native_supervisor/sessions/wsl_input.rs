//! A turn's file references, as an agent inside a WSL distribution reads them.

use super::super::wsl_launch::WslTarget;
use super::*;

/// The prompt and segments with host paths replaced by their Linux ones. The
/// prompt names files as `@path`, built from the segments.
pub(super) fn localize(
    target: &WslTarget,
    prompt: &str,
    segments: Option<&Value>,
) -> Result<(String, Option<Value>), String> {
    localize_unless(target, prompt, segments, |_| false)
}

/// [`localize`], leaving the path of a segment the host reads itself.
fn localize_unless(
    target: &WslTarget,
    prompt: &str,
    segments: Option<&Value>,
    host_reads: impl Fn(&Value) -> bool,
) -> Result<(String, Option<Value>), String> {
    let mut segments = segments.cloned();
    let mut renamed = Vec::new();
    for segment in segments
        .as_mut()
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if host_reads(segment) {
            continue;
        }
        let Some(host) = segment["path"].as_str().filter(|path| !path.is_empty()) else {
            continue;
        };
        let linux = target.linux_path(host)?;
        if linux != host {
            renamed.push((format!("@{host}"), format!("@{linux}")));
            segment["path"] = Value::String(linux);
        }
    }
    // Longest first, so a path that starts another one does not split it.
    renamed.sort_by_key(|(host, _)| std::cmp::Reverse(host.len()));
    let mut prompt = prompt.to_owned();
    for (host, linux) in renamed {
        prompt = prompt.replace(&host, &linux);
    }
    Ok((prompt, segments))
}

impl ThreadSessionInner {
    /// What the thread's agent is given for `prompt` and `segments`.
    pub(super) fn agent_input(
        &self,
        thread_id: &str,
        prompt: &str,
        segments: Option<&Value>,
    ) -> Result<(String, Option<Value>), String> {
        let unchanged = || Ok((prompt.to_owned(), segments.cloned()));
        let (target, handle, location, config, cwd) = {
            let state = lock_unpoisoned(&self.state);
            let Some(session) = state.sessions.get(thread_id) else {
                return unchanged();
            };
            (
                session.agent_wsl.clone(),
                session.structured_handle.clone(),
                session.skill_location.clone(),
                session.config.clone(),
                session.cwd.clone(),
            )
        };
        if let Some(target) = target {
            return localize(&target, prompt, segments);
        }
        // An agent in a distribution behind a process that reads on the host.
        if let Some(host_reads) = handle.and_then(|handle| handle.host_read_attachments())
            && let Some(target) = WslTarget::select(&location, &config, &cwd)?
        {
            return localize_unless(&target, prompt, segments, host_reads);
        }
        unchanged()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn attachment_paths_are_named_as_the_distribution_sees_them() {
        let target = WslTarget {
            distro: "Ubuntu".to_owned(),
            cwd: "/home/me/repo".to_owned(),
        };
        let segments = json!([
            {"kind":"text", "content":"compare"},
            {"kind":"attachment", "path":r"C:\Users\me\a b.png"},
            {"kind":"attachment", "path":r"C:\Users\me\a b.png.bak"},
            {"kind":"file", "path":"src/main.rs"},
            {"kind":"file", "path":r"\\wsl.localhost\Ubuntu\etc\hosts"}
        ]);
        let prompt = super::super::input::format_prompt_from_segments(Some(&segments), "");
        let (prompt, localized) = localize(&target, &prompt, Some(&segments)).unwrap();
        assert_eq!(
            prompt,
            "compare @/mnt/c/Users/me/a b.png @/mnt/c/Users/me/a b.png.bak @src/main.rs @/etc/hosts"
        );
        assert_eq!(
            super::super::input::format_prompt_from_segments(localized.as_ref(), ""),
            prompt
        );
        let other = json!([{"kind":"file", "path":r"\\wsl.localhost\Debian\f"}]);
        assert!(localize(&target, "", Some(&other)).is_err());
    }

    #[test]
    fn a_file_the_host_reads_keeps_its_host_path() {
        let target = WslTarget {
            distro: "Ubuntu".to_owned(),
            cwd: "/home/me/repo".to_owned(),
        };
        let segments = json!([
            {"kind":"attachment", "path":r"C:\Users\me\a.png"},
            {"kind":"attachment", "path":r"C:\Users\me\build.log"}
        ]);
        let prompt = super::super::input::format_prompt_from_segments(Some(&segments), "");
        let (prompt, _) = localize_unless(&target, &prompt, Some(&segments), |segment| {
            segment["path"]
                .as_str()
                .is_some_and(|path| path.ends_with(".png"))
        })
        .unwrap();
        assert_eq!(prompt, r"@C:\Users\me\a.png @/mnt/c/Users/me/build.log");
    }
}
