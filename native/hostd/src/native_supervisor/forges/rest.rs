//! The hosts reached over their HTTP APIs rather than `gh`: a review adapter,
//! or the Bitbucket and Azure DevOps paths.

use super::*;
use crate::native_supervisor::forges_bitbucket_azure as bitbucket_azure;

impl ForgeService {
    pub(super) fn api_list_prs(
        &self,
        repo: &ResolvedRepo,
        state: &str,
        branch: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        match self.review_adapter(repo) {
            Some(adapter) => adapter.list(state, branch),
            None => bitbucket_azure::list_prs(self, repo, state, branch),
        }
    }

    pub(super) fn api_create_pr(
        &self,
        repo: &ResolvedRepo,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        is_draft: bool,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => adapter.create(branch, base_branch, title, body, is_draft),
            None => {
                bitbucket_azure::create_pr(self, repo, branch, base_branch, title, body, is_draft)
            }
        }
    }

    pub(super) fn api_merge_pr(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        method: &str,
        expected_head: Option<&str>,
        admin: bool,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => {
                adapter.merge(pr_number, method, expected_head)?;
                Ok(Value::Null)
            }
            None => bitbucket_azure::merge_pr(self, repo, pr_number, method, expected_head, admin),
        }
    }

    pub(super) fn api_set_pr_state(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        state: &str,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => {
                adapter.set_state(pr_number, state)?;
                Ok(Value::Null)
            }
            None => bitbucket_azure::set_pr_state(self, repo, pr_number, state),
        }
    }

    pub(super) fn api_update_pr_branch(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        rebase: bool,
    ) -> Result<Value, String> {
        let adapter = self.review_adapter(repo).ok_or_else(|| unsupported(repo))?;
        adapter.update_branch(pr_number, rebase)?;
        Ok(Value::Null)
    }

    pub(super) fn api_get_pr_files(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => Ok(json!({ "files": adapter.files(pr_number)? })),
            None => bitbucket_azure::get_pr_files(self, repo, pr_number),
        }
    }

    pub(super) fn api_get_pr_diff(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => Ok(json!({ "diff": adapter.diff(pr_number)? })),
            None => bitbucket_azure::get_pr_diff(self, repo, pr_number),
        }
    }

    pub(super) fn api_get_pr_details(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => adapter.details(pr_number),
            None => bitbucket_azure::get_pr_details(self, repo, pr_number),
        }
    }

    pub(super) fn api_get_pr_review_threads(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        let Some(adapter) = self.review_adapter(repo) else {
            return bitbucket_azure::get_pr_review_threads(self, repo, pr_number);
        };
        let threads = adapter.threads(pr_number)?;
        let comments: Vec<Value> = threads
            .iter()
            .flat_map(|thread| review::rows(&thread["comments"]))
            .cloned()
            .collect();
        Ok(json!({ "threads": threads, "comments": comments }))
    }

    pub(super) fn api_post_pr_comment(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        body: &str,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => adapter.comment(pr_number, body),
            None => bitbucket_azure::post_pr_comment(self, repo, pr_number, body),
        }
    }

    pub(super) fn api_submit_pr_review(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        decision: &str,
        body: &str,
    ) -> Result<Value, String> {
        match self.review_adapter(repo) {
            Some(adapter) => {
                adapter.review(pr_number, decision, body)?;
                Ok(Value::Null)
            }
            None => bitbucket_azure::submit_pr_review(self, repo, pr_number, decision, body),
        }
    }

    pub(super) fn api_edit_pr(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        params: &Value,
    ) -> Result<Value, String> {
        let Some(adapter) = self.review_adapter(repo) else {
            return bitbucket_azure::edit_pr(self, repo, pr_number, params);
        };
        adapter.edit(
            pr_number,
            params["title"].as_str(),
            params["body"].as_str(),
            params["baseBranch"].as_str(),
        )?;
        Ok(Value::Null)
    }
}
