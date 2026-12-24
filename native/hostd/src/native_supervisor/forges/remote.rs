use super::*;

pub fn parse_git_remote_fetch_line(line: &str) -> Option<(String, String)> {
    let line = line.trim_end();
    let idx = line.find("(fetch)")?;
    let before = line[..idx].trim_end();
    let after = line[idx + "(fetch)".len()..].trim();
    if !after.is_empty() && !(after.starts_with('[') && after.ends_with(']')) {
        return None;
    }
    let mut parts = before.split_whitespace();
    let name = parts.next()?.to_owned();
    let url = parts.next()?.to_owned();
    if parts.next().is_some() {
        return None;
    }
    Some((name, url))
}

pub fn normalize_forge_host(value: &str) -> Result<String, String> {
    let candidate = if value.contains("://") {
        value.to_owned()
    } else {
        format!("https://{value}")
    };
    let url = Url::parse(&candidate)
        .map_err(|_| "Source host must be an HTTPS URL without credentials.".to_owned())?;
    if !url.scheme().eq_ignore_ascii_case("https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Source host must be an HTTPS URL without credentials.".to_owned());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

impl ForgeRemote {
    /// Whether `host`, which may name a base path, serves this remote.
    pub(super) fn is_on(&self, host: &str) -> bool {
        host == self.host
            || host
                .strip_prefix(&self.host)
                .and_then(|rest| rest.strip_prefix('/'))
                .is_some_and(|base| self.path.starts_with(&format!("{base}/")))
    }
}

pub(super) fn is_ssh_remote(url: &str) -> bool {
    url.starts_with("ssh://") || !url.contains("://")
}

/// The host of an SSH remote as written: aliases are case-sensitive.
pub(super) fn ssh_remote_host(url: &str) -> Option<&str> {
    if !is_ssh_remote(url) {
        return None;
    }
    let authority = match url.strip_prefix("ssh://") {
        Some(rest) => rest.split('/').next()?,
        None => url.split_once(':')?.0,
    };
    let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = host.split_once(':').map_or(host, |(host, _)| host);
    (!host.is_empty()).then_some(host)
}

pub fn known_forge(host: &str) -> Option<ForgeKind> {
    let url = Url::parse(host).ok()?;
    let name = url.host_str()?;
    if name == "github.com" || name.ends_with(".ghe.com") {
        return Some(ForgeKind::GitHub);
    }
    if name == "gitlab.com" {
        return Some(ForgeKind::GitLab);
    }
    if name == "codeberg.org" {
        return Some(ForgeKind::Forgejo);
    }
    if name == "gitea.com" {
        return Some(ForgeKind::Gitea);
    }
    if name == "bitbucket.org" {
        return Some(ForgeKind::Bitbucket);
    }
    if name == "dev.azure.com" || name.ends_with(".visualstudio.com") {
        return Some(ForgeKind::AzureDevOps);
    }
    if name == "git.cafe" || name == "staging.git.cafe" {
        return Some(ForgeKind::GitCafe);
    }
    None
}

pub fn parse_forge_remote(value: &str, remote: &str) -> Option<ForgeRemote> {
    let normalized_url = if value.contains("://") {
        value.to_owned()
    } else {
        // SCP syntax: [user@]host:path
        let colon = value.find(':')?;
        let left = &value[..colon];
        let right = &value[colon + 1..];
        if left.is_empty() || right.is_empty() || left.contains('/') {
            return None;
        }
        let host_part = left.rsplit_once('@').map_or(left, |(_, h)| h);
        format!("ssh://{host_part}/{right}")
    };

    let url = Url::parse(&normalized_url).ok()?;
    if !matches!(url.scheme(), "https" | "http" | "ssh") {
        return None;
    }
    let hostname = url.host_str()?;
    let host_with_port = match url.port() {
        Some(port) if url.scheme() != "ssh" => format!("{hostname}:{port}"),
        _ => hostname.to_owned(),
    };
    let raw_path = url.path().trim_matches('/');
    let trimmed = raw_path.strip_suffix(".git").unwrap_or(raw_path);
    let mut parts: Vec<String> = Vec::new();
    for seg in trimmed.split('/') {
        let decoded = percent_decode(seg)?;
        if decoded.is_empty()
            || decoded == "."
            || decoded == ".."
            || decoded.contains('\\')
            || decoded.contains('\0')
            || decoded.contains('/')
        {
            return None;
        }
        parts.push(decoded);
    }

    if hostname == "ssh.dev.azure.com"
        && parts.first().map(String::as_str) == Some("v3")
        && parts.len() == 4
    {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", url_encode(&parts[1])),
            path: format!("{}/{}", parts[2], parts[3]),
            remote: remote.to_owned(),
        });
    }
    if hostname == "dev.azure.com" && parts.len() == 4 && parts[2] == "_git" {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", url_encode(&parts[0])),
            path: format!("{}/{}", parts[1], parts[3]),
            remote: remote.to_owned(),
        });
    }
    if hostname.ends_with(".visualstudio.com")
        && let Some(idx) = parts.iter().position(|p| p == "_git")
    {
        if idx == 0 || idx + 1 >= parts.len() {
            return None;
        }
        return Some(ForgeRemote {
            host: format!("https://{host_with_port}"),
            path: format!("{}/{}", parts[idx - 1], parts[idx + 1]),
            remote: remote.to_owned(),
        });
    }

    if parts.len() >= 2 {
        Some(ForgeRemote {
            host: format!("https://{host_with_port}"),
            path: parts.join("/"),
            remote: remote.to_owned(),
        })
    } else {
        None
    }
}

pub fn map_pr_state(raw_state: &str, is_draft: bool) -> &'static str {
    let upper = raw_state.to_ascii_uppercase();
    match upper.as_str() {
        "MERGED" => "merged",
        "CLOSED" | "DECLINED" | "ABANDONED" => "closed",
        _ if is_draft => "draft",
        _ => "open",
    }
}
