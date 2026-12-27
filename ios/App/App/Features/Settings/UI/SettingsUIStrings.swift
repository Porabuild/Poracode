import Foundation

enum SettingsUIStrings {
  private static let table = "Settings"

  static var experimentalInvalid: String {
    text("settings.experimental.invalid", "A Blood helper failed verification.")
  }
  static var experimentalMissing: String {
    text("settings.experimental.missing", "A Blood helper is missing.")
  }
  static var experimentalTimeout: String {
    text("settings.experimental.timeout", "A Blood helper took too long to respond.")
  }
  static var experimentalActiveBlood: String {
    text("settings.experimental.activeBlood", "Active: Blood")
  }
  static var experimentalActiveRust: String {
    text("settings.experimental.activeRust", "Active: Rust")
  }
  static var experimentalOverride: String {
    text("settings.experimental.override", "An environment variable selects the backend.")
  }
  static var experimentalBackend: String {
    text("settings.experimental.backend", "Blood Backend")
  }
  static var experimentalFrontend: String {
    text("settings.experimental.frontend", "Blood Frontend")
  }
  static var experimentalUnsupported: String {
    text("settings.experimental.unsupported", "Blood is unavailable on this system.")
  }
  static var experimentalTitle: String {
    text("settings.experimental.title", "Experimental")
  }
  static var experimentalFallback: String {
    text("settings.experimental.fallback", "Fallback to Rust")
  }
  static var experimentalRemoteRestart: String {
    text("settings.experimental.remoteRestart", "Restart the host to apply this change.")
  }
  static var experimentalRuntimes: String {
    text("settings.experimental.runtimes", "Runtimes")
  }
  static var experimentalCredentials: String {
    text("settings.experimental.credentials", "The Blood credential store is unavailable.")
  }
  static var experimentalInitialization: String {
    text("settings.experimental.initialization", "The host could not start with Blood.")
  }
  static var experimentalUnavailable: String {
    text("settings.experimental.unavailable", "Unavailable in this build")
  }

  static var personalSection: String { text("settings.section.personal", "Personal") }
  static var models: String { text("settings.route.models", "Models") }
  static var aiHelpers: String { text("settings.route.aiHelpers", "AI Helpers") }
  static var title: String { text("settings.title", "Settings") }
  static var search: String { text("settings.search", "Search settings") }
  static var selectSection: String { text("settings.routes.section", "Host Information") }
  static var configurationSection: String { text("settings.routes.configuration", "Configuration") }
  static var selectedHost: String { text("settings.host.selected", "Selected desktop") }
  static var readOnly: String { text("settings.host.readOnly", "Read only") }
  static var refresh: String { text("settings.action.refresh", "Refresh") }
  static var retry: String { text("settings.action.retry", "Try Again") }
  static var save: String { text("settings.action.save", "Save") }
  static var cancel: String { text("settings.action.cancel", "Cancel") }
  static var edit: String { text("settings.action.edit", "Edit") }
  static var done: String { text("settings.action.done", "Done") }
  static var loading: String { text("settings.state.loading", "Loading…") }
  static var saving: String { text("settings.state.saving", "Saving…") }
  static var noData: String { text("settings.state.noData", "No information available") }
  static var unavailable: String { text("settings.state.unavailable", "Settings unavailable") }

  static var generalTitle: String { text("settings.general.title", "General") }
  static var generalDescription: String {
    text(
      "settings.general.description",
      "Choose the display language for Poracode's interface."
    )
  }
  static var language: String { text("settings.general.language", "Language") }
  static var openSettings: String { text("settings.general.openSettings", "Open Settings") }
  static var commitPRLanguage: String {
    text("settings.general.commitPRLanguage", "Commit & PR language")
  }
  static var homeShortcuts: String {
    text("settings.general.homeShortcuts", "Home shortcuts")
  }
  static var openGitHubPullRequests: String {
    text(
      "settings.general.openGitHubPullRequests",
      "Open GitHub pull requests in Poracode"
    )
  }
  static var openGitHubPullRequestsDescription: String {
    text(
      "settings.general.openGitHubPullRequests.description",
      "Open matching links from chat in the pull request review view."
    )
  }
  static var homeShortcutsDescription: String {
    text(
      "settings.general.homeShortcuts.description",
      "Choose which shortcuts appear in the sidebar footer."
    )
  }
  static var homeScope: String { text("settings.general.homeScope", "Home scope") }
  static var homeScopeDescription: String {
    text(
      "settings.general.homeScope.description",
      "Show a projectless Home scope for OS-level agent sessions."
    )
  }
  static var shortcutVisibility: String { text("settings.general.homeShortcuts.visibility", "Shortcut visibility") }
  static var showAllShortcuts: String { text("settings.general.homeShortcuts.showAll", "Show all") }
  static var hideAllShortcuts: String { text("settings.general.homeShortcuts.hideAll", "Hide all") }

