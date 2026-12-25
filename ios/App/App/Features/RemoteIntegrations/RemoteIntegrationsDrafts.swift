import Foundation

enum RemoteIntegrationsDraftError: Error, Equatable, Sendable {
  case name
  case prompt
  case agent
  case model
  case recurrence
  case project
  case pullRequest
  case branch
}

enum RemoteIntegrationsRecurrenceKind: String, CaseIterable, Identifiable, Sendable {
  case hourly
  case weekly
  case once
  case interval
  case cron

  var id: Self { self }
}

protocol RemoteIntegrationsAgentSelectionDraft {
  var agentKind: String { get set }
  var model: String { get set }
  var effort: String { get set }
  var fast: Bool { get set }
}

/// The host's UTC times, with or without fractional seconds.
enum RemoteIntegrationsISODate {
  static func date(_ value: String) -> Date? {
    formatter(fractionalSeconds: true).date(from: value)
      ?? formatter(fractionalSeconds: false).date(from: value)
  }

  static func string(_ value: Date) -> String {
    formatter(fractionalSeconds: true).string(from: value)
  }

  private static func formatter(fractionalSeconds: Bool) -> ISO8601DateFormatter {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions =
      fractionalSeconds
      ? [.withInternetDateTime, .withFractionalSeconds]
      : [.withInternetDateTime]
    return formatter
  }
}

struct RemoteIntegrationsScheduleDraft: RemoteIntegrationsAgentSelectionDraft, Equatable, Sendable {
  /// The host's placeholder agent for commands; no provider has this kind.
  private static let shellAgentKind = "shell"

  var name = ""
  var prompt = ""
  /// Kept apart from `prompt` so switching the action never runs instructions.
  var command = ""
  var agentKind = "codex"
  var model = ""
  var effort = ""
  var fast = false
  var enabled = true
  var projectId: String?
  var recurrenceKind = RemoteIntegrationsRecurrenceKind.hourly
  var minute = 0
  var weeklyDays: Set<Int> = [1]
  var weeklyTime = Date()
  var onceDate = Date().addingTimeInterval(3600)
  var timeZone = ""
  var every = 1
  var intervalUnit = "hours"
  var cronExpression = "0 9 * * *"
  var automation = RemoteIntegrationsAutomationDraft()
  var originalConfig: RemoteIntegrationsAgentConfig?
  var originalAgentKind: String?

  init() {}

  init(_ task: RemoteIntegrationsScheduledTask) {
    automation = RemoteIntegrationsAutomationDraft(task.automation)
    name = task.name
    if automation.isShell {
      command = task.prompt
    } else {
      originalAgentKind = task.agentKind
      originalConfig = task.config
      prompt = task.prompt
      agentKind = task.agentKind
      model = task.config.model
      effort = task.config.effort ?? ""
      fast = task.config.fast ?? false
    }
    enabled = task.enabled
    projectId = task.projectId
    switch task.recurrence {
    case .hourly(let minute):
      recurrenceKind = .hourly
      self.minute = minute
    case .weekly(let days, let time, let zone):
      recurrenceKind = .weekly
      timeZone = zone ?? ""
      weeklyDays = Set(days)
      weeklyTime = Self.localTimeDate(time) ?? weeklyTime
    case .once(let runAt):
      recurrenceKind = .once
      onceDate = RemoteIntegrationsISODate.date(runAt) ?? onceDate
    case .interval(let every, let unit):
      recurrenceKind = .interval
      self.every = every
      intervalUnit = unit
    case .cron(let expression, let zone):
      recurrenceKind = .cron
      cronExpression = expression
      timeZone = zone
    }
  }

  /// The chosen end has passed, so an active automation would never run.
  func endHasPassed(now: Date = Date()) -> Bool {
    guard enabled, recurrenceKind != .once, let end = automation.lastDay else { return false }
    return end < now
  }

