//! The MCP hints each tool advertises. A tool with several actions carries the
//! strongest effect any of them can have.

use serde_json::{Value, json};

#[derive(Clone, Copy)]
enum Effect {
    LocalRead,
    ExternalRead,
    LocalNonDestructive,
    LocalChange,
    ExternalNonDestructive,
    ExternalChange,
}

fn effect(name: &str) -> Option<Effect> {
    use Effect::*;
    Some(match name {
        "poracode_discover"
        | "list_devices"
        | "screenshot_device"
        | "inspect_device"
        | "list_schedules"
        | "list_schedule_runs"
        | "list_schedule_run_inbox"
        | "get_current_thread"
        | "list_threads"
        | "get_thread"
        | "read_thread_history"
        | "wait_for_thread"
        | "list_terminals"
        | "read_terminal"
        | "list_thread_checkpoints"
        | "list_importable_sessions"
        | "list_projects"
        | "get_project"
        | "get_project_notes"
        | "list_workspaces"
        | "get_settings"
        | "search"
        | "get_app_info"
        | "list_project_files"
        | "read_project_file"
        | "git_file_content"
        | "find_files"
        | "git_log"
        | "git_range_diff"
        | "list_worktrees"
        | "list_repositories"
        | "list_mcp_servers"
        | "discover_mcp_servers"
        | "list_plugin_catalogs"
        | "list_skills"
        | "read_skill" => LocalRead,
        "poracode_read"
        | "read_thread"
        | "get_usage"
        | "list_local_ports"
        | "gh_list_prs"
        | "gh_get_pr"
        | "review_list_prs"
        | "review_get_pr"
        | "review_repository"
        | "review_threads"
        | "list_skill_marketplace" => ExternalRead,
        "mark_schedule_run_read"
        | "mark_schedule_run_unread"
        | "restore_schedule_run"
        | "fork_thread"
        | "open_thread"
        | "stage_thread_input"
        | "create_project"
        | "create_project_directory"
        | "set_project_draft_config"
        | "create_workspace"
        | "add_repository"
        | "notify_user"
        // A search records when the notes it returned were last used.
        | "search_memory" => LocalNonDestructive,
        "open_device"
        | "delete_schedule"
        | "archive_schedule_run"
        | "cancel_schedule_run"
        | "delete_thread"
        | "interrupt_thread"
        | "stop_thread"
        | "update_thread"
        | "link_thread_pr"
        | "unlink_thread_pr"
        | "rollback_thread"
        | "restore_thread_checkpoint"
        | "import_session"
        | "update_project"
        | "relocate_project"
        | "reorder_project"
        | "reorder_thread"
        | "update_project_notes"
        | "update_workspace"
        | "remove_workspace"
        | "update_settings"
        | "manage_project_file"
        | "manage_provider_hooks"
        | "manage_provider_profiles"
        | "git_repository"
        | "git_branch"
        | "remove_mcp_server"
        | "move_mcp_server"
        | "set_skill_enabled"
        | "remove_skill" => LocalChange,
        "gh_create_pr" | "gh_pr_comment" | "review_create_pr" | "review_comment" => {
            ExternalNonDestructive
        }
        "poracode_run"
        | "control_device"
        | "create_schedule"
        | "update_schedule"
        | "run_schedule"
        | "pr_watch"
        | "create_thread"
        | "delete_worktree_group"
        | "move_thread_to_worktree"
        | "handoff_thread"
        | "thread_transfer"
        | "send_to_thread"
        | "steer_thread"
        | "thread_follow_ups"
        | "thread_goal"
        | "reopen_thread"
        | "thread_background_tasks"
        | "thread_session_actions"
        | "thread_context"
        | "manage_terminal"
        | "project_action"
        | "clone_project"
        | "remove_project"
        | "check_for_update"
        | "open_local_port"
        | "close_local_port"
        | "list_installed_agents"
        | "manage_model_providers"
        | "manage_provider_credentials"
        | "manage_provider_plugins"
        | "manage_provider_auth"
        | "manage_provider_installation"
        | "git_status"
        | "git_diff"
        | "git_stage"
        | "git_commit"
        | "git_discard"
        | "git_sync"
        | "create_worktree"
        | "remove_worktree"
        | "merge_worktree"
        | "generate_commit_message"
        | "generate_pr_summary"
        | "gh_attach_pr_files"
        | "gh_merge_pr"
        | "gh_update_pr"
        | "github_actions"
        | "review_attach_pr_files"
        | "review_merge_pr"
        | "review_update_pr"
        | "review_submit"
        | "review_edit"
        | "review_manage"
        | "probe_mcp_server"
        | "add_mcp_server"
        | "update_mcp_server"
        | "authenticate_mcp_server"
        | "import_mcp_server"
        | "list_plugins"
        | "configure_plugin"
        | "manage_plugin_accounts"
        | "manage_plugin_catalog"
        | "inspect_plugin_package"
        | "install_plugin"
        | "remove_plugin_package"
        | "install_marketplace_skill"
        | "import_skill"
        | "manage_memory"
        | "manage_experiment" => ExternalChange,
        _ => return None,
    })
}

/// A tool this table does not know is advertised from its `read_only` flag, and
/// a change is assumed destructive.
pub(super) fn annotations(name: &str, read_only: bool) -> Value {
    use Effect::*;
    let (read_only, destructive, open_world) = match effect(name) {
        Some(LocalRead) => (true, false, false),
        Some(ExternalRead) => (true, false, true),
        Some(LocalNonDestructive) => (false, false, false),
        Some(LocalChange) => (false, true, false),
        Some(ExternalNonDestructive) => (false, false, true),
        Some(ExternalChange) => (false, true, true),
        None => return json!({ "readOnlyHint": read_only, "destructiveHint": !read_only }),
    };
    json!({
        "readOnlyHint": read_only,
        "destructiveHint": destructive,
        "openWorldHint": open_world,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A search saves when each note was used, so it is not a read.
    #[test]
    fn a_memory_search_is_a_local_non_destructive_change() {
        let spec = super::super::catalog::build_tool_catalog()
            .into_iter()
            .find(|tool| tool.name == "search_memory")
            .map(|tool| (tool.read_only, annotations(tool.name, tool.read_only)));
        assert_eq!(
            spec,
            Some((
                false,
                json!({ "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false })
            ))
        );
    }

    /// `poracode_read` runs what a spec marks read-only, so the two must agree.
    #[test]
    fn read_only_specs_match_the_advertised_hint() {
        let disagreeing: Vec<&str> = super::super::catalog::build_tool_catalog()
            .iter()
            .filter(|tool| annotations(tool.name, tool.read_only)["readOnlyHint"] != tool.read_only)
            .map(|tool| tool.name)
            .collect();
        assert!(disagreeing.is_empty(), "{disagreeing:?}");
    }
}