  static var deviceSettingsSummary: String {
    text(
      "settings.device.summary",
      "Most preferences stay on this device. Git defaults sync with the selected desktop."
    )
  }
  static var notificationsTitle: String {
    text("settings.notifications.title", "Notifications")
  }
  static var notificationsDescription: String {
    text("settings.notifications.description", "Alerts when threads need you")
  }
  static var notificationSystemPermission: String {
    text("settings.notifications.systemPermission", "Allow system notifications")
  }
  static var notificationSound: String {
    text("settings.notifications.sound", "Play notification sound")
  }
  static var notificationPresentation: String {
    text("settings.notifications.presentation", "Show notifications")
  }
  static var notificationBackgroundOnly: String {
    text("settings.notifications.backgroundOnly", "Only when unfocused")
  }
  static var notificationAlways: String {
    text("settings.notifications.always", "Always")
  }
  static var notifyAbout: String {
    text("settings.notifications.notifyAbout", "Notify me about")
  }
  static var notificationDone: String {
    text("settings.notifications.done", "Done")
  }
  static var notificationNeedsAttention: String {
    text("settings.notifications.needsAttention", "Needs attention")
  }
  static var notificationError: String {
    text("settings.notifications.error", "Error")
  }
  static var terminalTitle: String { text("settings.terminal.title", "Terminal") }
  static var terminalDescription: String {
    text("settings.terminal.description", "Fonts and scrolling")
  }
  static var terminalSystemBehavior: String {
    text(
      "settings.terminal.systemBehavior",
      "Terminal text follows Dynamic Type, and scrolling uses native iOS touch behavior."
    )
  }
  static var terminalTextSize: String {
    text("settings.terminal.textSize", "Terminal text size")
  }
  static var agentTerminalTextSize: String {
    text("settings.terminal.agentTextSize", "Agent terminal text size")
  }
  static var projectTerminalTextSize: String {
    text("settings.terminal.projectTextSize", "Project terminal text size")
  }
  static var collapseTerminalComposer: String {
    text("settings.terminal.collapseComposer", "Collapse terminal composer")
  }
  static var collapseTerminalComposerDescription: String {
    text(
      "settings.terminal.collapseComposer.description",
      "Start the composer collapsed in terminal-native threads."
    )
  }
  static var gitTitle: String { text("settings.git.title", "Git") }
  static var gitDescription: String {
    text("settings.git.description", "Pull request defaults on the selected desktop")
  }
  static var gitNativeBehavior: String {
    text(
      "settings.git.nativeBehavior",
      "Git review opens as a full-screen native page on iOS."
    )
  }
  static var defaultCreatePRAction: String {
    text("settings.git.defaultCreatePRAction", "Default Create PR action")
  }
  static var defaultCreatePRActionDescription: String {
    text(
      "settings.git.defaultCreatePRAction.description",
      "Choose whether Create PR opens a dialog to edit details first or auto-generates and creates in one click."
    )
  }
  static var thisDeviceSection: String { text("settings.scope.thisDevice", "This device") }
  static var hostSection: String { text("settings.scope.host", "Host") }
  static var threadsTitle: String { text("settings.threads.title", "Threads") }
  static var threadsDescription: String {
    text("settings.threads.description", "Follow-ups, links, removal, and permission modes")
  }
  static var followUpBehavior: String { text("settings.threads.followUpBehavior", "Follow-up behavior") }
  static var followUpBehaviorDescription: String {
    text(
      "settings.threads.followUpBehavior.description",
      "Choose whether messages sent while an agent is working steer the current response or queue for the next one."
    )
  }
  static var followUpSteer: String { text("settings.threads.followUp.steer", "Steer") }
  static var followUpQueue: String { text("settings.threads.followUp.queue", "Queue") }
  static var defaultThreadRemoval: String {
    text("settings.threads.defaultRemoval", "Default thread removal")
  }
  static var defaultThreadRemovalDescription: String {
    text(
      "settings.threads.defaultRemoval.description",
      "Action for quick thread removal in the thread list."
    )
  }
  static var threadRemovalArchive: String { text("settings.threads.removal.archive", "Archive") }
  static var threadRemovalDelete: String { text("settings.threads.removal.delete", "Delete") }
  static var confirmThreadDelete: String {
    text("settings.threads.confirmDelete", "Confirm before deleting threads")
  }
  static var confirmThreadDeleteDescription: String {
    text(
      "settings.threads.confirmDelete.description",
      "Show a confirmation before permanently deleting a thread."
    )
  }
  static var openDialog: String {
    text("settings.git.openDialog", "Open dialog")
  }
  static var autoGenerate: String {
    text("settings.git.autoGenerate", "Auto-generate")
  }
  static var desktopSettingsTitle: String {
    text("settings.desktop.title", "Desktop Settings")
  }
  static var desktopSettingsDescription: String {
    text(
      "settings.desktop.description",
      "Automations, AI, agents, and archived threads on the paired desktop"
    )
  }
  static var desktopSettingsSummary: String {
    text(
      "settings.desktop.summary",
      "Edits the paired desktop and syncs back to it."
    )
  }
  static var privacyPolicy: String { text("settings.privacy", "Privacy Policy") }
  static var support: String { text("settings.support", "Support") }

