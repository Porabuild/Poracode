use super::*;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ForgeKind {
    GitHub,
    GitLab,
    Forgejo,
    Gitea,
    Bitbucket,
    AzureDevOps,
    GitCafe,
}

impl ForgeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GitHub => "github",
            Self::GitLab => "gitlab",
            Self::Forgejo => "forgejo",
            Self::Gitea => "gitea",
            Self::Bitbucket => "bitbucket",
            Self::AzureDevOps => "azure-devops",
            Self::GitCafe => "gitcafe",
        }
    }

    pub fn from_str_opt(value: &str) -> Option<Self> {
        match value {
            "github" => Some(Self::GitHub),
            "gitlab" => Some(Self::GitLab),
            "forgejo" => Some(Self::Forgejo),
            "gitea" => Some(Self::Gitea),
            "bitbucket" => Some(Self::Bitbucket),
            "azure-devops" => Some(Self::AzureDevOps),
            "gitcafe" => Some(Self::GitCafe),
            _ => None,
        }
    }

    pub fn capabilities_json(self, auto_fix: bool) -> Value {
        let all_merges = json!(["merge", "squash", "rebase"]);
        let all_reviews = json!(["approve", "request-changes", "comment"]);
        let all_reactions = json!([
            "+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"
        ]);
        match self {
            Self::GitHub => json!({
                "viewedFiles": "forge",
                "commentEditing": ["conversation", "inline"],
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": true,
                "updateBranch": true,
                "rebaseBranch": true,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "expectedHeadMerge": true,
                "autoMerge": true,
                "autoFix": auto_fix,
                "adminMerge": true,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reactions": all_reactions,
                "reviewDrafts": true,
                "mergeQueue": true,
                "stacks": true,
                "stackActions": true,
            }),
            Self::GitLab => json!({
                "viewedFiles": "host",
                "commentEditing": ["conversation", "inline"],
                "mergeMethods": ["merge", "squash"],
                "reviewDecisions": ["approve", "comment"],
                "draft": true,
                "reopen": true,
                "updateBranch": false,
                "rebaseBranch": true,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "expectedHeadMerge": true,
                "autoMerge": true,
                "autoFix": auto_fix,
                "adminMerge": false,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reactions": all_reactions,
                "reviewDrafts": true,
            }),
            // Only what this host's adapter performs. An automatic fix needs the
            // checks, conflicts and reviews that some adapters cannot read.
            Self::Forgejo | Self::Gitea => json!({
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": false,
                "reopen": true,
                "updateBranch": true,
                "rebaseBranch": true,
                "edit": true,
                "checks": false,
                "reviewThreads": false,
                "expectedHeadMerge": true,
                "autoMerge": false,
                "autoFix": false,
                "adminMerge": false,
            }),
            Self::Bitbucket => json!({
                "commentEditing": ["conversation", "inline"],
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": false,
                "updateBranch": false,
                "rebaseBranch": false,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "expectedHeadMerge": false,
                "autoMerge": false,
                "autoFix": auto_fix,
                "adminMerge": false,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reviewDrafts": true,
            }),
            Self::AzureDevOps => json!({
                "viewedFiles": "host",
                "mergeMethods": all_merges,
                "reviewDecisions": all_reviews,
                "draft": true,
                "reopen": true,
                "updateBranch": false,
                "rebaseBranch": false,
                "edit": true,
                "checks": true,
                "reviewThreads": true,
                "expectedHeadMerge": true,
                "autoMerge": false,
                "autoFix": auto_fix,
                "adminMerge": false,
                "labels": true,
                "reviewRequests": true,
                "convertToDraft": true,
                "commitDiffs": true,
                "reviewDrafts": true,
            }),
            Self::GitCafe => json!({
                "viewedFiles": "host",
                "mergeMethods": [],
                "reviewDecisions": ["comment"],
                "draft": false,
                "reopen": false,
                "updateBranch": false,
                "rebaseBranch": false,
                "edit": true,
                "checks": false,
                "reviewThreads": false,
                "expectedHeadMerge": false,
                "autoMerge": false,
                "autoFix": false,
                "adminMerge": false,
            }),
        }
    }
}
