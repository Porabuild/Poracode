//! MCP tool allow/deny filtering (performance-plan Phase 6.2).
//!
//! A thread's MCP tool exposure is described by two pattern lists. Patterns
//! are either exact tool names or globs with `*` wildcards, so a policy can
//! grant a whole server (`github__*`), block a class of mutations
//! (`*_delete`), or name a single tool.
//!
//! Precedence is deny-first: a tool that matches any deny pattern is refused
//! even when an allow pattern also matches it. An empty allow list means
//! "allow everything that is not denied"; a non-empty allow list restricts
//! exposure to matching tools.

/// Allow and deny patterns for MCP tool exposure.
///
/// Both lists hold exact tool names or `*` globs, for example `github__*`,
/// `*_delete`, or `mcp__server__read_file`. Matching is case-sensitive and
/// only `*` is special; it matches any (possibly empty) run of characters.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct McpToolFilterPolicy {
    /// Patterns that permit a tool. Empty means every non-denied tool.
    pub allow: Vec<String>,
    /// Patterns that refuse a tool. Deny always overrides allow.
    pub deny: Vec<String>,
}

impl McpToolFilterPolicy {
    /// Build a policy from explicit allow and deny patterns.
    #[must_use]
    pub fn new(allow: Vec<String>, deny: Vec<String>) -> Self {
        Self { allow, deny }
    }

    /// Whether `tool_name` may be exposed under this policy.
    ///
    /// Deny wins over allow. With no allow patterns every tool is permitted
    /// unless it is denied; otherwise at least one allow pattern must match.
    #[must_use]
    pub fn is_allowed(&self, tool_name: &str) -> bool {
        if self
            .deny
            .iter()
            .any(|pattern| glob_matches(pattern, tool_name))
        {
            return false;
        }
        self.allow.is_empty()
            || self
                .allow
                .iter()
                .any(|pattern| glob_matches(pattern, tool_name))
    }
}

/// Match `value` against a glob `pattern` where only `*` is special.
///
/// A single `*` matches any run of characters, including none. Every other
/// character matches only itself.
fn glob_matches(pattern: &str, value: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let value: Vec<char> = value.chars().collect();
    let (mut pattern_index, mut value_index) = (0, 0);
    let mut star_pattern_index = None;
    let mut star_value_index = 0;

    while value_index < value.len() {
        if pattern_index < pattern.len() && pattern[pattern_index] == value[value_index] {
            pattern_index += 1;
            value_index += 1;
        } else if pattern_index < pattern.len() && pattern[pattern_index] == '*' {
            star_pattern_index = Some(pattern_index);
            pattern_index += 1;
            star_value_index = value_index;
        } else if let Some(star_index) = star_pattern_index {
            // Backtrack: let the last `*` absorb one more character.
            pattern_index = star_index + 1;
            star_value_index += 1;
            value_index = star_value_index;
        } else {
            return false;
        }
    }

    while pattern_index < pattern.len() && pattern[pattern_index] == '*' {
        pattern_index += 1;
    }
    pattern_index == pattern.len()
}

#[cfg(test)]
#[allow(clippy::panic)]
mod tests {
    use super::*;

    fn policy(allow: &[&str], deny: &[&str]) -> McpToolFilterPolicy {
        McpToolFilterPolicy::new(
            allow.iter().map(|pattern| (*pattern).to_owned()).collect(),
            deny.iter().map(|pattern| (*pattern).to_owned()).collect(),
        )
    }

    #[test]
    fn empty_policy_allows_every_tool() {
        let policy = McpToolFilterPolicy::default();
        assert!(policy.is_allowed("github__search"));
        assert!(policy.is_allowed(""));
        assert!(policy.is_allowed("anything"));
    }

    #[test]
    fn allowlist_defaults_to_deny_when_present() {
        let policy = policy(&["github__search", "github__read_file"], &[]);
        assert!(policy.is_allowed("github__search"));
        assert!(policy.is_allowed("github__read_file"));
        assert!(!policy.is_allowed("github__delete_file"));
        assert!(!policy.is_allowed("linear__search"));
    }