  static var appearanceTitle: String { text("settings.appearance.title", "Appearance") }
  static var appearanceDescription: String {
    text("settings.appearance.description", "Color mode and app theme")
  }
  static var appearanceMode: String { text("settings.appearance.mode", "Appearance mode") }
  static var appearanceSystem: String { text("settings.appearance.system", "System") }
  static var appearanceLight: String { text("settings.appearance.light", "Light") }
  static var appearanceDark: String { text("settings.appearance.dark", "Dark") }
  static var theme: String { text("settings.appearance.theme", "Theme") }
  static var themeDescription: String {
    text(
      "settings.appearance.theme.description",
      "Popular editor themes adapted to Poracode. Each follows the selected appearance mode."
    )
  }
  static var chatTextSize: String {
    text("settings.appearance.chatTextSize", "Chat text size")
  }
  static var chatTextSizeDescription: String {
    text(
      "settings.appearance.chatTextSize.description",
      "Adjust conversation text while keeping Dynamic Type scaling."
    )
  }

  static var agentsTitle: String { text("settings.route.agents", "Agents") }
  static var agentsDescription: String {
    text("settings.route.agents.description", "Installation and sign-in status")
  }
  static var visibleModels: String {
    text("settings.agents.visibleModels", "Visible models")
  }
  static var showAllPermissionModes: String {
    text("settings.agents.permissionModes.showAll", "Show all permission modes")
  }
  static var showAllPermissionModesDescription: String {
    text(
      "settings.agents.permissionModes.showAll.description",
      "Permission pickers show every agent mode instead of only Auto and Trusted."
    )
  }
  static var modelOrder: String {
    text("settings.agents.modelOrder", "Model order")
  }
  static var automatic: String { text("settings.generation.auto", "Auto") }
  static var disabled: String { text("settings.generation.disabled", "Disabled") }
  static var usageTitle: String { text("settings.route.usage", "Usage") }
  static var usageDescription: String {
    text("settings.route.usage.description", "Limits, credits, and token totals")
  }
  static var devicesTitle: String { text("settings.route.devices", "Devices") }
  static var devicesDescription: String {
    text("settings.route.devices.description", "Desktops included in profile statistics")
  }
  static var activityTitle: String { text("settings.route.activity", "Activity") }
  static var activityDescription: String {
    text("settings.route.activity.description", "Prompts, threads, and workflows")
  }
  static var tokensTitle: String { text("settings.route.tokens", "Tokens") }
  static var tokensDescription: String {
    text("settings.route.tokens.description", "Token totals by provider")
  }
  static var profileTitle: String { text("settings.route.profile", "Profile") }
  static var profileDescription: String {
    text("settings.route.profile.description", "Public identity for this desktop")
  }
  static var generationTitle: String { text("settings.route.generation", "Generation") }
  static var generationDescription: String {
    text("settings.route.generation.description", "Models used for automatic actions")
  }
  static var workspaceTitle: String { text("settings.route.workspace", "Workspace") }
  static var workspaceDescription: String {
    text("settings.route.workspace.description", "Worktrees and pull request defaults")
  }

  static var windows: String { text("settings.platform.windows", "Windows") }
  static var windowsNative: String { text("settings.platform.windowsNative", "Windows · Native") }
  static var wsl: String { text("settings.platform.wsl", "WSL") }
  static var agentStatusNotLoaded: String {
    text("settings.agent.statusNotLoaded", "Waiting for desktop status…")
  }
  static var noAgentsDetected: String {
    text("settings.agent.noneDetected", "No agents detected")
  }
  static var refreshDetectedAgents: String { text("settings.agent.refreshDetected", "Refresh detected agents") }
  static var discoveringAgents: String { text("settings.agent.discovering", "Discovering agents…") }
  static var installed: String { text("settings.agent.installed", "Installed") }
  static var notInstalled: String { text("settings.agent.notInstalled", "Not installed") }
  static var authenticated: String { text("settings.agent.authenticated", "Signed in") }
  static var authenticationMissing: String {
    text("settings.agent.authMissing", "Sign-in required")
  }
  static var authenticationUnknown: String { text("settings.agent.authUnknown", "Sign-in unknown") }

