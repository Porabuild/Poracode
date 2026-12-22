//! The skill marketplaces (skills.sh and Skills Directory) and downloading a
//! listed skill from its GitHub repository. Everything here comes from a web
//! page or a repository someone else controls.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{Value, json};
use url::Url;

use super::{
    compute_skill_digest, is_valid_skill_name, manifest, read_skill_frontmatter,
    validate_skill_file,
};
use crate::portable_path::is_portable_relative_path;
use poracode_supervisor::skills_scanner::SKILL_FILE_NAME;

const CACHE_TTL: Duration = Duration::from_secs(300);
const MAX_LISTING_BYTES: u64 = 5 * 1024 * 1024;
const MAX_TREE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_FILES: usize = 200;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SKILL_BYTES: u64 = 10 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY: usize = 8;
const SKILLS_SH: &str = "skills-sh";
const SKILLS_DIRECTORY: &str = "skills-directory";
const GITHUB_HEADERS: &[(&str, &str)] = &[
    ("Accept", "application/vnd.github+json"),
    ("X-GitHub-Api-Version", "2022-11-28"),
];

/// The one network operation the marketplaces need.
pub(super) trait Fetch: Send + Sync {
    /// Status and body. A body over `limit` bytes is an error.
    fn fetch(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        limit: u64,
    ) -> Result<(u16, Vec<u8>), String>;
}

impl Fetch for ureq::Agent {
    fn fetch(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        limit: u64,
    ) -> Result<(u16, Vec<u8>), String> {
        let mut request = self.get(url).header("User-Agent", "Poracode");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = request.call().map_err(|e| format!("Request failed: {e}"))?;
        let status = response.status().as_u16();
        let mut body = Vec::new();
        response
            .into_body()
            .as_reader()
            .take(limit + 1)
            .read_to_end(&mut body)
            .map_err(|e| format!("Failed reading the response: {e}"))?;
        if body.len() as u64 > limit {
            return Err("The response is too large.".to_owned());
        }
        Ok((status, body))
    }
}

fn get(
    http: &dyn Fetch,
    service: &str,
    url: &str,
    headers: &[(&str, &str)],
    limit: u64,
) -> Result<Vec<u8>, String> {
    let (status, body) = http.fetch(url, headers, limit)?;
    if !(200..300).contains(&status) {
        return Err(format!("{service} returned HTTP {status}."));
    }
    Ok(body)
}

/// Marketplace, query and sort of one listing request.
type Request = (String, String, String);

/// Listings by request, and the listed skills an install may name.
#[derive(Default)]
pub(super) struct Marketplace {
    listings: Mutex<HashMap<Request, (Instant, Value)>>,
    skills: Mutex<HashMap<String, Value>>,
}

impl Marketplace {
    pub(super) fn clear(&self) {
        self.listings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.skills
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }

    pub(super) fn list(&self, http: &dyn Fetch, params: &Value) -> Result<Value, String> {
        let marketplace = params["marketplace"].as_str().unwrap_or(SKILLS_SH);
        if marketplace != SKILLS_SH && marketplace != SKILLS_DIRECTORY {
            return Err("Unknown skill marketplace.".to_owned());
        }
        let query = params["query"].as_str().unwrap_or("").trim();
        if query.chars().count() > 200 {
            return Err("The marketplace query is too long.".to_owned());
        }
        let sort = params["sort"].as_str().unwrap_or("rank");
        if !matches!(sort, "rank" | "stars" | "recent" | "votes") {
            return Err("Unknown marketplace sort.".to_owned());
        }
        let key = (marketplace.to_owned(), query.to_owned(), sort.to_owned());
        {
            let cached = self.listings.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((at, result)) = cached.get(&key)
                && at.elapsed() < CACHE_TTL
            {
                return Ok(result.clone());
            }
        }
        let result = if marketplace == SKILLS_DIRECTORY {
            list_skills_directory(http, query, sort)?
        } else {
            list_skills_sh(http, query, sort)?
        };
        {
            let mut skills = self.skills.lock().unwrap_or_else(|p| p.into_inner());
            for skill in result["skills"].as_array().into_iter().flatten() {
                if let Some(id) = skill["id"].as_str() {
                    skills.insert(format!("{marketplace}:{id}"), skill.clone());
                }
            }
        }
        self.listings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(key, (Instant::now(), result.clone()));
        Ok(result)
    }

