import Foundation

enum RichChatStrings {
  static func value(_ key: String, _ fallback: String) -> String {
    NSLocalizedString(key, tableName: nil, bundle: .main, value: fallback, comment: "")
  }

  static let findInChat = value("rich_chat_find", "Find in chat")
  static let restorePreviousDraft = value("rich_chat_restore_previous_draft", "Restore previous draft")
  static let restoreRevertedPrompt = value("rich_chat_restore_reverted_prompt", "Restore reverted prompt")
  static let clearFind = value("rich_chat_find_clear", "Clear search")
  static let findNoResults = value("rich_chat_find_empty", "No results")
  static let findMatchCase = value("rich_chat_find_case", "Match case")
  static let findPrevious = value("rich_chat_find_previous", "Previous match")
  static let findNext = value("rich_chat_find_next", "Next match")
  static let findClose = value("rich_chat_find_close", "Close find")

  static func findPosition(_ current: Int, _ total: Int) -> String {
    String(format: value("rich_chat_find_position", "%1$lld of %2$lld"),
      locale: .current, Int64(current), Int64(total))
  }

  static func permissionOption(_ label: String) -> String {
    switch label {
    case "Ask When Needed": value("rich_chat_ask_when_needed", label)
    case "Never Ask": value("rich_chat_never_ask", label)
    default: label
    }
  }

  private static func messageActionValue(_ key: String, _ fallback: String) -> String {
    Bundle.main.localizedString(forKey: key, value: fallback, table: "RichChatMessageActions")
  }

  static let refreshTranscript = value("rich_chat_refresh_transcript", "Refresh transcript")
  static let openRequiredURL = value("rich_chat_open_required_url", "Open required URL")
  static let decline = value("rich_chat_request_decline", "Decline")
  static let usageStale = value("rich_chat_usage_stale", "Usage is stale. Refresh to update.")
  static let refreshRequired = value(
    "rich_chat_refresh_required",
    "The last change may have reached the desktop. Refresh before trying it again."
  )
  static let readOnly = value("rich_chat_read_only", "This session is read-only.")
  static let noSession = value("rich_chat_no_session", "No desktop session is selected.")
  static let offline = value(
    "rich_chat_offline", "Rich chat is unavailable while the desktop is offline."
  )
  static let notReady = value(
    "rich_chat_session_not_ready", "Wait for the desktop session to finish loading."
  )
  static let noThread = value("rich_chat_no_thread", "No conversation is selected.")
  static let backgrounded = value(
    "rich_chat_backgrounded", "Return to Poracode to continue this action."
  )
  static let authRequired = value(
    "rich_chat_auth_required", "Pair with the desktop again to continue."
  )
  static let permissionDenied = value(
    "rich_chat_permission_denied", "This session does not have permission for that action."
  )
  static let invalidRequest = value(
    "rich_chat_invalid_request", "The request is incomplete or invalid."
  )
  static let invalidResponse = value(
    "rich_chat_invalid_response", "The desktop returned an invalid rich-chat response."
  )
  static let requestFailed = value(
    "rich_chat_request_failed", "The desktop could not complete the request."
  )
  static let requestUncertain = value(
    "rich_chat_request_uncertain",
    "The connection ended before the desktop confirmed the change. Refresh before trying again."
  )
  static let terminalTitle = value("rich_chat_terminal_deferred_title", "Terminal conversation")
  static let terminalDeferred = value(
    "rich_chat_terminal_deferred_message",
    "Interactive terminal streaming is not available in this native build yet. Open this conversation on the desktop."
  )

