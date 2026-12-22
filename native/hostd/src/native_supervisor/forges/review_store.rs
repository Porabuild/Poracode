//! Viewed files and review guides. GitHub keeps viewed marks itself; for other
//! hosts they are kept here, in the document earlier releases wrote.

use super::review_diff::{split_unified_diff, viewed_fingerprint};
use super::*;

const VIEWED_FILES: &str = "review-viewed-files.json";
const REVIEW_GUIDES: &str = "review-guides.json";
const DOCUMENT_VERSION: u64 = 1;

const VIEWED_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      files(first: 100, after: $endCursor) {
        nodes { path viewerViewedState }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}"#;

fn pr_number(params: &Value) -> Result<u64, String> {
    params["prNumber"]
        .as_u64()
        .ok_or_else(|| "prNumber is required".to_owned())
}

/// The `entries` object of a stored document. A document this build cannot read
/// is an error, so that it is never written over.
fn read_document(path: &Path, entries: &str) -> Result<Map<String, Value>, String> {
    let unreadable = || format!("{} could not be read.", path.display());
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(_) => return Err(unreadable()),
    };
    let mut document: Value = serde_json::from_str(&text).map_err(|_| unreadable())?;
    match document.get("version").map(Value::as_u64) {
        Some(Some(DOCUMENT_VERSION)) => document[entries]
            .as_object_mut()
            .map(std::mem::take)
            .ok_or_else(unreadable),
        // Written without a version by an early host build: nothing to keep.
        None => Ok(Map::new()),
        Some(_) => Err(unreadable()),
    }
}

fn write_document(path: &Path, entries: &str, values: Map<String, Value>) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("Failed writing state file: {error}");
    let document = json!({ "version": DOCUMENT_VERSION, entries: values });
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(failed)?;
    }
    let staged = path.with_extension("json.tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&staged).map_err(failed)?;
    std::io::Write::write_all(&mut file, document.to_string().as_bytes()).map_err(failed)?;
    drop(file);
    crate::private_file::rename(&staged, path).map_err(failed)
}

fn marks_key(repo: &ResolvedRepo, number: u64) -> String {
    let login = repo.account.as_ref().map_or("", |a| a.login.as_str());
    json!([
        repo.forge.as_str(),
        repo.host,
        login,
        repo.repository,
        number
    ])
    .to_string()
}

impl ForgeService {
    /// GitHub's own viewed states, and the pull request's node id.
    fn gh_viewed_files(
        &self,
        repo: &ResolvedRepo,
        number: u64,
    ) -> Result<(String, Vec<Value>), String> {
        let pages = self.graphql_pages(
            repo,
            VIEWED_QUERY,
            number,
            ".data.repository.pullRequest | {id, files: .files.nodes}",
        )?;
        let id = pages
            .first()
            .and_then(|page| page["id"].as_str())
            .ok_or_else(|| "The source host returned an unreadable response.".to_owned())?
            .to_owned();
        let files = pages
            .iter()
            .filter_map(|page| page["files"].as_array())
            .flatten()
            .map(|file| json!({ "path": file["path"], "fingerprint": file["viewerViewedState"] }))
            .collect();
        Ok((id, files))
    }

