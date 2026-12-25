//! The labels and reviewers GitHub offers for a pull request.

use super::*;

const LABEL_PAGE: usize = 100;
const LABEL_PAGES: usize = 3;

const REVIEWER_USERS_QUERY: &str = "
  query($owner: String!, $name: String!, $number: Int!, $search: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { author { login } }
      assignableUsers(query: $search, first: 40) { totalCount nodes { login name avatarUrl } }
    }
  }
";

// Teams are requestable only on organization repositories and readable only
// with `read:org`.
const REVIEWER_TEAMS_QUERY: &str = "
  query($owner: String!, $search: String) {
    organization(login: $owner) {
      teams(query: $search, first: 10) { totalCount nodes { combinedSlug name avatarUrl } }
    }
  }
";

/// A connection's mapped nodes, and whether it holds more than it returned.
fn reviewers_of(connection: &Value, kind: &str) -> (Vec<Value>, bool) {
    let nodes = review::rows(&connection["nodes"]);
    let truncated = connection["totalCount"]
        .as_u64()
        .is_some_and(|total| total > nodes.len() as u64);
    let reviewers = nodes
        .iter()
        .filter_map(|node| {
            let mut node = node.clone();
            node["__typename"] = json!(kind);
            map_reviewer(&node)
        })
        .collect();
    (reviewers, truncated)
}

impl ForgeService {
    pub(super) fn gh_label_candidates(&self, repo: &ResolvedRepo) -> Result<Value, String> {
        let mut labels = Vec::new();
        for page in 1..=LABEL_PAGES {
            let out = self.run_gh(
                repo,
                &[
                    "api",
                    &format!(
                        "repos/{}/labels?per_page={LABEL_PAGE}&page={page}",
                        repo.repository
                    ),
                ],
            )?;
            let found: Vec<Value> =
                serde_json::from_str(&out).map_err(|_| http::RESPONSE_INVALID.to_owned())?;
            labels.extend(found.iter().filter_map(map_label));
            if found.len() < LABEL_PAGE {
                return Ok(json!({ "labels": labels, "truncated": false }));
            }
        }
        // A full last page may hide more.
        Ok(json!({ "labels": labels, "truncated": true }))
    }

    pub(super) fn gh_reviewer_candidates(
        &self,
        repo: &ResolvedRepo,
        number: u64,
        query: Option<&str>,
    ) -> Result<Value, String> {
        let number = format!("number={number}");
        let search = query.map(|query| format!("search={query}"));
        let mut variables = vec![("-F", "owner={owner}")];
        if let Some(search) = &search {
            variables.push(("-f", search));
        }
        let teams = self
            .graphql(repo, REVIEWER_TEAMS_QUERY, &variables)
            .ok()
            .and_then(|out| serde_json::from_str::<Value>(&out).ok())
            .unwrap_or_default();
        variables.extend([("-F", "name={repo}"), ("-F", number.as_str())]);
        let out = self.graphql(repo, REVIEWER_USERS_QUERY, &variables)?;
        let users: Value =
            serde_json::from_str(&out).map_err(|_| http::RESPONSE_INVALID.to_owned())?;
        let repository = &users["data"]["repository"];
        if !repository.is_object() {
            return Err(http::RESPONSE_INVALID.to_owned());
        }
        let (mut reviewers, more_users) = reviewers_of(&repository["assignableUsers"], "User");
        // GitHub refuses a review request to the review's own author.
        let author = &repository["pullRequest"]["author"]["login"];
        reviewers.retain(|user| user["login"] != *author);
        let (teams, more_teams) = reviewers_of(&teams["data"]["organization"]["teams"], "Team");
        reviewers.extend(teams);
        Ok(json!({ "reviewers": reviewers, "truncated": more_users || more_teams }))
    }
}