    /// A skill this host listed; installing never takes a repository from the caller.
    pub(super) fn listed(&self, marketplace: &str, id: &str) -> Option<Value> {
        self.skills
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&format!("{marketplace}:{id}"))
            .cloned()
    }
}

fn list_skills_sh(http: &dyn Fetch, query: &str, sort: &str) -> Result<Value, String> {
    let body = get(
        http,
        "Skills.sh",
        "https://www.skills.sh/",
        &[],
        MAX_LISTING_BYTES,
    )?;
    let query_lower = query.to_lowercase();
    let mut skills = parse_skills_sh(&String::from_utf8_lossy(&body))?;
    skills.retain(|skill| {
        query_lower.is_empty()
            || format!(
                "{} {}",
                skill["name"].as_str().unwrap_or(""),
                skill["source"].as_str().unwrap_or("")
            )
            .to_lowercase()
            .contains(&query_lower)
    });
    if sort == "recent" {
        skills.sort_by_key(|skill| {
            std::cmp::Reverse(
                skill["weeklyInstalls"]
                    .as_array()
                    .and_then(|weeks| weeks.last())
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            )
        });
    }
    if skills.is_empty() && query.is_empty() {
        return Err("Skills.sh returned no usable skills.".to_owned());
    }
    let total = skills.len();
    Ok(json!({ "marketplace": SKILLS_SH, "skills": skills, "total": total }))
}

/// skills.sh has no listing API: its page embeds the ranking as escaped JSON.
fn parse_skills_sh(html: &str) -> Result<Vec<Value>, String> {
    let pattern = Regex::new(
        r#"\{\\"source\\":\\"([^"\\]+)\\",\\"skillId\\":\\"([^"\\]+)\\",\\"name\\":\\"([^"\\]+)\\",\\"installs\\":(\d+),\\"weeklyInstalls\\":\[([0-9,]*)\](,\\"isOfficial\\":true)?\}"#,
    )
    .map_err(|e| e.to_string())?;
    let mut seen = HashSet::new();
    let mut skills = Vec::new();
    for found in pattern.captures_iter(html) {
        let text = |index: usize| found.get(index).map_or("", |m| m.as_str());
        let id = format!("{}/{}", text(1), text(2));
        if !seen.insert(id.clone()) {
            continue;
        }
        let weekly: Vec<u64> = text(5)
            .split(',')
            .filter_map(|value| value.parse().ok())
            .collect();
        skills.push(json!({
            "id": id,
            "marketplace": SKILLS_SH,
            "source": text(1),
            "skillId": text(2),
            "name": text(3),
            "installs": text(4).parse::<u64>().unwrap_or(0),
            "weeklyInstalls": weekly,
            "official": found.get(6).is_some(),
            "rank": skills.len() + 1,
        }));
    }
    Ok(skills)
}

fn list_skills_directory(http: &dyn Fetch, query: &str, sort: &str) -> Result<Value, String> {
    let mut url =
        Url::parse("https://www.skillsdirectory.com/api/registry").map_err(|e| e.to_string())?;
    {
        let mut pairs = url.query_pairs_mut();
        if !query.is_empty() {
            pairs.append_pair("q", query);
        }
        pairs.append_pair("limit", "100");
        pairs.append_pair("sort", if sort == "rank" { "stars" } else { sort });
    }
    let body = get(
        http,
        "Skills Directory",
        url.as_str(),
        &[],
        MAX_LISTING_BYTES,
    )?;
    let data: Value = serde_json::from_slice(&body)
        .map_err(|_| "Skills Directory returned invalid data.".to_owned())?;
    let raw = data["skills"]
        .as_array()
        .ok_or_else(|| "Skills Directory returned invalid data.".to_owned())?;
    let skills: Vec<Value> = raw
        .iter()
        .enumerate()
        .filter_map(|(index, item)| directory_skill(index, item))
        .collect();
    let total = data["pagination"]["total"]
        .as_u64()
        .unwrap_or(skills.len() as u64);
    Ok(json!({ "marketplace": SKILLS_DIRECTORY, "skills": skills, "total": total }))
}

