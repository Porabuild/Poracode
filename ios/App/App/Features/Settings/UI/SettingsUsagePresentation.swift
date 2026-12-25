import Foundation

enum SettingsUsageDisplayMode: String, Codable, CaseIterable, Identifiable, Equatable, Sendable {
  case used
  case remaining

  var id: String { rawValue }
}

struct SettingsUsageDisplayPreferences: Codable, Equatable {
  // v1 is local to the app. Seed only display fields from a legacy host
  // document and leave the host document available to older clients.
  static let storageKey = "ios.settings.usageDisplay.v1"

  private var displayMode: String?
  private var estimatedCost: Bool?
  private var providerOrder: [String]?
  private var collapsedOverrides: [String: Bool] = [:]
  private var seededFromHost = false

  init() {}

  private enum CodingKeys: String, CodingKey {
    case displayMode
    case estimatedCost
    case providerOrder
    case collapsedOverrides
    case seededFromHost
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    displayMode = try container.decodeIfPresent(String.self, forKey: .displayMode)
    estimatedCost = try container.decodeIfPresent(Bool.self, forKey: .estimatedCost)
    providerOrder = try container.decodeIfPresent([String].self, forKey: .providerOrder)
    collapsedOverrides = try container.decodeIfPresent([String: Bool].self, forKey: .collapsedOverrides) ?? [:]
    seededFromHost = try container.decodeIfPresent(Bool.self, forKey: .seededFromHost) ?? false
  }

  var usageDisplayMode: SettingsUsageDisplayMode {
    get { displayMode.flatMap(SettingsUsageDisplayMode.init(rawValue:)) ?? .used }
    set { displayMode = newValue.rawValue }
  }

  static func usageDisplayMode(in stored: Data) -> SettingsUsageDisplayMode {
    decoded(stored)?.usageDisplayMode ?? .used
  }

  var showEstimatedCost: Bool {
    get { estimatedCost ?? true }
    set { estimatedCost = newValue }
  }

  var order: [String] {
    get { providerOrder ?? [] }
    set { providerOrder = newValue }
  }

  func isCollapsed(_ providerID: String) -> Bool {
    if let explicit = collapsedOverrides[providerID] { return explicit }
    let canonical = SettingsUsagePresentation.providerGroupID(providerID)
    return canonical != providerID ? (collapsedOverrides[canonical] == true) : false
  }

  mutating func setCollapsed(_ collapsed: Bool, providerID: String) {
    let canonical = SettingsUsagePresentation.providerGroupID(providerID)
    collapsedOverrides[canonical] = collapsed
    if canonical != providerID {
      collapsedOverrides.removeValue(forKey: providerID)
    }
  }

  private static func canonicalOrder(_ values: [String]) -> [String] {
    let explicitCanonical = Set(values.filter { SettingsUsagePresentation.providerGroupID($0) == $0 })
    var seen = Set<String>()
    var ordered: [String] = []
    for raw in values {
      let target = SettingsUsagePresentation.providerGroupID(raw)
      if raw != target && explicitCanonical.contains(target) { continue }
      if seen.insert(target).inserted {
        ordered.append(target)
      }
    }
    return ordered
  }

  private func normalized() -> Self {
    var next = self
    if let providerOrder {
      next.providerOrder = Self.canonicalOrder(providerOrder)
    }
    if !collapsedOverrides.isEmpty {
      var merged: [String: Bool] = [:]
      // Canonical overrides win over legacy aliases regardless of dictionary iteration order.
      for (key, value) in collapsedOverrides {
        let target = SettingsUsagePresentation.providerGroupID(key)
        if key == target || merged[target] == nil {
          merged[target] = value
        }
      }
      next.collapsedOverrides = merged
    }
    return next
  }

  static func decoded(_ stored: Data) -> Self? {
    if stored.isEmpty { return Self() }
    return (try? JSONDecoder().decode(Self.self, from: stored))?.normalized()
  }

  func seeding(from legacy: SettingsUsagePreferences?) -> Self {
    guard !seededFromHost else { return self }
    var seeded = normalized()
    seeded.showEstimatedCost = seeded.estimatedCost ?? legacy?.showEstimatedCost ?? true
    seeded.order = Self.canonicalOrder(seeded.order + (legacy?.providerOrder ?? []))
    for providerID in legacy?.collapsedProviders ?? [] {
      let target = SettingsUsagePresentation.providerGroupID(providerID)
      if seeded.collapsedOverrides[target] == nil {
        seeded.setCollapsed(true, providerID: target)
      }
    }
    seeded.seededFromHost = true
    return seeded
  }