  static let timeline = value("rich_chat_timeline_description", "Rich conversation timeline")
  static let scrollToBottom = value("rich_chat_scroll_to_bottom", "Scroll to Bottom")
  static let expandActivity = value("rich_chat_expand_activity", "Expand activity")
  static let collapseActivity = value("rich_chat_collapse_activity", "Collapse activity")
  static let working = value("rich_chat_working", "Working…")
  static let loadingOlder = value("rich_chat_loading_older", "Loading older messages…")
  static let you = value("rich_chat_you", "You")
  static let assistant = value("rich_chat_assistant", "Assistant")
  static let reasoning = value("rich_chat_reasoning", "Reasoning")
  static let thought = value("rich_chat_thought", "Thought")
  static let command = value("rich_chat_command", "Command")
  static let fileChanges = value("rich_chat_file_changes", "File changes")
  static let webSearch = value("rich_chat_web_search", "Web search")
  static let image = value("rich_chat_image", "Image")
  static let media = value("rich_chat_media", "Media")
  static let artifacts = value("rich_chat_artifacts", "Artifacts")
  static func showMoreFiles(_ count: Int) -> String {
    String(format: value("rich_chat_show_more_files", "Show %lld more"), locale: .current, Int64(count))
  }
  static let showFewer = value("rich_chat_show_fewer", "Show fewer")
  static let reviewPlan = value("rich_chat_review_plan", "Review plan")
  static let openPlan = value("rich_chat_open_plan", "Open plan")
  static let requestRevision = value("rich_chat_request_revision", "Request revision")
  static let planOverallFeedback = value("rich_chat_plan_overall_feedback", "Overall feedback")
  static let planAddNote = value("rich_chat_plan_add_note", "Add note")
  static let plugins = value("rich_chat_plugins", "Plugins")
  /// The full-bypass permission mode (the agent never asks).
  static let trustedPermission = value("rich_chat_permission_trusted", "Trusted")
  /// The provider's automatic-review permission mode.
  static let autoPermission = value("rich_chat_permission_auto", "Auto")
  static let addAttachmentOrCapability = value("rich_chat_add_attachment_or_capability", "Add attachment or capability")
  static let noPluginsReported = value("rich_chat_no_plugins_reported", "No enabled plugins reported")
  static let noMCPServersReported = value("rich_chat_no_mcp_servers_reported", "No enabled custom MCP servers reported")
  static let sessionBindingsReadOnly = value("rich_chat_session_bindings_read_only", "Bindings reported for this thread. Start a new thread to change them.")
  static let playVideo = value("rich_chat_play_video", "Play video")
  static let pauseVideo = value("rich_chat_pause_video", "Pause video")
  static let delegatedAgents = value("rich_chat_agents", "Agents")
  static let watchLive = value("rich_chat_watch_live", "Watch live")
  static let stopWatching = value("rich_chat_stop_watching", "Stop watching")
  static let moveSectionUp = value("rich_chat_section_move_up", "Move up")
  static let moveSectionDown = value("rich_chat_section_move_down", "Move down")
  static let sectionCollapsed = value("rich_chat_section_collapsed", "Collapsed")
  static let sectionExpanded = value("rich_chat_section_expanded", "Expanded")
  static func reorderSection(_ title: String) -> String {
    String(format: value("rich_chat_section_reorder_format", "Reorder %1$@"), locale: .current, title)
  }
  static let activity = value("rich_chat_activity", "Activity")
  static let tool = value("rich_chat_tool", "Tool")
  static let conversationImage = value("rich_chat_image_description", "Conversation image")
  static let imageUnavailable = value(
    "rich_chat_image_unavailable", "This image could not be displayed safely."
  )

  static let addAttachment = value("rich_chat_add_attachment", "Add attachment")
  static let composerControls = value("rich_chat_composer_controls", "Composer controls")
  static let crew = value("rich_chat_crew", "Crew")
  static let crewLead = value("rich_chat_crew_lead", "Lead")
  static let crewNoEdits = value(
    "rich_chat_crew_no_edits", "Told not to edit files. Not enforced."
  )
  static let crewOnly = value("rich_chat_crew_only", "Crew only")
  static let crewFirst = value("rich_chat_crew_first", "Crew first")
  static let done = value("rich_chat_done", "Done")
  static let fastMode = value("rich_chat_fast_mode", "Fast")
  static func crewHelpers(_ count: Int) -> String {
    let format = value("rich_chat_crew_helpers_count", "+%lld helpers")
    return String(format: format, locale: .current, Int64(count))
  }
  static let thinking = value("rich_chat_thinking", "Thinking")
  /// Generic name of the per-thread workflow-mode toggle; a provider that names
  /// the mode itself advertises `workflowLabel`, which wins over this.
  static let workflows = value("rich_chat_workflows", "Workflows")
  static let invalidAttachment = value(
    "rich_chat_attachment_invalid", "Choose a non-empty file no larger than 20 MiB."
  )
  static let uploadFailed = value(
    "rich_chat_attachment_upload_failed",
    "The attachment could not be uploaded. Your message was kept."
  )
  static let requests = value("rich_chat_requests_title", "Agent request")
  static let allow = value("rich_chat_allow", "Allow")
  static let deny = value("rich_chat_deny", "Deny")
  static let showDetails = value("rich_chat_show_details", "Show details")
  static let showAllActivity = value("rich_chat_activity_show_all", "Show all")
  static let showLessActivity = value("rich_chat_activity_show_less", "Show less")
  static let hideDetails = value("rich_chat_hide_details", "Hide details")