fn directory_skill(index: usize, item: &Value) -> Option<Value> {
    let slug = item["slug"].as_str()?;
    let name = item["name"].as_str().filter(|name| !name.is_empty())?;
    let source = item["repository"].as_str()?;
    let (owner, _) = github_repository(source)?;
    let skill_id = slug
        .get(..owner.len() + 1)
        .filter(|prefix| prefix.eq_ignore_ascii_case(&format!("{owner}-")))
        .map_or(slug, |prefix| &slug[prefix.len()..]);
    if !is_valid_skill_name(skill_id) {
        return None;
    }
    let mut skill = json!({
        "id": slug,
        "marketplace": SKILLS_DIRECTORY,
        "name": name,
        "source": source,
        "sourceUrl": format!("https://github.com/{source}"),
        "skillId": skill_id,
        "official": item["verified"] == true,
        "rank": index + 1,
    });
    if let Some(description) = item["description"].as_str() {
        skill["description"] = json!(description);
    }
    for key in ["stars", "votes"] {
        if let Some(value) = item[key].as_u64() {
            skill[key] = json!(value);
        }
    }
    Some(skill)
}

/// `owner/repo`, neither part able to change the request path.
fn github_repository(source: &str) -> Option<(&str, &str)> {
    let (owner, repo) = source.split_once('/')?;
    let plain = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    };
    (plain(owner) && plain(repo)).then_some((owner, repo))
}

/// The folder name a listed skill installs under.
pub(super) fn install_name(entry: &Value) -> Result<&str, String> {
    entry["skillId"]
        .as_str()
        .filter(|name| is_valid_skill_name(name) && is_portable_relative_path(name))
        .ok_or_else(|| "The marketplace skill has no usable name.".to_owned())
}

struct RemoteFile {
    /// Path inside the repository.
    path: String,
    /// Path inside the skill folder.
    relative: String,
}

fn url_with_segments<'a>(
    base: &str,
    segments: impl IntoIterator<Item = &'a str>,
) -> Result<String, String> {
    let mut url = Url::parse(base).map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|()| "Invalid marketplace URL.".to_owned())?
        .pop_if_empty()
        .extend(segments);
    Ok(url.to_string())
}

/// Downloads every file of a listed skill into `staged`, which must not exist,
/// checks its SKILL.md and marks it as a Poracode copy.
pub(super) fn download(http: &dyn Fetch, entry: &Value, staged: &Path) -> Result<(), String> {
    let skill_id = install_name(entry)?;
    let (owner, repo) = entry["source"]
        .as_str()
        .and_then(github_repository)
        .ok_or_else(|| "Only GitHub marketplace skills can be installed.".to_owned())?;
    let api = "https://api.github.com/";
    let repository: Value = serde_json::from_slice(&get(
        http,
        "GitHub",
        &url_with_segments(api, ["repos", owner, repo])?,
        GITHUB_HEADERS,
        MAX_LISTING_BYTES,
    )?)
    .map_err(|_| "GitHub returned invalid data.".to_owned())?;
    let branch = repository["default_branch"]
        .as_str()
        .filter(|branch| !branch.is_empty())
        .ok_or_else(|| "GitHub did not return a default branch.".to_owned())?;
    let tree_url = format!(
        "{}?recursive=1",
        url_with_segments(api, ["repos", owner, repo, "git", "trees", branch])?
    );
    let tree: Value = serde_json::from_slice(&get(
        http,
        "GitHub",
        &tree_url,
        GITHUB_HEADERS,
        MAX_TREE_BYTES,
    )?)
    .map_err(|_| "GitHub returned invalid data.".to_owned())?;
    let (prefix, files) = select_files(&tree, skill_id)?;

    let downloads = url_with_segments("https://raw.githubusercontent.com/", [owner, repo, branch])?;
    fs::create_dir_all(staged).map_err(|e| format!("Failed creating the skill folder: {e}"))?;
    let mut total = 0u64;
    for batch in files.chunks(DOWNLOAD_CONCURRENCY) {
        let results: Vec<Result<u64, String>> = std::thread::scope(|scope| {
            let workers: Vec<_> = batch
                .iter()
                .map(|file| scope.spawn(|| download_file(http, &downloads, file, staged)))
                .collect();
            workers
                .into_iter()
                .map(|worker| {
                    worker
                        .join()
                        .unwrap_or_else(|_| Err("A download failed.".to_owned()))
                })
                .collect()
        });
        for size in results {
            total += size?;
        }
        if total > MAX_SKILL_BYTES {
            return Err("The marketplace skill is too large.".to_owned());
        }
    }

    let skill_file = staged.join(SKILL_FILE_NAME);
    let (name, description) = read_skill_frontmatter(&skill_file, skill_id);
    if let (false, reason, _) = validate_skill_file(&skill_file, skill_id, &name, &description) {
        return Err(format!(
            "Cannot install an invalid skill ({}).",
            reason.unwrap_or("invalid")
        ));
    }
    manifest::write(
        staged,
        manifest::MODE_COPY,
        format!("https://github.com/{owner}/{repo}/tree/{branch}/{prefix}"),
        compute_skill_digest(staged)?,
    )
}

