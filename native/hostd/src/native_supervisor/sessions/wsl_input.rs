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
    let mut segments = segments.cloned();
    let mut renamed = Vec::new();
    for segment in segments
        .as_mut()
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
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
        let target = lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .and_then(|session| session.agent_wsl.clone());
        match target {
            Some(target) => localize(&target, prompt, segments),
            None => Ok((prompt.to_owned(), segments.cloned())),
        }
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
}