    pub(super) fn get_pr_viewed_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let number = pr_number(params)?;
        if repo.forge == ForgeKind::GitHub {
            let (_, files) = self.gh_viewed_files(&repo, number)?;
            return Ok(json!({ "storage": "forge", "files": files }));
        }
        let marks = {
            let _guard = self
                .viewed_files_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            read_document(&self.base_dir.join(VIEWED_FILES), "reviews")?
                .remove(&marks_key(&repo, number))
        };
        self.host_viewed_result(&repo, number, marks)
    }

    /// The stored marks, with the fingerprint of each file as it is now.
    fn host_viewed_result(
        &self,
        repo: &ResolvedRepo,
        number: u64,
        marks: Option<Value>,
    ) -> Result<Value, String> {
        let files: Vec<Value> = marks
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|mark| json!({ "path": mark[0], "fingerprint": mark[1] }))
            .collect();
        let mut result = json!({ "storage": "host", "files": files });
        // Not every host adapter can list files; the marks are still good.
        let current = self.api_get_pr_files(repo, number);
        let diff = self.api_get_pr_diff(repo, number);
        if let (Ok(current), Ok(diff)) = (current, diff) {
            let diff = diff["diff"].as_str().unwrap_or_default();
            let patches = split_unified_diff(diff);
            result["currentFiles"] = map_list(&current["files"], |file| {
                let path = file["path"].as_str()?;
                Some(json!({
                    "path": path,
                    "fingerprint": viewed_fingerprint(
                        patches.get(path).copied(),
                        file["additions"].as_i64().unwrap_or(0),
                        file["deletions"].as_i64().unwrap_or(0),
                    ),
                }))
            })
            .into();
            result["diffHash"] = json!(sha256_hex(diff.as_bytes()));
        }
        Ok(result)
    }

    pub(super) fn set_pr_file_viewed(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let number = pr_number(params)?;
        let path = params["path"]
            .as_str()
            .ok_or_else(|| "path is required".to_owned())?;
        let fingerprint = params["fingerprint"].as_str();
        if repo.forge == ForgeKind::GitHub {
            let (id, files) = self.gh_viewed_files(&repo, number)?;
            if !files.iter().any(|file| file["path"] == path) {
                return Err("That file is not part of the pull request.".to_owned());
            }
            let operation = if fingerprint.is_some() {
                "markFileAsViewed"
            } else {
                "unmarkFileAsViewed"
            };
            let query = format!(
                "mutation($id: ID!, $path: String!) {{ {operation}(input: {{pullRequestId: $id, path: $path}}) {{ clientMutationId }} }}"
            );
            let (id, path) = (format!("id={id}"), format!("path={path}"));
            self.graphql(&repo, &query, &[("-f", &id), ("-f", &path)])?;
            let (_, files) = self.gh_viewed_files(&repo, number)?;
            return Ok(json!({ "storage": "forge", "files": files }));
        }
        let marks = {
            let _guard = self
                .viewed_files_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let file = self.base_dir.join(VIEWED_FILES);
            let mut reviews = read_document(&file, "reviews")?;
            let key = marks_key(&repo, number);
            let mut marks = reviews
                .remove(&key)
                .and_then(|marks| marks.as_array().cloned())
                .unwrap_or_default();
            marks.retain(|mark| mark[0] != path);
            if let Some(fingerprint) = fingerprint {
                marks.push(json!([path, fingerprint]));
            }
            if !marks.is_empty() {
                reviews.insert(key, Value::Array(marks.clone()));
            }
            write_document(&file, "reviews", reviews)?;
            Value::Array(marks)
        };
        self.host_viewed_result(&repo, number, Some(marks))
    }

    pub(super) fn get_pr_review_guide(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let number = pr_number(params)?;
        let diff = self.get_pr_diff(params)?;
        let diff_hash = sha256_hex(diff["diff"].as_str().unwrap_or_default().as_bytes());
        let key = json!([repo.forge.as_str(), repo.host, repo.repository, number]).to_string();
        let guide = {
            let _guard = self
                .review_guides_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            read_document(&self.base_dir.join(REVIEW_GUIDES), "guides")?.remove(&key)
        };
        // A stored guide describes a state this build cannot compare against.
        Ok(json!({
            "status": if guide.is_some() { "ready" } else { "empty" },
            "stale": guide.is_some(),
            "guide": guide,
            "diffHash": diff_hash,
        }))
    }

    pub(super) fn write_pr_review_guide(&self, _params: &Value) -> Result<Value, String> {
        Err("This host cannot generate review guides yet.".to_owned())
    }
}