fn download_file(
    http: &dyn Fetch,
    downloads: &str,
    file: &RemoteFile,
    staged: &Path,
) -> Result<u64, String> {
    let url = url_with_segments(downloads, file.path.split('/'))?;
    let contents = get(http, "GitHub", &url, &[], MAX_FILE_BYTES)?;
    let target = staged.join(&file.relative);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating a skill folder: {e}"))?;
    }
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .and_then(|mut output| output.write_all(&contents))
        .map_err(|e| format!("Failed writing a skill file: {e}"))?;
    Ok(contents.len() as u64)
}

/// The files of the one folder named `skill_id` that holds a SKILL.md, refusing
/// anything that could write outside it, link elsewhere or fill the disk.
fn select_files(tree: &Value, skill_id: &str) -> Result<(String, Vec<RemoteFile>), String> {
    let entries = tree["tree"]
        .as_array()
        .filter(|_| tree["truncated"] != true)
        .ok_or_else(|| "GitHub returned an incomplete repository tree.".to_owned())?;
    let blobs: Vec<(&str, &Value)> = entries
        .iter()
        .filter(|entry| entry["type"] == "blob")
        .filter_map(|entry| Some((entry["path"].as_str()?, entry)))
        .collect();
    let folders: Vec<&str> = blobs
        .iter()
        .filter_map(|(path, _)| path.strip_suffix(SKILL_FILE_NAME)?.strip_suffix('/'))
        .filter(|folder| folder.rsplit('/').next() == Some(skill_id))
        .collect();
    let [prefix] = folders.as_slice() else {
        return Err("The marketplace skill folder could not be identified unambiguously.".into());
    };
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let mut declared = 0u64;
    for (path, entry) in blobs {
        let Some(relative) = path
            .strip_prefix(prefix)
            .and_then(|rest| rest.strip_prefix('/'))
        else {
            continue;
        };
        if entry["mode"] == "120000" {
            return Err("Marketplace skill links are not supported.".to_owned());
        }
        // Names that differ only in case are one file on Windows and macOS.
        if !is_portable_relative_path(relative) || !seen.insert(relative.to_lowercase()) {
            return Err("The marketplace skill contains an invalid path.".to_owned());
        }
        declared = declared.saturating_add(entry["size"].as_u64().unwrap_or(0));
        files.push(RemoteFile {
            path: path.to_owned(),
            relative: relative.to_owned(),
        });
        if files.len() > MAX_FILES {
            return Err("The marketplace skill contains too many files.".to_owned());
        }
    }
    if declared > MAX_SKILL_BYTES {
        return Err("The marketplace skill is too large.".to_owned());
    }
    Ok(((*prefix).to_owned(), files))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
