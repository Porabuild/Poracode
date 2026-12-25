import Foundation

struct RichGoalPresentation: Equatable, Sendable {
  let objective: String
  let status: String
  let availableActions: Set<String>
  var timeUsedSeconds: Double? = nil
  var updatedAt: Double? = nil
  var tokenBudget: Int64? = nil
  var tokensUsed: Int64? = nil
  var iterations: Int64? = nil
  var lastReason: String? = nil

  func elapsedSeconds(at date: Date) -> Double? {
    guard let base = timeUsedSeconds, base.isFinite, base >= 0 else { return nil }
    guard status == "active", let updatedAt, updatedAt.isFinite else { return base }
    let updatedSeconds = updatedAt > 1_000_000_000_000 ? updatedAt / 1_000 : updatedAt
    let elapsed = base + max(0, date.timeIntervalSince1970 - updatedSeconds)
    return elapsed.isFinite ? elapsed : base
  }
}

/// Display-ready context-window occupancy. Only ever built from values the
/// desktop actually reported — never from a local token estimate.
struct RichContextUsagePresentation: Equatable, Sendable {
  let usedTokens: Int64?
  let maxTokens: Int64
  let remainingTokens: Int64?
  let percent: Int?
}

enum RichPlanStepStatus: String, Equatable, Sendable {
  case pending
  case inProgress = "in_progress"
  case completed
}

struct RichPlanStepPresentation: Equatable, Sendable, Identifiable {
  let id: Int
  let text: String
  let status: RichPlanStepStatus
}

struct RichPlanPresentation: Equatable, Sendable {
  let sourceItemID: String
  let steps: [RichPlanStepPresentation]

  var completedCount: Int { steps.count { $0.status == .completed } }
  var isActive: Bool { steps.contains { $0.status == .inProgress } }
}

struct RichRuntimeErrorPresentation: Equatable, Sendable, Identifiable {
  let id: String
  let message: String
}

enum RichDelegatedAgentKind: String, Equatable, Sendable, Hashable, CaseIterable {
  case subagent
  case crossagent
  case workflow
}

struct RichDelegatedAgentPresentation: Equatable, Sendable, Identifiable {
  let id: String
  let kind: RichDelegatedAgentKind
  let title: String
  let stepCount: Int
}

extension RichChatPresentation {
  private static let abortedErrorRegex = try! NSRegularExpression(
    pattern: #"^(?:error:\s*)?(?:aborterror:\s*)?aborted\.?$"#,
    options: [.caseInsensitive]
  )
  private static let planStepLineRegex = try! NSRegularExpression(
    pattern: #"^(?:(?:[-*+]|\d+[.)])\s+(?:\[([ xX~>])\]\s+)?|\[([ xX~>])\]\s+)(.+?)\s*$"#
  )
  private static let notLoggedInRegex = try! NSRegularExpression(
    pattern: #"\bnot logged in\b"#
  )

  static func latestGoal(in items: [RichRuntimeItem]) -> RichGoalPresentation? {
    guard
      let item = items.reversed().first(where: { $0.type == RichItemType.goal || $0.type == "provider_handoff" }),
      item.type == RichItemType.goal,
      let payload = item.payload?.objectValue,
      payload["action"]?.stringValue != "cleared",
      let objective = payload["objective"]?.stringValue?
        .trimmingCharacters(in: .whitespacesAndNewlines),
      !objective.isEmpty
    else { return nil }
    let allowed = Set(["edit", "pause", "resume", "clear"])
    let actions = Set(
      (payload["availableActions"]?.arrayValue ?? []).compactMap(\.stringValue)
        .filter(allowed.contains)
    )
    return RichGoalPresentation(
      objective: objective,
      status: payload["status"]?.stringValue ?? "active",
      availableActions: actions,
      timeUsedSeconds: payload["timeUsedSeconds"]?.decimalValue.map { NSDecimalNumber(decimal: $0).doubleValue },
      updatedAt: payload["updatedAt"]?.decimalValue.map { NSDecimalNumber(decimal: $0).doubleValue },
      tokenBudget: payload["tokenBudget"]?.exactInt64Value,
      tokensUsed: payload["tokensUsed"]?.exactInt64Value,
      iterations: payload["iterations"]?.exactInt64Value,
      lastReason: payload["lastReason"]?.stringValue
    )
  }