  static var statusOK: String { text("settings.usage.ok", "Available") }
  static var statusAuthMissing: String { text("settings.usage.authMissing", "Sign-in required") }
  static var statusAppNotRunning: String { text("settings.usage.appNotRunning", "App not running") }
  static var statusRateLimited: String { text("settings.usage.rateLimited", "Rate limited") }
  static var statusQuotaHit: String { text("settings.usage.quotaHit", "Quota reached") }
  static var statusUnsupported: String { text("settings.usage.unsupported", "Not supported") }
  static var statusError: String { text("settings.usage.error", "Unavailable") }
  static var plan: String { text("settings.usage.plan", "Plan") }
  static var account: String { text("settings.usage.account", "Account") }
  static var credits: String { text("settings.usage.credits", "Credits") }
  static var cost: String { text("settings.usage.cost", "Cost") }
  static var showEstimatedCost: String {
    text("settings.usage.showEstimatedCost", "Show estimated cost")
  }
  static var showEstimatedCostDescription: String {
    text(
      "settings.usage.showEstimatedCost.description",
      "Display estimated spend and token usage beneath each provider card."
    )
  }
  static var usageDisplayMode: String {
    text("settings.usage.displayMode", "Quota display")
  }
  static var usageDisplayUsed: String {
    text("settings.usage.displayMode.used", "Used")
  }
  static var usageDisplayRemaining: String {
    text("settings.usage.displayMode.remaining", "Remaining")
  }
  static var totalTokens: String { text("settings.usage.totalTokens", "Total tokens") }
  static func tokenCount(_ value: String) -> String {
    String(format: text("settings.usage.tokenCount", "%@ tokens"), value)
  }
  static var cached: String { text("settings.usage.cached", "Cached data") }
  static var noProvidersTracked: String {
    text("settings.usage.noProvidersTracked", "No providers are being tracked.")
  }
  static var unlimited: String { text("settings.usage.unlimited", "Unlimited") }
  static var overPace: String {
    text("settings.usage.pace.over", "Over pace — runs out early")
  }
  static var ranOut: String { text("settings.usage.pace.ranOut", "Ran out") }
  static var runsOutEarly: String {
    text("settings.usage.pace.runsOutEarly", "Runs out early")
  }
  static func projectedByReset(_ percent: Int) -> String {
    text2("settings.usage.pace.projected", "≈%@%% by reset", percent.formatted())
  }
  static func projectedLeftByReset(_ percent: Int) -> String {
    text2("settings.usage.pace.projectedLeft", "≈%@%% left by reset", percent.formatted())
  }
  static func ranOutResetsIn(_ value: String) -> String {
    text2("settings.usage.pace.ranOutResets", "Ran out · resets in %@", value)
  }
  static func runsOutIn(_ value: String) -> String {
    text2("settings.usage.pace.runsOutIn", "Runs out in %@", value)
  }
  static var periodToday: String { text("settings.usage.period.today", "Today") }
  static var periodSevenDays: String { text("settings.usage.period.sevenDays", "7 days") }
  static var periodThirtyDays: String { text("settings.usage.period.thirtyDays", "30 days") }
  static var periodCycle: String { text("settings.usage.period.cycle", "Billing cycle") }

  static func updatedAgo(_ value: String) -> String {
    text2("settings.usage.updatedAgo", "Updated %@", value)
  }

  static var currentDevice: String { text("settings.device.current", "Current") }
  static var allDevices: String { text("settings.filter.allDevices", "All devices") }
  static var thisDevice: String { text("settings.filter.thisDevice", "This device") }
  static var allProviders: String { text("settings.filter.allProviders", "All providers") }
  static var sevenDays: String { text("settings.filter.sevenDays", "7 days") }
  static var thirtyDays: String { text("settings.filter.thirtyDays", "30 days") }
  static var allTime: String { text("settings.filter.allTime", "All time") }
  static var sevenDaysShort: String { text("settings.filter.sevenDaysShort", "7d") }
  static var thirtyDaysShort: String { text("settings.filter.thirtyDaysShort", "30d") }
  static var allShort: String { text("settings.filter.allShort", "All") }
  static var allAccounts: String { text("settings.filter.allAccounts", "All accounts") }
  static var scope: String { text("settings.filter.scope", "Scope") }
  static var provider: String { text("settings.filter.provider", "Provider") }
  static var period: String { text("settings.filter.period", "Period") }

  static var totalThreads: String { text("settings.activity.threads", "Threads") }
  static var totalPrompts: String { text("settings.activity.prompts", "Prompts") }
  static var messagesSent: String { text("settings.activity.messages", "Messages sent") }
  static var goalsSet: String { text("settings.activity.goals", "Goals set") }
  static var activeDays: String { text("settings.activity.activeDays", "Active days") }
  static var currentStreak: String { text("settings.activity.currentStreak", "Current streak") }
  static var workflows: String { text("settings.activity.workflows", "Workflows") }
  static var subagents: String { text("settings.activity.subagents", "Subagents") }
  static var skills: String { text("settings.activity.skills", "Skills used") }
  static var mcpCalls: String { text("settings.activity.mcpCalls", "MCP tool calls") }
  static var peakDay: String { text("settings.tokens.peakDay", "Peak day") }
  static var lifetimeTokens: String { text("settings.tokens.lifetime", "Lifetime tokens") }
  static var tokensUnavailable: String {
    text("settings.tokens.unavailable", "Token statistics are not available for this selection.")
  }