  func value() throws -> RemoteIntegrationsScheduledTaskInput {
    let isShell = automation.isShell
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPrompt = (isShell ? command : prompt).trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAgent = (isShell ? Self.shellAgentKind : agentKind).trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanModel = (isShell ? Self.shellAgentKind : model).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanName.isEmpty, cleanName.count <= 120 else {
      throw RemoteIntegrationsDraftError.name
    }
    guard !cleanPrompt.isEmpty, cleanPrompt.count <= 50_000, !isShell || Self.isRunnable(cleanPrompt) else {
      throw RemoteIntegrationsDraftError.prompt
    }
    guard !cleanAgent.isEmpty else { throw RemoteIntegrationsDraftError.agent }
    guard !cleanModel.isEmpty else { throw RemoteIntegrationsDraftError.model }

    let recurrence: RemoteIntegrationsScheduleRecurrence
    switch recurrenceKind {
    case .hourly:
      guard (0...59).contains(minute) else { throw RemoteIntegrationsDraftError.recurrence }
      recurrence = .hourly(minute: minute)
    case .weekly:
      let days = weeklyDays.sorted()
      guard !days.isEmpty, days.allSatisfy({ (0...6).contains($0) }) else {
        throw RemoteIntegrationsDraftError.recurrence
      }
      recurrence = .weekly(days: days, time: Self.localTimeString(weeklyTime), timeZone: Self.nonempty(timeZone))
    case .once:
      recurrence = .once(runAt: RemoteIntegrationsISODate.string(onceDate))
    case .interval:
      recurrence = .interval(every: every, unit: intervalUnit)
    case .cron:
      recurrence = .cron(expression: cronExpression, timeZone: timeZone)
    }

    let config = isShell ? RemoteIntegrationsAgentConfig(model: cleanModel, effort: nil, fast: nil) : originalConfig.flatMap { original in
      originalAgentKind == cleanAgent && original.model == cleanModel && (original.effort ?? "") == (Self.nonempty(effort) ?? "") && (original.fast ?? false) == fast ? original : nil
    } ?? RemoteIntegrationsAgentConfig(model: cleanModel, effort: Self.nonempty(effort), fast: fast ? true : nil)
    var automation = automation
    // A one-time automation already ends with its only run.
    if recurrenceKind == .once { automation.endsAt = nil }
    let input = RemoteIntegrationsScheduledTaskInput(
      name: cleanName,
      prompt: cleanPrompt,
      agentKind: cleanAgent,
      config: config,
      recurrence: recurrence,
      enabled: enabled,
      projectId: Self.nonempty(projectId),
      automation: automation.value
    )
    _ = try RemoteIntegrationsRemoteV3Contract.schedulesCommandRequest(JSONDecoding.encoder.encode(RemoteIntegrationsScheduleCommand.create(input)))
    return input
  }

  var isValid: Bool { (try? value()) != nil }

  /// The host's rule: at most 8,000 UTF-16 units and a line that is not a comment.
  private static func isRunnable(_ command: String) -> Bool {
    command.utf16.count <= 8_000 && command.components(separatedBy: .newlines).contains { line in
      let text = line.trimmingCharacters(in: .whitespaces)
      return !text.isEmpty && !text.hasPrefix("#")
    }
  }

  private static func localTimeFormatter() -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "HH:mm"
    return formatter
  }

  private static func localTimeDate(_ value: String) -> Date? {
    localTimeFormatter().date(from: value)
  }

  private static func localTimeString(_ value: Date) -> String {
    localTimeFormatter().string(from: value)
  }

  private static func nonempty(_ value: String?) -> String? {
    guard let clean = value?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else {
      return nil
    }
    return clean
  }
}

struct RemoteIntegrationsPRWatchDraft: RemoteIntegrationsAgentSelectionDraft, Equatable, Sendable {
  static let maximumPRNumber = 9_007_199_254_740_991

  var projectId = ""
  var prNumber = 1
  var headBranch = ""
  var worktreePath = ""
  var watchEnabled = true
  var autoMerge = false
  var agentKind = "codex"
  var model = ""
  var effort = ""
  var fast = false

  init(projectId: String = "") { self.projectId = projectId }

  init(_ watch: RemoteIntegrationsPRWatch) {
    projectId = watch.projectId
    prNumber = watch.prNumber
    headBranch = watch.headBranch
    worktreePath = watch.worktreePath ?? ""
    watchEnabled = watch.watchEnabled
    autoMerge = watch.autoMerge
    agentKind = watch.agentKind ?? "codex"
    model = watch.config?.model ?? ""
    effort = watch.config?.effort ?? ""
    fast = watch.config?.fast ?? false
  }

  func key() throws -> RemoteIntegrationsPRWatchKey {
    let project = projectId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !project.isEmpty else { throw RemoteIntegrationsDraftError.project }
    guard (1...Self.maximumPRNumber).contains(prNumber) else {
      throw RemoteIntegrationsDraftError.pullRequest
    }
    return RemoteIntegrationsPRWatchKey(projectId: project, prNumber: prNumber)
  }

  func value() throws -> RemoteIntegrationsPRWatchInput {
    let key = try key()
    let branch = headBranch.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !branch.isEmpty else { throw RemoteIntegrationsDraftError.branch }
    let agent = agentKind.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
    if watchEnabled {
      guard !agent.isEmpty else { throw RemoteIntegrationsDraftError.agent }
      guard !cleanModel.isEmpty else { throw RemoteIntegrationsDraftError.model }
    }
    let config =
      cleanModel.isEmpty
      ? nil
      : RemoteIntegrationsAgentConfig(
        model: cleanModel,
        effort: Self.nonempty(effort),
        fast: fast ? true : nil
      )
    return RemoteIntegrationsPRWatchInput(
      projectId: key.projectId,
      prNumber: key.prNumber,
      headBranch: branch,
      worktreePath: Self.nonempty(worktreePath),
      watchEnabled: watchEnabled,
      autoMerge: autoMerge,
      agentKind: agent.isEmpty ? nil : agent,
      config: config
    )
  }

  var isValid: Bool { (try? value()) != nil }

  private static func nonempty(_ value: String) -> String? {
    let clean = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return clean.isEmpty ? nil : clean
  }
}