  static func latestActivePlan(in items: [RichRuntimeItem]) -> RichPlanPresentation? {
    for item in items.reversed() where item.type == RichItemType.plan {
      let steps = planSteps(item)
      guard !steps.isEmpty else { continue }
      guard !steps.allSatisfy({ $0.status == .completed }) else { return nil }
      return RichPlanPresentation(sourceItemID: item.id, steps: steps)
    }
    return nil
  }

  /// Runtime errors since the latest user message, matching the compact PWA's
  /// scope. Abort-only cancellation noise is intentionally omitted.
  static func recentErrors(in items: [RichRuntimeItem]) -> [RichRuntimeErrorPresentation] {
    var result: [RichRuntimeErrorPresentation] = []
    for item in items.reversed() {
      if item.type == RichItemType.userMessage { break }
      guard item.type == RichItemType.error,
        let message = item.payload?.objectValue?["message"]?.stringValue?
          .trimmingCharacters(in: .whitespacesAndNewlines),
        !message.isEmpty,
        abortedErrorRegex.firstMatch(
          in: message,
          range: NSRange(message.startIndex..., in: message)
        ) == nil
      else { continue }
      result.append(RichRuntimeErrorPresentation(id: item.id, message: message))
    }
    return result.reversed()
  }

  static func authenticationRequired(
    agentStatus: AgentStatusRecord?,
    recentErrors: [RichRuntimeErrorPresentation]
  ) -> Bool {
    guard let agentStatus else { return false }
    let presentationAuthState =
      agentStatus.raw["presentationAuthStates"]?.objectValue?["gui"]?.stringValue
      .flatMap(AgentStatusRecord.AuthState.init(rawValue:))
      ?? agentStatus.authState
    guard presentationAuthState != .authenticated else { return false }
    return presentationAuthState == .missing
      || recentErrors.contains { isAuthenticationError($0.message) }
  }

  static func visibleRecentErrors(
    _ errors: [RichRuntimeErrorPresentation],
    agentStatus: AgentStatusRecord?
  ) -> [RichRuntimeErrorPresentation] {
    guard authenticationRequired(agentStatus: agentStatus, recentErrors: errors) else {
      return errors
    }
    return errors.filter { !isAuthenticationError($0.message) }
  }

  /// A settled foreground row can still own live work: running delegated
  /// agents, a tracked live workflow, or provider-reported background tasks.
  static func canInterruptSettledWork(
    status: String?,
    liveDelegatedAgents: [RichDelegatedAgentPresentation],
    hasLiveWorkflow: Bool,
    backgroundTaskCount: Int
  ) -> Bool {
    guard status == "idle" || status == "finished" else { return false }
    return liveDelegatedAgents.contains { $0.kind != .workflow }
      || hasLiveWorkflow || backgroundTaskCount > 0
  }