  static let goal = value("rich_chat_goal", "Goal")
  static let editGoal = value("rich_chat_edit_goal", "Edit goal")
  static let goalObjective = value("rich_chat_goal_objective", "Goal objective")
  static let pauseGoal = value("rich_chat_pause_goal", "Pause goal")
  static let resumeGoal = value("rich_chat_resume_goal", "Resume goal")
  static let clearGoal = value("rich_chat_clear_goal", "Clear goal")
  static let save = value("rich_chat_save", "Save")
  static let pendingSteer = value("rich_chat_pending_steer", "Pending steer")

  static let backgroundTasks = value("rich_chat_background_tasks", "Background tasks")
  static let backgroundTask = value("rich_chat_background_task", "Background task")
  static let backgroundTaskMonitor = value("rich_chat_background_task_monitor", "Monitor")
  static let backgroundTaskAgent = value("rich_chat_background_task_agent", "Agent")
  static let backgroundTaskWorkflow = value("rich_chat_background_task_workflow", "Workflow")
  static let backgroundTaskOther = value("rich_chat_background_task_other", "Other")
  static let backgroundTaskOutput = value("rich_chat_background_task_output", "Task output")
  static let backgroundTaskOutputLoading = value(
    "rich_chat_background_task_output_loading", "Loading output…"
  )
  static let backgroundTaskOutputEmpty = value(
    "rich_chat_background_task_output_empty", "No output yet"
  )
  static let backgroundTaskOutputUnavailable = value(
    "rich_chat_background_task_output_unavailable", "Output isn’t available for this task."
  )
  static let backgroundTaskOutputFailed = value(
    "rich_chat_background_task_output_failed", "Background task output could not be read."
  )
  static let backgroundTaskReportMissing = value(
    "rich_chat_background_task_report_missing",
    "The task ended without a completion report."
  )
  static let backgroundTaskStop = value("rich_chat_background_task_stop", "Stop task")
  static let backgroundTaskStopping = value(
    "rich_chat_background_task_stopping", "Stopping task…"
  )

  static func backgroundTaskRunningFor(_ elapsed: String) -> String {
    String(format: value("rich_chat_background_task_running_for", "Running for %@"), elapsed)
  }

  static func backgroundTaskLastProgress(_ elapsed: String) -> String {
    String(
      format: value("rich_chat_background_task_last_progress", "Last progress %@ ago"),
      elapsed
    )
  }

  static func backgroundTaskOutputTruncated(_ bytes: String) -> String {
    String(
      format: value(
        "rich_chat_background_task_output_truncated",
        "Only the end of the output is shown (%@ bytes)."
      ),
      bytes
    )
  }

  static let plan = messageActionValue("rich.plan", "Plan")
  static let errors = messageActionValue("rich.errors", "Errors")
  static func activityCount(_ count: Int) -> String {
    let format = value("rich_chat_activity_group", "%lld activity items")
    return String(format: format, locale: .current, Int64(count))
  }

  /// Canonical activity buckets shared with the PWA/Android summary wording.
  enum RichChatActivityCategory: String, Sendable, CaseIterable {
    case view, search, edit, command, mcp, plan, tool, thought
  }