  static var name: String { text("settings.profile.name", "Name") }
  static var handle: String { text("settings.profile.handle", "Handle") }
  static var avatarColor: String { text("settings.profile.avatarColor", "Avatar color") }
  static var identityEditorTitle: String { text("settings.profile.edit", "Edit Profile") }
  static var localPlan: String { text("settings.profile.local", "Local") }
  static var longestTask: String { text("settings.profile.longestTask", "Longest task") }
  static var longestStreak: String { text("settings.profile.longestStreak", "Longest streak") }
  static var activityInsights: String {
    text("settings.profile.activityInsights", "Activity insights")
  }
  static var trendsTitle: String { text("settings.profile.trends", "Recent & trends") }
  static var yesterdayLabel: String { text("settings.profile.yesterday", "Yesterday") }
  static var lastSevenDaysLabel: String { text("settings.profile.last7d", "Last 7 days") }
  static var lastThirtyDaysLabel: String { text("settings.profile.last30d", "Last 30 days") }
  static var avgTaskDuration: String { text("settings.profile.avgTaskDuration", "Avg task duration") }
  static var promptCacheHit: String { text("settings.profile.promptCacheHit", "Prompt cache hit") }
  static var weekendShare: String { text("settings.profile.weekendShare", "Weekend share") }
  static var switchedProvider: String { text("settings.profile.switchedProvider", "Provider shift") }
  static var switchedModel: String { text("settings.profile.switchedModel", "Model shift") }
  static func providerUsedLess(_ provider: String, percent: Int) -> String {
    String(
      format: text("settings.profile.providerLess", "%@ down %d%% this week"),
      provider,
      percent
    )
  }
  static func providerUsedMore(_ provider: String, percent: Int) -> String {
    String(
      format: text("settings.profile.providerMore", "%@ up %d%% this week"),
      provider,
      percent
    )
  }
  static func switchedFromTo(_ from: String, to: String) -> String {
    String(
      format: text("settings.profile.switchedFromTo", "%@ → %@"),
      from,
      to
    )
  }
  static func promptsCount(_ count: Int64) -> String {
    String(
      format: text("settings.profile.promptsCount", "%@ prompts"),
      count.formatted()
    )
  }
  static var mostUsedProvider: String {
    text("settings.profile.mostUsedProvider", "Most used provider")
  }
  static var mostUsedReasoning: String {
    text("settings.profile.mostUsedReasoning", "Most used reasoning")
  }
  static var mostActiveHour: String {
    text("settings.profile.mostActiveHour", "Most active hour")
  }
  static var skillsExplored: String {
    text("settings.profile.skillsExplored", "Skills explored")
  }
  static var skillRuns: String { text("settings.profile.skillRuns", "Skill runs") }
  static var workflowRuns: String { text("settings.profile.workflowRuns", "Workflow runs") }
  static var subagentRuns: String { text("settings.profile.subagentRuns", "Subagent runs") }
  static var skillsHeader: String { text("settings.profile.skills", "Skills") }
  static var noSkillsUsed: String {
    text("settings.profile.noSkills", "No skills used yet.")
  }
  static var mcpServers: String { text("settings.profile.mcpServers", "MCP servers") }
  static var noMCPToolsUsed: String {
    text("settings.profile.noMCPTools", "No MCP tools used yet.")
  }
  static var providers: String { text("settings.profile.providers", "Providers") }
  static var byTokens: String { text("settings.profile.byTokens", "by tokens") }
  static var byPrompts: String { text("settings.profile.byPrompts", "by prompts") }
  static var noActivityYet: String {
    text("settings.profile.noActivity", "No activity yet.")
  }
  static var modelUsage: String { text("settings.profile.modelUsage", "Model usage") }
  static var accounts: String { text("settings.profile.accounts", "Accounts") }
  static var modes: String { text("settings.profile.modes", "Modes") }
  static var noThreadsYet: String {
    text("settings.profile.noThreads", "No threads yet.")
  }
  static var aiGitActions: String {
    text("settings.profile.aiGitActions", "AI git actions")
  }
  static var noAIGitActions: String {
    text(
      "settings.profile.noAIGitActions",
      "No AI commits, PRs, or conflict resolutions tracked yet."
    )
  }
  static var run: String { text("settings.profile.run", "run") }
  static var runs: String { text("settings.profile.runs", "runs") }
  static var less: String { text("settings.profile.less", "Less") }
  static var more: String { text("settings.profile.more", "More") }
  static var costsTitle: String { text("settings.profile.costs", "Costs") }
  static var costsEmptyTitle: String { text("settings.profile.costs.emptyTitle", "No cost data yet") }
  static var costsEmptyDescription: String {
    text(
      "settings.profile.costs.emptyDescription",
      "Estimated spend and billing cycle summaries appear here once reported by your paired desktop."
    )
  }
  static var estimatedCost: String { text("settings.profile.costs.estimated", "Estimated spend") }
  static var observedSpend: String { text("settings.profile.costs.observed", "Reported billing") }
  static var costByProvider: String { text("settings.profile.costs.byProvider", "By provider") }
  static var costByAccount: String { text("settings.profile.costs.byAccount", "By account") }
  static var todayLabel: String { text("settings.profile.today", "Today") }
  static var tokenBreakdown: String { text("settings.profile.costs.tokenBreakdown", "Token breakdown") }
  static var inputTokens: String { text("settings.profile.costs.inputTokens", "Input") }
  static var outputTokens: String { text("settings.profile.costs.outputTokens", "Output") }
  static var cacheReadTokens: String { text("settings.profile.costs.cacheReadTokens", "Cache read") }
  static var cacheWriteTokens: String { text("settings.profile.costs.cacheWriteTokens", "Cache write") }

