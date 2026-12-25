//! The tip of a branch in the project's forge repository, which says whether a
//! local remote-tracking ref is behind or its branch is gone.

use super::review::{Api, encode_path, is_not_found};
use super::*;

#[derive(Debug, Eq, PartialEq)]
pub(in crate::native_supervisor) enum BranchHead {
    /// The repository is readable and has no such branch.
    Absent,
    At(String),
}

const QUERY: &str = "query=query($owner: String!, $name: String!, $qualifiedName: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $qualifiedName) { target { oid } } } }";

fn object_id(value: &Value) -> Option<String> {
    let id = value.as_str()?;
    (matches!(id.len(), 40 | 64) && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| id.to_ascii_lowercase())
}

impl ForgeService {
    /// The host and repository of the checkout's pull requests.
    pub(in crate::native_supervisor) fn repository_identity(
        &self,
        location: &Value,
    ) -> Option<(String, String)> {
        let params = json!({ "projectLocation": location });
        let mut repo = self.locate_repo(&params).ok()??;
        if repo.forge == ForgeKind::GitHub {
            repo = self.pick_gh_account(repo).ok()?;
        }
        Some((repo.host, repo.repository))
    }

    /// `None` unless the forge gave a definite answer for the `expected`
    /// repository: errors and unreadable repositories say nothing.
    pub(in crate::native_supervisor) fn remote_branch_head(
        &self,
        location: &Value,
        branch: &str,
        expected: impl Fn(&str, &str) -> bool,
    ) -> Option<BranchHead> {
        let repo = self
            .resolve_repo(&json!({ "projectLocation": location }))
            .ok()??;
        if !expected(&repo.host, &repo.repository) {
            return None;
        }
        let api = Api {
            service: self,
            repo: &repo,
        };
        match repo.forge {
            ForgeKind::GitHub => self.github_branch_head(&repo, branch),
            ForgeKind::GitLab => {
                let project = format!("projects/{}", url_encode(&repo.repository));
                api_branch_head(&api, &project, "repository/branches", &url_encode(branch))
            }
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let project = format!("repos/{}", encode_path(&repo.repository));
                api_branch_head(&api, &project, "branches", &url_encode(branch))
            }
            ForgeKind::GitCafe | ForgeKind::Bitbucket | ForgeKind::AzureDevOps => None,
        }
    }

    fn github_branch_head(&self, repo: &ResolvedRepo, branch: &str) -> Option<BranchHead> {
        let (owner, name) = repo.repository.split_once('/')?;
        let owner = format!("owner={owner}");
        let name = format!("name={name}");
        let qualified = format!("qualifiedName=refs/heads/{branch}");
        let stdout = self
            .run_gh(
                repo,
                &[
                    "api", "graphql", "-f", &owner, "-f", &name, "-f", &qualified, "-f", QUERY,
                ],
            )
            .ok()?;
        let body: Value = serde_json::from_str(&stdout).ok()?;
        if body["errors"]
            .as_array()
            .is_some_and(|errors| !errors.is_empty())
        {
            return None;
        }
        let repository = body["data"]["repository"].as_object()?;
        let reference = repository.get("ref")?;
        if reference.is_null() {
            return Some(BranchHead::Absent);
        }
        object_id(&reference["target"]["oid"]).map(BranchHead::At)
    }
}

/// A missing branch only counts once its repository has been read.
fn api_branch_head(
    api: &Api<'_>,
    project: &str,
    branches: &str,
    branch: &str,
) -> Option<BranchHead> {
    api.get(project).ok()?;
    match api.get(&format!("{project}/{branches}/{branch}")) {
        Ok(reply) => object_id(&reply["commit"]["id"]).map(BranchHead::At),
        Err(error) if is_not_found(&error) => Some(BranchHead::Absent),
        Err(_) => None,
    }
}