  /// "1 view" / "2 tools" style count word for one activity category. The
  /// catalog entry carries real CLDR plural variations, so the runtime picks
  /// one/few/many/other per locale from the count alone.
  static func activityCategoryCount(_ category: RichChatActivityCategory, _ count: Int) -> String {
    let format = value("rich_chat_activity_count_\(category.rawValue)", "%lld")
    return String.localizedStringWithFormat(format, Int64(count))
  }
  static let noPendingSteer = value(
    "rich_chat_no_pending_steer", "No follow-up instruction is staged."
  )
  static let addSteer = value("rich_chat_add_steer", "Add steer")
  static let editSteer = value("rich_chat_edit_steer", "Edit steer")
  static let clearSteer = value("rich_chat_clear_steer", "Clear steer")
  static let steerMessage = value("rich_chat_steer_message", "Follow-up instruction")

  static func queueTitle(_ count: Int) -> String {
    let format = value("rich_chat_queue_title", "Queued follow-ups (%lld)")
    return String(format: format, locale: .current, Int64(count))
  }
  static let queuePausedShort = value("rich_chat_queue_paused_short", "Paused")
  static let queuePaused = value(
    "rich_chat_queue_paused", "Delivery paused"
  )
  static let queueResume = value("rich_chat_queue_resume", "Resume")
  static let queueRemove = value("rich_chat_queue_remove", "Remove from queue")
  static let queueEdit = value("rich_chat_queue_edit", "Edit queued message")
  static let queueSteerNow = value("rich_chat_queue_steer_now", "Steer now")
  static let queueMoveUp = value("rich_chat_queue_move_up", "Move up in queue")
  static let queueMoveDown = value("rich_chat_queue_move_down", "Move down in queue")
  static let queueEditTitle = value(
    "rich_chat_queue_edit_title", "Edit queued message"
  )
  static let queueEditFooter = value(
    "rich_chat_queue_edit_footer",
    "The queue is paused while editing. Saving keeps any attachments and mentions."
  )
  static let queueEditChanged = value(
    "rich_chat_queue_edit_changed",
    "The queued message changed. You can copy your draft before closing this editor."
  )
  static let queueEmpty = value("rich_chat_queue_empty", "No queued follow-ups.")
  static func queueSegmentCount(_ count: Int) -> String {
    let format = value("rich_chat_queue_segment_count", "%lld attachments & mentions")
    return String(format: format, locale: .current, Int64(count))
  }
  static let queueSendAction = value("rich_chat_queue_send_action", "Queue follow-up")

  static let contextWindow = value("rich_chat_context_window", "Context window")
  static let contextReloadBody = value(
    "rich_chat_context_reload_body",
    "The new context size applies from your next message. The agent session reloads before that message is sent; the conversation is kept."
  )
  static let contextReloadStopsSubagents = value(
    "rich_chat_context_reload_stops_subagents",
    "Any subagents still running when the session reloads will be stopped."
  )
  static let contextUsageUnknown = value(
    "rich_chat_context_unknown", "Occupancy not reported"
  )
  static let contextNotReported = value(
    "rich_chat_context_not_reported", "Provider has not reported token usage."
  )
  private static let contextPercentFormat = value("rich_chat_context_percent", "%@ used")
  private static let contextLimitFormat = value("rich_chat_context_limit", "%@ limit")
  private static let contextTokensFormat = value(
    "rich_chat_context_tokens", "%1$@ of %2$@ tokens"
  )

  static func contextPercent(_ percent: Int) -> String {
    String(format: contextPercentFormat, percent.formatted(.percent))
  }

  static func contextUsed(_ value: String) -> String {
    String(format: contextPercentFormat, locale: .current, value)
  }

  static func contextLimit(_ value: String) -> String {
    String(format: contextLimitFormat, locale: .current, value)
  }

  static func contextTokens(used: Int64, maxTokens: Int64) -> String {
    String(
      format: contextTokensFormat,
      used.formatted(.number),
      maxTokens.formatted(.number)
    )
  }