  static func tokensFrom(_ providers: String) -> String {
    String.localizedStringWithFormat(
      text("settings.profile.tokensFrom", "Tokens from %@"), providers)
  }

  static func tokenUsageUnavailable(_ providers: String) -> String {
    String.localizedStringWithFormat(
      text("settings.tokens.unavailableFor", "Token usage unavailable for: %@"), providers)
  }

  static func runCount(_ count: Int64) -> String {
    "\(count.formatted()) \(count == 1 ? run : runs)"
  }

  static var titleGeneration: String { text("settings.generation.title", "Thread titles") }
  static var commitGeneration: String { text("settings.generation.commit", "Commit messages") }
  static var conflictResolution: String {
    text("settings.generation.conflict", "Conflict resolution")
  }
  static var providerID: String { text("settings.generation.provider", "Provider ID") }
  static var modelID: String { text("settings.generation.model", "Model ID") }
  static var effort: String { text("settings.generation.effort", "Effort") }
  static var fastMode: String { text("settings.generation.fast", "Fast mode") }
  static var presentation: String { text("settings.generation.presentation", "Presentation") }
  static var terminal: String { text("settings.generation.terminal", "Terminal") }
  static var graphical: String { text("settings.generation.graphical", "Graphical") }

  static var worktreeSection: String { text("settings.workspace.worktrees", "Worktrees") }
  static var automationSection: String {
    text("settings.workspace.automation", "Pull Request Automation")
  }
  static var storageMode: String { text("settings.workspace.storageMode", "Storage") }
  static var globalStorage: String { text("settings.workspace.global", "Global") }
  static var projectStorage: String {
    text("settings.workspace.projectRelative", "Inside project")
  }
  static var basePath: String { text("settings.workspace.basePath", "Base path") }
  static var wslBasePath: String { text("settings.workspace.wslBasePath", "WSL base path") }
  static var defaultAction: String { text("settings.workspace.defaultAction", "Default action") }
  static var off: String { text("settings.workspace.off", "Off") }
  static var fix: String { text("settings.workspace.fix", "Fix") }
  static var merge: String { text("settings.workspace.merge", "Merge") }
  static var mergeMethod: String { text("settings.workspace.mergeMethod", "Merge method") }
  static var squash: String { text("settings.workspace.squash", "Squash") }
  static var rebase: String { text("settings.workspace.rebase", "Rebase") }

  static var saved: String { text("settings.notice.saved", "Changes saved.") }
  static var ambiguousRefreshed: String {
    text(
      "settings.notice.ambiguousRefreshed",
      "The save result was uncertain. The latest host values were refreshed."
    )
  }
  static var ambiguousRefreshFailed: String {
    text(
      "settings.notice.ambiguousRefreshFailed",
      "The save result was uncertain and the latest values could not be refreshed."
    )
  }