  static func migrated(_ stored: Data, from legacy: SettingsUsagePreferences?) -> Data? {
    guard let legacy, let current = decoded(stored), !current.seededFromHost else { return nil }
    return try? JSONEncoder().encode(current.seeding(from: legacy))
  }

  static func resolved(_ stored: Data, legacy: SettingsUsagePreferences?) -> Self {
    decoded(stored)?.seeding(from: legacy) ?? Self()
  }
}

enum SettingsUsageTone: Equatable {
  case normal
  case warning
  case danger
  case unknown
}

struct SettingsUsageProjection: Equatable {
  let projectedPercent: Double
  let lastsToReset: Bool
  let runsOutAt: Date?
}

struct SettingsUsagePace: Equatable {
  let text: String
  let tone: SettingsUsageTone
}

enum SettingsUsagePresentation {
  /// Show a per-card timestamp when an `ok` card lags at least two minutes
  /// behind the newest displayed card's footer timestamp.
  static let staleCardLagMs: Int64 = 120_000

  static func staleUpdatedDate(
    for snapshot: SettingsUsageSnapshot,
    latestFetchedAt: Int64?
  ) -> Date? {
    guard snapshot.status == .ok,
      snapshot.fetchedAt > 0,
      let latestFetchedAt,
      latestFetchedAt - snapshot.fetchedAt >= staleCardLagMs
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(snapshot.fetchedAt) / 1_000)
  }

  static func sidebarSnapshots(
    _ usage: SettingsProviderUsage,
    preferences: SettingsUsagePreferences?,
    providerOrder: [String]
  ) -> [SettingsUsageSnapshot] {
    guard preferences?.showInSidebar != false else { return [] }
    let excluded = Set((preferences?.disabledProviders ?? []) + (preferences?.sidebarHiddenProviders ?? []))
    return ordered(usage.snapshots.filter { snapshot in
      guard !excluded.contains(snapshot.providerId), snapshot.status != .unsupported else { return false }
      return snapshot.status != .authMissing || !snapshot.windows.isEmpty || snapshot.cost != nil
        || snapshot.tokens != nil || snapshot.credits != nil
    }, providerOrder: providerOrder)
  }

  static func providerGroupID(_ providerID: String) -> String {
    if providerID.hasPrefix("grok:"), let scope = providerID.firstIndex(of: "@") {
      return String(providerID[..<scope])
    }
    guard providerID == "cursor" || providerID.hasPrefix("cursor:") else { return providerID }
    return "grok" + providerID.dropFirst("cursor".count)
  }

  static func providerLabel(_ providerID: String) -> String {
    if providerID.hasPrefix("grok:") {
      let scoped = providerID.split(separator: "@", maxSplits: 1)
      if scoped.count == 2 {
        let label = providerLabel(String(scoped[0]))
        if scoped[1] == "native" { return "\(label) (Windows)" }
        if scoped[1].hasPrefix("wsl:") {
          let distro = String(scoped[1].dropFirst(4))
          return "\(label) (WSL: \(distro.removingPercentEncoding ?? distro))"
        }
      }
    }
    let parts = providerID.split(separator: ":", maxSplits: 1)
    if parts.count == 2, ["cursor", "grok"].contains(parts[0].lowercased()) {
      return "\(providerLabel(String(parts[0]))) - \(parts[1])"
    }
    return switch providerID.lowercased() {
    case "antigravity": "Antigravity"
    case "claude": "Claude"
    case "codex": "Codex"
    case "commandcode": "Command Code"
    case "copilot": "GitHub Copilot"
    case "factory": "Droid"
    case "gemini": "Gemini"
    case "grok": "Grok Build"
    case "qwen": "Qwen"
    case "opencode": "OpenCode"
    case "cursor": "Grok Build"
    case "kimi": "Kimi"
    case "zai": "z.ai"
    default: ProfilePresentation.providerLabel(providerID)
    }
  }

  static func ordered(
    _ snapshots: [SettingsUsageSnapshot],
    providerOrder: [String]
  ) -> [SettingsUsageSnapshot] {
    let ranks = Dictionary(providerOrder.enumerated().map { (providerGroupID($1), $0) }, uniquingKeysWith: min)
    func priority(_ snapshot: SettingsUsageSnapshot) -> (Int, Int) {
      let status = switch snapshot.status {
      case .ok: 0
      case .authMissing, .unsupported: 2
      default: 1
      }
      let id = snapshot.providerId
      return (status, id == providerGroupID(id) ? 0 : (id.contains("@") ? 2 : 1))
    }
    var selected: [String: SettingsUsageSnapshot] = [:]
    var order: [String] = []
    for snapshot in snapshots {
      if snapshot.providerId.hasPrefix("grok:") && snapshot.status == .unsupported { continue }
      let group = providerGroupID(snapshot.providerId)
      if let current = selected[group] {
        if priority(current) <= priority(snapshot) { continue }
      } else {
        order.append(group)
      }
      selected[group] = snapshot
    }
    return order.sorted { ranks[$0, default: Int.max] < ranks[$1, default: Int.max] }
      .compactMap { selected[$0] }
  }

  static func metaLine(
    _ snapshot: SettingsUsageSnapshot,
    showsEstimatedCost: Bool
  ) -> String? {
    guard (showsEstimatedCost && snapshot.cost != nil) || snapshot.tokens?.total != nil else {
      return nil
    }
    let cost =
      showsEstimatedCost
      ? snapshot.cost.map { "~\(quantity($0.amount, suffix: $0.currency))" } ?? ""
      : ""
    let tokens = snapshot.tokens?.total.map { $0.formatted() } ?? ""
    let period = showsEstimatedCost ? snapshot.cost.map(periodLabel) ?? "" : ""
    return [cost, tokens.isEmpty ? "" : SettingsUIStrings.tokenCount(tokens), period]
      .filter { !$0.isEmpty }
      .joined(separator: " · ")
  }

  private static func periodLabel(_ cost: SettingsUsageCost) -> String {
    switch cost.period {
    case .today: SettingsUIStrings.periodToday
    case .sevenDays: SettingsUIStrings.periodSevenDays
    case .thirtyDays: SettingsUIStrings.periodThirtyDays
    case .cycle: SettingsUIStrings.periodCycle
    }
  }

  static func quantity(_ value: Double, suffix: String?) -> String {
    [value.formatted(), suffix].compactMap { $0 }.joined(separator: " ")
  }

  static func displayPercent(
    for usedPercent: Double,
    mode: SettingsUsageDisplayMode = .used
  ) -> Double {
    guard usedPercent.isFinite else { return 0 }
    let clamped = min(max(usedPercent, 0), 100)
    return mode == .remaining ? 100 - clamped : clamped
  }

  private static func displayAmount(
    used: Double,
    limit: Double?,
    mode: SettingsUsageDisplayMode
  ) -> Double {
    guard mode == .remaining, let limit else { return used }
    return max(0, limit - used)
  }

  static func tone(for usedPercent: Double?) -> SettingsUsageTone {
    guard let usedPercent, usedPercent.isFinite else { return .unknown }
    if usedPercent >= 90 { return .danger }
    if usedPercent >= 70 { return .warning }
    return .normal
  }

  static func windowValue(
    _ window: SettingsUsageWindow,
    displayMode: SettingsUsageDisplayMode = .used
  ) -> String {
    let percentValue = displayPercent(for: window.usedPercent, mode: displayMode)
    let percent = "\(Int(percentValue.rounded()))%"
    guard window.unit == .requests, let used = window.used else { return percent }
    let amount = displayAmount(used: used, limit: window.limit, mode: displayMode)
    let requests =
      window.limit.map { "\(wholeNumber(amount)) / \(wholeNumber($0))" } ?? wholeNumber(amount)
    return "\(percent) · \(requests)"
  }

  static func windowSecondaryValue(
    _ window: SettingsUsageWindow,
    displayMode: SettingsUsageDisplayMode = .used
  ) -> String? {
    guard let used = window.used, window.unit == .usd || window.currency != nil else { return nil }
    let amount = displayAmount(used: used, limit: window.limit, mode: displayMode)
    let value = money(amount, currency: window.currency)
    guard let limit = window.limit else { return value }
    return "\(value) / \(money(limit, currency: window.currency))"
  }

  static func resetCountdown(_ resetsAt: Int64?, now: Date) -> String? {
    guard let resetsAt else { return nil }
    let deltaMilliseconds = Double(resetsAt) - now.timeIntervalSince1970 * 1_000
    if deltaMilliseconds <= 0 { return "now" }
    let totalMinutes = Int(deltaMilliseconds / 60_000)
    let days = totalMinutes / 1_440
    let hours = (totalMinutes % 1_440) / 60
    let minutes = totalMinutes % 60
    if days > 0 { return "\(days)d \(hours)h" }
    if hours > 0 { return "\(hours)h \(minutes)m" }
    return "\(minutes)m"
  }

  static func projection(
    for window: SettingsUsageWindow,
    now: Date
  ) -> SettingsUsageProjection? {
    guard window.unit != .usd, let resetsAt = window.resetsAt else { return nil }
    let resetDate = Date(timeIntervalSince1970: Double(resetsAt) / 1_000)
    guard let duration = windowDuration(for: window.id, resetsAt: resetDate), duration > 0 else {
      return nil
    }
    let elapsed = now.timeIntervalSince(resetDate.addingTimeInterval(-duration)) / duration
    guard elapsed.isFinite, elapsed >= 0.05, elapsed < 1 else { return nil }
    let used = min(max(window.usedPercent, 0), 100)
    guard used >= 1 else { return nil }
    let projected = used / elapsed
    let lastsToReset = projected <= 100
    let runsOutAt =
      lastsToReset
      ? nil
      : resetDate.addingTimeInterval(-duration + (100 / used) * elapsed * duration)
    return SettingsUsageProjection(
      projectedPercent: projected,
      lastsToReset: lastsToReset,
      runsOutAt: runsOutAt
    )
  }

  static func pace(
    for window: SettingsUsageWindow,
    now: Date,
    displayMode: SettingsUsageDisplayMode = .used
  ) -> SettingsUsagePace? {
    guard let projection = projection(for: window, now: now), let resetsAt = window.resetsAt else {
      return nil
    }
    let tone = tone(for: projection.projectedPercent)
    if projection.lastsToReset {
      if displayMode == .remaining {
        let leftByReset = Int(
          displayPercent(for: projection.projectedPercent, mode: .remaining).rounded()
        )
        return SettingsUsagePace(
          text: SettingsUIStrings.projectedLeftByReset(leftByReset),
          tone: tone
        )
      }
      return SettingsUsagePace(
        text: SettingsUIStrings.projectedByReset(Int(projection.projectedPercent.rounded())),
        tone: tone
      )
    }
    guard let runsOutAt = projection.runsOutAt else {
      return SettingsUsagePace(text: SettingsUIStrings.overPace, tone: tone)
    }
    if runsOutAt <= now {
      let reset = resetCountdown(resetsAt, now: now)
      return SettingsUsagePace(
        text: reset.map(SettingsUIStrings.ranOutResetsIn) ?? SettingsUIStrings.ranOut,
        tone: tone
      )
    }
    let runOut = resetCountdown(Int64(runsOutAt.timeIntervalSince1970 * 1_000), now: now)
    return SettingsUsagePace(
      text: runOut.map(SettingsUIStrings.runsOutIn) ?? SettingsUIStrings.runsOutEarly,
      tone: tone
    )
  }

  static func statusLabel(_ status: SettingsUsageStatus) -> String {
    switch status {
    case .ok: SettingsUIStrings.statusOK
    case .authMissing: SettingsUIStrings.statusAuthMissing
    case .appNotRunning: SettingsUIStrings.statusAppNotRunning
    case .rateLimited: SettingsUIStrings.statusRateLimited
    case .quotaHit: SettingsUIStrings.statusQuotaHit
    case .unsupported: SettingsUIStrings.statusUnsupported
    case .error: SettingsUIStrings.statusError
    }
  }

  private static func wholeNumber(_ value: Double) -> String {
    Int64(value.rounded()).formatted()
  }

  private static func money(_ value: Double, currency: String?) -> String {
    value.formatted(
      .currency(code: currency ?? "USD")
        .precision(.fractionLength(2))
    )
  }

  private static func windowDuration(for id: String, resetsAt: Date) -> TimeInterval? {
    let hour: TimeInterval = 3_600
    let day: TimeInterval = 86_400
    switch id {
    case "daily": return day
    case "session-5h": return 5 * hour
    case "weekly", "weekly-opus", "weekly-sonnet", "weekly-fable": return 7 * day
    case "monthly", "cursor-auto", "cursor-api", "factory:premium":
      guard let start = Calendar.current.date(byAdding: .month, value: -1, to: resetsAt) else {
        return nil
      }
      return resetsAt.timeIntervalSince(start)
    default:
      if id.hasPrefix("gemini:") { return day }
      switch id.split(separator: ":").last {
      case "session-5h": return 5 * hour
      case "weekly": return 7 * day
      case "monthly":
        guard let start = Calendar.current.date(byAdding: .month, value: -1, to: resetsAt) else {
          return nil
        }
        return resetsAt.timeIntervalSince(start)
      default: return nil
      }
    }
  }
}

enum SettingsUsageRelative {
  static func format(_ date: Date) -> String {
    let seconds = max(0, date.timeIntervalSinceNow * -1)
    let formatter = DateComponentsFormatter()
    formatter.allowedUnits =
      seconds < 60
      ? [.second]
      : seconds < 3_600
        ? [.minute]
        : seconds < 86_400
          ? [.hour]
          : [.day]
    formatter.maximumUnitCount = 1
    formatter.unitsStyle = .abbreviated
    return formatter.string(from: seconds) ?? ""
  }
}