  static let checkpoints = value("rich_chat_checkpoints", "Checkpoints")
  static let refreshCheckpoints = value(
    "rich_chat_refresh_checkpoints", "Refresh checkpoints"
  )
  static let loadingCheckpoints = value(
    "rich_chat_loading_checkpoints", "Loading checkpoints…"
  )
  static let noCheckpoints = value(
    "rich_chat_no_checkpoints", "No file checkpoints are available."
  )
  static let turnCheckpoint = value("rich_chat_turn_checkpoint", "Turn checkpoint")
  static let fileCheckpoint = value("rich_chat_file_checkpoint", "File checkpoint")
  static let restoreFiles = value("rich_chat_restore_files", "Restore files")
  static let rollbackOneTurn = value("rich_chat_rollback_one_turn", "Roll back one turn")
  static let restoreTitle = value(
    "rich_chat_restore_checkpoint_title", "Restore checkpoint files?"
  )
  static let restoreMessage = value(
    "rich_chat_restore_checkpoint_message",
    "Files in the project will be restored to this checkpoint. Later conversation messages are not removed."
  )
  static let rollbackTitle = value("rich_chat_rollback_title", "Roll back one turn?")
  static let rollbackMessage = value(
    "rich_chat_rollback_message",
    "The provider conversation will move back one completed turn. Refresh before continuing."
  )
  static let rollback = value("rich_chat_rollback", "Roll back")

  static let loadingTranscript = value("rich_chat_loading_transcript", "Loading transcript…")
  static let emptyTranscript = value("rich_chat_empty_transcript_title", "No messages yet")
  static let emptyTranscriptMessage = value(
    "rich_chat_empty_transcript_message", "Send a message to start this conversation."
  )
  static let loadOlder = value("rich_chat_load_older", "Load earlier messages")
  static let message = value("rich_chat_message_placeholder", "Message")
  private static let messageAgentFormat = value(
    "rich_chat_message_agent", "Ask %@ anything about this workspace"
  )
  static func messageAgent(_ name: String) -> String {
    String(format: messageAgentFormat, locale: .current, name)
  }
  static let send = value("rich_chat_send_message", "Send message")
  static let stop = value("rich_chat_stop_generation", "Stop generation")
  static let resendLastMessage = value("rich_chat_resend_last_message", "Resend last message")
  static let resumeResponse = value("rich_chat_resume_response", "Resume response")
  /// Sent to the agent when a cut-off turn had already started answering.
  static let resumeContinuePrompt = value(
    "rich_chat_resume_continue_prompt", "Continue from where you left off."
  )
  static let retry = value("rich_chat_retry", "Try Again")
  static let cancel = value("rich_chat_cancel", "Cancel")

  static let htmlVisualTitle = value("rich_chat_html_visual_title", "HTML preview")
  static let htmlVisualSource = value("rich_chat_html_visual_source", "Source")
  static let htmlVisualPreview = value("rich_chat_html_visual_preview", "Preview")
  static let htmlVisualExpand = value("rich_chat_html_visual_expand", "Expand visual")
  static let htmlVisualCopySource = value("rich_chat_html_visual_copy_source", "Copy source")
  static let htmlVisualLoading = value("rich_chat_html_visual_loading", "Loading preview…")
  static let htmlVisualIncomplete = value(
    "rich_chat_html_visual_incomplete", "Incomplete HTML block. Showing source only."
  )
  static let htmlVisualUnsupported = value(
    "rich_chat_html_visual_unsupported", "Unsupported HTML format. Showing source only."
  )
  static let htmlVisualLimited = value(
    "rich_chat_html_visual_limited",
    "Too many HTML previews in this message. Showing source only."
  )
  static let htmlVisualTooLarge = value(
    "rich_chat_html_visual_too_large",
    "This HTML block is too large to preview. Showing source only."
  )
  static let htmlVisualUnavailable = value(
    "rich_chat_html_visual_unavailable",
    "Interactive rendering is unavailable. Showing source only."
  )
  static let htmlVisualOpenLinkTitle = value("rich_chat_html_visual_open_link_title", "Open link?")
  static let htmlVisualOpenLink = value("rich_chat_html_visual_open_link", "Open")

  static func downloadFile(_ fileName: String) -> String {
    String(
      format: value("rich_chat_download_file", "Download %@"),
      fileName
    )
  }

  static func previewFile(_ fileName: String) -> String {
    String(format: value("rich_chat_preview_file", "Preview %@"), fileName)
  }