  static func activeDelegatedAgents(
    in items: [RichRuntimeItem]
  ) -> [RichDelegatedAgentPresentation] {
    let childCounts = Dictionary(
      grouping: items.compactMap { item in
        item.parentItemID.map { ($0, item.id) }
      }, by: \.0
    ).mapValues(\.count)

    return items.compactMap { item in
      guard item.parentItemID == nil,
        item.type == "tool_call",
        item.state != .completed,
        let payload = item.payload?.objectValue,
        let name = payload["name"]?.stringValue,
        !name.isEmpty,
        let kind = delegatedAgentKind(payload: payload, name: name)
      else { return nil }
      let arguments = payload["args"]?.objectValue
      let title =
        arguments?["description"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? payload["title"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? name
      let role = payload["subAgentType"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
      let baseTitle = title.isEmpty ? name : title
      let visibleTitle: String
      if kind == .crossagent, let role, !role.isEmpty {
        visibleTitle = "\(role): \(baseTitle)"
      } else {
        visibleTitle = baseTitle
      }
      let reportedSteps = payload["progress"]?.objectValue?["stepCount"]?.exactInt64Value
      return RichDelegatedAgentPresentation(
        id: item.id,
        kind: kind,
        title: visibleTitle,
        stepCount: reportedSteps.map { max(0, Int(clamping: $0)) }
          ?? childCounts[item.id, default: 0]
      )
    }
  }

  /// Mirrors the Android dock rule: a positive reported window plus at least one
  /// reported occupancy signal. Anything less stays hidden rather than guessed.
  static func contextUsage(_ usage: RichContextUsage?) -> RichContextUsagePresentation? {
    guard let usage, let maxTokens = usage.maxTokens,
      usage.usedTokens != nil || !(usage.breakdown ?? []).isEmpty
    else { return nil }
    let used = usage.usedTokens
    let percent = used.map {
      min(100, max(0, Int((Double($0) / Double(maxTokens) * 100).rounded())))
    }
    return RichContextUsagePresentation(
      usedTokens: used,
      maxTokens: maxTokens,
      remainingTokens: used.map { max(0, maxTokens - $0) },
      percent: percent
    )
  }

  private static func planSteps(_ item: RichRuntimeItem) -> [RichPlanStepPresentation] {
    if let values = item.payload?.objectValue?["steps"]?.arrayValue {
      let steps = values.enumerated().compactMap { index, raw -> RichPlanStepPresentation? in
        guard let object = raw.objectValue,
          let text = object["step"]?.stringValue?.trimmingCharacters(
            in: .whitespacesAndNewlines
          ),
          !text.isEmpty,
          let rawStatus = object["status"]?.stringValue,
          let status = RichPlanStepStatus(rawValue: rawStatus)
        else { return nil }
        return RichPlanStepPresentation(id: index, text: text, status: status)
      }
      if !steps.isEmpty { return steps }
    }

    let text = item.streams["plan_text", default: ""]
    return text.split(whereSeparator: \.isNewline).enumerated().compactMap {
      index, rawLine -> RichPlanStepPresentation? in
      let line = String(rawLine).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !line.isEmpty else { return nil }
      guard let match = planStepLineRegex.firstMatch(
          in: line,
          range: NSRange(line.startIndex..., in: line)
        ),
        let textRange = Range(match.range(at: 3), in: line)
      else { return nil }
      let marker = [match.range(at: 1), match.range(at: 2)]
        .compactMap { Range($0, in: line).map { String(line[$0]) } }
        .first
      let status: RichPlanStepStatus =
        marker == "x" || marker == "X" ? .completed : marker == ">" ? .inProgress : .pending
      return RichPlanStepPresentation(
        id: index,
        text: String(line[textRange]).trimmingCharacters(in: .whitespacesAndNewlines),
        status: status
      )
    }
  }

  private static func isAuthenticationError(_ message: String) -> Bool {
    let normalized = message.lowercased()
    return normalized.contains("failed to authenticate")
      || normalized.contains("invalid authentication credentials")
      || normalized.contains("api error: 401")
      || normalized.contains("please run /login")
      || normalized.contains("session expired")
      || normalized.contains("authentication_failed")
      || normalized.contains("oauth_org_not_allowed")
      || notLoggedInRegex.firstMatch(
        in: normalized,
        range: NSRange(normalized.startIndex..., in: normalized)
      ) != nil
  }

  private static func delegatedAgentKind(
    payload: [String: RichJSON],
    name: String
  ) -> RichDelegatedAgentKind? {
    if name == "Workflow" { return .workflow }
    if payload["isCrossagent"]?.boolValue == true { return .crossagent }
    if payload["isSubAgent"]?.boolValue == true { return .subagent }
    let arguments = payload["args"]?.objectValue
    if ["subagent_type", "agent_type", "agentType"].contains(where: {
      arguments?[$0]?.stringValue?.isEmpty == false
    }) {
      return .subagent
    }
    return nil
  }
}