    #[test]
    fn allowlist_matching_is_exact_and_case_sensitive() {
        let policy = policy(&["github__search"], &[]);
        assert!(policy.is_allowed("github__search"));
        assert!(!policy.is_allowed("github__search_2"));
        assert!(!policy.is_allowed("github__search "));
        assert!(!policy.is_allowed("GitHub__search"));
    }

    #[test]
    fn denylist_blocks_matching_tools_and_allows_the_rest() {
        let policy = policy(&[], &["github__delete_repository", "terminal__*"]);
        assert!(!policy.is_allowed("github__delete_repository"));
        assert!(!policy.is_allowed("terminal__run"));
        assert!(policy.is_allowed("github__search"));
        assert!(policy.is_allowed("github__delete_repository_2"));
    }

    #[test]
    fn deny_takes_precedence_over_allow() {
        let broad_allow = policy(&["github__*"], &["*_delete"]);
        assert!(broad_allow.is_allowed("github__search"));
        // `github__delete_file` is not a `*_delete` suffix match, so allow wins.
        assert!(broad_allow.is_allowed("github__delete_file"));
        assert!(!broad_allow.is_allowed("github__file_delete"));
        assert!(!broad_allow.is_allowed("github__delete"));

        let explicit_allow = policy(&["github__delete_file"], &["github__*"]);
        assert!(!explicit_allow.is_allowed("github__delete_file"));
    }

    #[test]
    fn prefix_wildcard_matches_only_the_whole_prefix() {
        let policy = policy(&["github__*"], &[]);
        assert!(policy.is_allowed("github__search"));
        assert!(policy.is_allowed("github__"));
        assert!(!policy.is_allowed("github"));
        assert!(!policy.is_allowed("github_search"));
        assert!(!policy.is_allowed("my_github__search"));
    }

    #[test]
    fn suffix_wildcard_matches_only_the_whole_suffix() {
        let policy = policy(&[], &["*_delete"]);
        assert!(!policy.is_allowed("file_delete"));
        assert!(!policy.is_allowed("_delete"));
        // Without the literal `_delete` suffix there is no deny match.
        assert!(policy.is_allowed("delete"));
        assert!(policy.is_allowed("delete_file"));
        assert!(policy.is_allowed("file_delete_2"));
    }

    #[test]
    fn wildcard_can_appear_in_the_middle_or_multiple_times() {
        assert!(glob_matches("mcp__*__read", "mcp__github__read"));
        assert!(glob_matches("mcp__*__read", "mcp__a__b__read"));
        assert!(!glob_matches("mcp__*__read", "mcp__github__write"));
        assert!(glob_matches("*__*_delete", "github__file_delete"));
        assert!(glob_matches("**", "anything"));
        assert!(glob_matches("a*b*c", "aXbYc"));
        assert!(!glob_matches("a*b*c", "aXbY"));
    }

    #[test]
    fn star_matches_an_empty_run() {
        assert!(glob_matches("github__*", "github__"));
        assert!(glob_matches("*_delete", "_delete"));
        assert!(glob_matches("*", ""));
        assert!(glob_matches("", ""));
        assert!(!glob_matches("", "tool"));
    }

    #[test]
    fn deny_everything_with_star() {
        let policy = policy(&[], &["*"]);
        assert!(!policy.is_allowed("github__search"));
        assert!(!policy.is_allowed(""));
    }

    #[test]
    fn wildcard_pattern_without_star_is_an_exact_match() {
        assert!(glob_matches("github__search", "github__search"));
        assert!(!glob_matches("github__search", "github__search_x"));
        assert!(!glob_matches("github__search", "github__"));
    }

    #[test]
    fn wildcard_is_unicode_safe() {
        let policy = policy(&["工具__*"], &[]);
        assert!(policy.is_allowed("工具__搜索"));
        assert!(!policy.is_allowed("工具"));
    }
}