  static var memoryTitle: String { text("settings.memory.title", "Memory") }
  static var memoryDescription: String {
    text(
      "settings.memory.description",
      "Poracode remembers preferences and corrections across providers."
    )
  }
  static var memoryUnavailable: String {
    text("settings.memory.unavailable", "Memory settings are unavailable on this desktop.")
  }
  static var memoryUseMemory: String { text("settings.memory.useMemory", "Use memory") }
  static var memoryLearnFromChats: String { text("settings.memory.learnFromChats", "Learn from chats") }
  static var memoryModelsSection: String { text("settings.memory.modelsSection", "Models") }
  static var memoryCaptureModel: String { text("settings.memory.captureModel", "Capture model") }
  static var memoryDreamModel: String { text("settings.memory.dreamModel", "Dream model") }
  static var memoryEffortDefault: String { text("settings.memory.effortDefault", "Default") }
  static var memoryCaptureAndDreamSection: String {
    text("settings.memory.captureAndDreamSection", "Capture & Dream")
  }
  static var memoryWhenToCapture: String { text("settings.memory.whenToCapture", "When to capture") }
  static var memoryCaptureSettle2m: String {
    text("settings.memory.captureSettle2m", "After the turn settles (2 min)")
  }
  static var memoryCaptureSettle90s: String {
    text("settings.memory.captureSettle90s", "After the turn settles (90 sec)")
  }
  static var memoryCaptureCustom: String { text("settings.memory.captureCustom", "Custom idle delay") }
  static var memoryCaptureLifecycle: String {
    text("settings.memory.captureLifecycle", "Only when a thread is done or archived")
  }
  static var memoryCustomIdleMinutes: String {
    text("settings.memory.customIdleMinutes", "Custom idle minutes")
  }
  static var memoryWhenDeleted: String { text("settings.memory.whenDeleted", "When a thread is deleted") }
  static var memoryDeleteSpool: String {
    text("settings.memory.deleteSpool", "Save learnings before deleting")
  }
  static var memoryDeleteLifecycle: String {
    text("settings.memory.deleteLifecycle", "Only on archive or done")
  }
  static var memoryDeleteNever: String {
    text("settings.memory.deleteNever", "Never capture deleted threads")
  }
  static var memoryDreamSchedule: String { text("settings.memory.dreamSchedule", "Dream schedule") }
  static var memoryDreamDaily: String { text("settings.memory.dreamDaily", "Once per day") }
  static var memoryDream3d: String { text("settings.memory.dream3d", "Every 3 days") }
  static var memoryDreamWeekly: String { text("settings.memory.dreamWeekly", "Weekly") }
  static var memoryDreamManual: String { text("settings.memory.dreamManual", "Manual only") }
  static var memoryBehaviorSection: String { text("settings.memory.behaviorSection", "Behavior & Sync") }
  static var memorySuggestSkills: String { text("settings.memory.suggestSkills", "Suggest skills") }
  static var memoryPreferPoracode: String {
    text("settings.memory.preferPoracode", "Prefer Poracode memory")
  }
  static var memorySyncAcrossEnvironments: String {
    text("settings.memory.syncAcrossEnvironments", "Sync across environments")
  }

  static var diagnosticsTitle: String { text("settings.diagnostics.title", "Diagnostics") }
  static var diagnosticsCapture: String {
    text("settings.diagnostics.capture", "Capture local crash diagnostics")
  }
  static var diagnosticsCaptureFooter: String {
    text(
      "settings.diagnostics.captureFooter",
      "Reports stay on this device (max 20 reports, 30 days) and are never sent automatically. Turning this off deletes stored reports."
    )
  }
  static func diagnosticsStoredReports(_ count: Int) -> String {
    String(
      format: String(
        localized: "settings.diagnostics.storedReports",
        defaultValue: "Stored reports (%lld)",
        table: table
      ),
      Int64(count)
    )
  }
  static var diagnosticsEmpty: String {
    text("settings.diagnostics.empty", "No crash diagnostics recorded.")
  }
  static var diagnosticsExportSubject: String {
    text("settings.diagnostics.exportSubject", "Poracode iOS Diagnostics")
  }
  static var diagnosticsShare: String {
    text("settings.diagnostics.share", "Share diagnostics JSON")
  }
  static var diagnosticsDeleteAll: String {
    text("settings.diagnostics.deleteAll", "Delete all reports")
  }
  static var diagnosticsDeleteAllConfirmTitle: String {
    text("settings.diagnostics.deleteAllConfirmTitle", "Delete all diagnostics reports?")
  }
  static var diagnosticsDeleteAllConfirmMessage: String {
    text(
      "settings.diagnostics.deleteAllConfirmMessage",
      "All locally stored crash diagnostics will be permanently removed from this device."
    )
  }

  static var acpRegistry: String { text("settings.agents.acpRegistry", "ACP Registry") }
  static var pluginsTitle: String { text("settings.plugins.title", "Plugins") }
  static var pluginsDescription: String {
    text("settings.plugins.description", "Skill and MCP bundles")
  }
  static var pluginsEmpty: String { text("settings.plugins.empty", "No plugins installed") }
  static var pluginsEnabled: String { text("settings.plugins.enabled", "Enabled") }
  static var pluginsDisabled: String { text("settings.plugins.disabled", "Disabled") }

  static var colorfulProjectBadges: String {
    text("settings.appearance.colorfulProjectBadges", "Colorful project badges")
  }
  static var colorfulProjectBadgesDescription: String {
    text(
      "settings.appearance.colorfulProjectBadgesDescription",
      "Use distinct colors for default project letter badges instead of neutral tiles."
    )
  }
  static var translucentSidebar: String {
    text("settings.appearance.translucentSidebar", "Translucent sidebar")
  }
  static var translucentSidebarDescription: String {
    text(
      "settings.appearance.translucentSidebarDescription",
      "Apply a translucent material tint to the split sidebar."
    )
  }