  static func downloadFailed(_ fileName: String) -> String {
    String(
      format: value("rich_chat_download_failed", "Unable to download %@."),
      fileName
    )
  }

  static let truncateAction = value("rich_chat_truncate_action", "Delete From Here")
  static let truncateAccessibilityLabel = value(
    "rich_chat_truncate_accessibility",
    "Delete every item after this one"
  )
  static let truncateConfirmationTitle = value(
    "rich_chat_truncate_confirm_title",
    "Delete everything after this item?"
  )
  static let truncateConfirmationMessage = value(
    "rich_chat_truncate_confirm_message",
    "The desktop removes every later item from this thread's runtime. This cannot be undone."
  )
  static let truncateConfirm = value("rich_chat_truncate_confirm_button", "Delete")

  static let closeThread = value("rich_chat_close_thread", "Close Thread")
  static let continueInProvider = value(
    "rich_chat_continue_in_provider", "Continue in another provider"
  )
  static let handoffFork = value("rich_chat_handoff_fork", "Fork Conversation")
  static let handoffSwitch = value("rich_chat_handoff_switch", "Switch")
  static func providerSwitched(from: String, to: String) -> String {
    String(format: value("rich_chat_provider_switched", "Switched from %1$@ to %2$@"), locale: .current, from, to)
  }
  static func modelSwitched(from: String, to: String) -> String {
    String(format: value("rich_chat_model_switched", "Switched model from %1$@ to %2$@"), locale: .current, from, to)
  }
  static let handoffPrompt = value(
    "rich_chat_handoff_prompt", "Tell the new provider what to do next…"
  )
  static let closeThreadConfirmationTitle = value(
    "rich_chat_close_thread_confirm_title",
    "Close this thread?"
  )
  static let closeThreadConfirmationMessage = value(
    "rich_chat_close_thread_confirm_message",
    "The desktop stops this thread's runtime. The transcript stays available."
  )
  static let removeAttachment = value("rich_chat_remove_attachment_action", "Remove attachment")
  static let removeFile = value("rich_chat_remove_file_action", "Remove file")
  static let removeReviewComment = value(
    "rich_chat_remove_review_comment_action", "Remove review comment"
  )
  static let removeSkill = value("rich_chat_remove_skill_action", "Remove skill")
  static let goalStatusActive = value("rich_chat_goal_status_active", "Active")
  static let goalStatusPaused = value("rich_chat_goal_status_paused", "Paused")
  static let goalStatusBudgetLimited = value(
    "rich_chat_goal_status_budget_limited", "Budget limit reached"
  )
  static let goalStatusComplete = value("rich_chat_goal_status_complete", "Complete")
  static let goalStatusFailed = value("rich_chat_goal_status_failed", "Failed")
  static let goalStatusCancelled = value("rich_chat_goal_status_cancelled", "Cancelled")

  static func goalStatus(_ status: String) -> String {
    switch status {
    case "active": goalStatusActive
    case "paused": goalStatusPaused
    case "budget_limited", "budget-limited": goalStatusBudgetLimited
    case "complete", "completed": goalStatusComplete
    case "failed": goalStatusFailed
    case "cancelled", "canceled": goalStatusCancelled
    default: status
    }
  }

  static func failure(_ failure: RichChatControllerFailure) -> String {
    switch failure {
    case .unavailable: noSession
    case .offline: offline
    case .notReady: notReady
    case .busy: value("rich_chat_busy", "Another conversation action is running.")
    case .capabilityMissing, .authorizationMissingScope, .authorizationDenied: permissionDenied
    case .authenticationExpired: authRequired
    case .invalidRequest: invalidRequest
    case .invalidResponse: invalidResponse
    case .rawTransportUnavailable:
      value(
        "rich_chat_raw_transport_unavailable", "This media transfer is not available."
      )
    case .ambiguousOutcome: requestUncertain
    case .rejected(_, let code) where code == threadRuntimeSelectionUnsupportedCode:
      ThreadLifecycleStrings.runtimeSelectionUnsupported
    case .rejected, .transport: requestFailed
    case .repositoryBlocked(let message): message
    }
  }
}