  static var searchTitle: String { text("settings.search.title", "Search") }
  static var searchDescription: String {
    text("settings.search.description", "File search exclusions")
  }
  static var searchUseIgnoreFiles: String {
    text("settings.search.useIgnoreFiles", "Respect .gitignore and ignore files")
  }
  static var searchExcludePatterns: String {
    text("settings.search.excludePatterns", "Excluded patterns")
  }
  static var searchAddPatternPlaceholder: String {
    text("settings.search.addPatternPlaceholder", "Add glob pattern (e.g. **/dist/**)")
  }
  static var searchAddPattern: String { text("settings.search.addPattern", "Add pattern") }
  static var searchUnavailable: String {
    text("settings.search.unavailable", "Search settings are unavailable on this desktop.")
  }

  static var acpRegistryInstall: String { text("settings.acpRegistry.install", "Install") }
  static var acpRegistryUpdate: String { text("settings.acpRegistry.update", "Update") }
  static var acpRegistryRemove: String { text("settings.acpRegistry.remove", "Remove") }
  static var acpRegistryEmpty: String {
    text("settings.acpRegistry.empty", "No registry agents available")
  }
  static var acpRegistryRemoveTitle: String {
    text("settings.acpRegistry.removeTitle", "Remove Agent?")
  }
  static var acpRegistryRemoveMessage: String {
    text(
      "settings.acpRegistry.removeMessage",
      "This removes the installed ACP registry agent from the desktop host."
    )
  }
  static var acpRegistrySearchPrompt: String {
    text("settings.acpRegistry.searchPrompt", "Search ACP registry")
  }
  static var acpRegistryNoMatches: String {
    text("settings.acpRegistry.noMatches", "No matching registry agents")
  }
  static var memoryManageMemories: String {
    text("settings.memory.manageMemories", "Manage memories")
  }
  static var memoryManageMemoriesDescription: String {
    text(
      "settings.memory.manageMemories.description",
      "Inspect learned memories and sync across environments."
    )
  }
  static var memoryStatusSection: String {
    text("settings.memory.statusSection", "Memory status")
  }
  static var memorySavedLabel: String { text("settings.memory.savedCount", "Saved") }
  static var memoryWaitingLabel: String { text("settings.memory.waitingCount", "Waiting") }
  static var memorySuggestionsLabel: String {
    text("settings.memory.suggestionsCount", "Skill suggestions")
  }
  static var skillsDescription: String {
    text("settings.skills.description", "Reusable prompts and instructions across providers")
  }
  static var memorySyncing: String { text("settings.memory.syncing", "Syncing…") }
  static var memoryLearnedSection: String {
    text("settings.memory.learnedSection", "Learned memories")
  }
  static var memoryEmpty: String {
    text("settings.memory.empty", "No learned memories yet.")
  }

  static func routeTitle(_ route: SettingsScreenRoute) -> String {
    switch route {
    case .agents: agentsTitle
    case .usage: usageTitle
    case .devices: devicesTitle
    case .activity: activityTitle
    case .tokens: tokensTitle
    case .profile: profileTitle
    case .generation: generationTitle
    case .memory: memoryTitle
    case .workspace: workspaceTitle
    }
  }

  static func routeDescription(_ route: SettingsScreenRoute) -> String {
    switch route {
    case .agents: agentsDescription
    case .usage: usageDescription
    case .devices: devicesDescription
    case .activity: activityDescription
    case .tokens: tokensDescription
    case .profile: profileDescription
    case .generation: generationDescription
    case .memory: memoryDescription
    case .workspace: workspaceDescription
    }
  }

  static func failure(_ failure: SettingsOperationFailure) -> String {
    switch failure {
    case .offline:
      text("settings.error.offline", "The selected desktop is offline.")
    case .notReady:
      text("settings.error.notReady", "The selected desktop is still connecting.")
    case .protocolIncompatible:
      text("settings.error.protocol", "This desktop requires a compatible Poracode version.")
    case .capabilityMissing:
      text("settings.error.permission", "This connection does not have the required permission.")
    case .authenticationExpired:
      text("settings.error.expired", "Reconnect to this desktop.")
    case .authorizationDenied:
      text("settings.error.denied", "The desktop denied this operation.")
    case .ambiguousOutcome:
      text("settings.error.ambiguous", "The result is uncertain. Refresh before trying again.")
    case .invalidResponse, .transport, .rejected:
      text("settings.error.generic", "The operation could not be completed.")
    }
  }

  static func mutationNotice(_ notice: SettingsMutationNotice) -> String {
    switch notice {
    case .saved: saved
    case .ambiguousRefreshed: ambiguousRefreshed
    case .ambiguousRefreshFailed: ambiguousRefreshFailed
    }
  }

  private static func text(_ key: StaticString, _ fallback: String.LocalizationValue) -> String {
    String(localized: key, defaultValue: fallback, table: table)
  }

  private static func text2(
    _ key: StaticString, _ format: String.LocalizationValue, _ value: String
  ) -> String {
    String(
      format: String(localized: key, defaultValue: format, table: table),
      value
    )
  }
}
