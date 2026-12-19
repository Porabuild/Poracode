import SwiftUI

struct RichChatUsageRings: Equatable {
  let outerPercent: Double?
  let innerPercent: Double?
}

struct RichChatProviderUsagePresentation: Equatable {
  let providerID: String
  let label: String
  let snapshot: SettingsUsageSnapshot?
  var ringLayout: SettingsUsageRingLayout? = nil

  /// The desktop marks quota data stale after two minutes; retain its bars
  /// while offering Refresh instead of hiding the inspector section.
  func isStale(at now: Date = Date()) -> Bool {
    guard let snapshot else { return false }
    return now.timeIntervalSince1970 * 1_000 - Double(snapshot.fetchedAt) >= 120_000
  }

  var rings: RichChatUsageRings {
    let windows = snapshot?.windows ?? []
    // Older hosts omit presentation metadata. Keep the ring unknown rather
    // than guessing a different account or quota period; detail bars still work.
    let outer = ringLayout?.outerWindowId.flatMap { id in windows.first { $0.id == id } }
    let inner = ringLayout?.innerWindowId.flatMap { id in windows.first { $0.id == id } }
    return RichChatUsageRings(
      outerPercent: (outer ?? inner)?.usedPercent,
      innerPercent: outer == nil ? nil : inner?.usedPercent
    )
  }

  static func resolve(
    agentKind: String,
    agentInstanceID: String?,
    label: String?,
    usage: SettingsProviderUsage?,
    runtimeVariant: String? = nil,
    providerSessionID: String? = nil,
    environment: RemoteExecutionEnvironment? = nil,
    location: ProjectLocation? = nil
  ) -> RichChatProviderUsagePresentation {
    let snapshots = usage?.snapshots ?? []
    let baseKind = agentKind.split(separator: ":", maxSplits: 1).first.map(String.init) ?? agentKind
    let profileSuffix = agentInstanceID.flatMap { $0.isEmpty ? nil : ":\($0)" }
      ?? (agentKind.contains(":") ? String(agentKind.dropFirst(baseKind.count)) : "")
    let isGrokFamily = baseKind == "grok" || baseKind == "cursor"
    let canonicalID = isGrokFamily ? "grok\(profileSuffix)" : "\(baseKind)\(profileSuffix)"
    var legacyID = canonicalID
    if isGrokFamily {
      if baseKind == "cursor" || providerSessionID?.hasPrefix("sdk:") == true || runtimeVariant == "sdk" {
        legacyID = "cursor\(profileSuffix)"
      } else if !profileSuffix.isEmpty {
        let distro = environment != nil
          ? (environment?.kind == "wsl" ? environment?.distro : nil)
          : location?.distro
        let isWindows = environment?.kind == "windows" || (environment == nil && location?.kind == .windows)
        if let distro, !distro.isEmpty {
          let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
          if let encoded = distro.addingPercentEncoding(withAllowedCharacters: allowed) {
            legacyID += "@wsl:\(encoded)"
          }
        } else if isWindows {
          legacyID += "@native"
        }
      }
    }
    let canonicalSnapshot = snapshots.first { $0.providerId == canonicalID && $0.status != .unsupported }
    let legacySnapshot = legacyID != canonicalID
      ? snapshots.first { $0.providerId == legacyID && $0.status != .unsupported }
      : nil
    let useLegacy = legacySnapshot != nil && (canonicalSnapshot == nil || canonicalSnapshot?.status == .authMissing)
    let providerID = useLegacy ? legacyID : canonicalID
    let snapshot = useLegacy ? legacySnapshot : canonicalSnapshot
    let trimmedLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedLabel: String? = trimmedLabel.flatMap { $0.isEmpty ? nil : $0 }
    return RichChatProviderUsagePresentation(
      providerID: providerID,
      label: resolvedLabel ?? SettingsUsagePresentation.providerLabel(providerID),
      snapshot: snapshot,
      ringLayout: usage?.ringLayouts?[providerID]
    )
  }
}

struct RichChatProviderUsageSummary: Equatable {
  enum Kind: Equatable {
    case rings(
      outerUsedPercent: Double,
      innerUsedPercent: Double?,
      label: String,
      highestUsedPercent: Double
    )
    case text(String)
  }

  let kind: Kind
  let accessibilityText: String

  init?(
    presentation: RichChatProviderUsagePresentation,
    displayMode: SettingsUsageDisplayMode,
    showEstimatedCost: Bool
  ) {
    guard let snapshot = presentation.snapshot else { return nil }
    guard snapshot.status == .ok else {
      let status = SettingsUsagePresentation.statusLabel(snapshot.status)
      self.kind = .text(status)
      self.accessibilityText = status
      return
    }
    if !snapshot.windows.isEmpty {
      let explicitOuter = presentation.ringLayout?.outerWindowId.flatMap { id in
        snapshot.windows.first { $0.id == id }
      }
      let explicitInner = presentation.ringLayout?.innerWindowId.flatMap { id in
        snapshot.windows.first { $0.id == id }
      }
      let explicit = [explicitOuter, explicitInner].compactMap { $0 }
      let selected = explicit.isEmpty ? Array(snapshot.windows.prefix(2)) : explicit
      guard let first = selected.first else { return nil }
      let second = selected.count > 1 ? selected[1] : nil
      let label = selected
        .map { SettingsUsagePresentation.windowValue($0, displayMode: displayMode) }
        .joined(separator: " · ")
      let highest = selected.map(\.usedPercent).max() ?? first.usedPercent
      let a11y = snapshot.windows
        .map { "\($0.label) \(SettingsUsagePresentation.windowValue($0, displayMode: displayMode))" }
        .joined(separator: " · ")
      self.kind = .rings(
        outerUsedPercent: first.usedPercent,
        innerUsedPercent: second?.usedPercent,
        label: label,
        highestUsedPercent: highest
      )
      self.accessibilityText = a11y
      return
    }
    if showEstimatedCost, let cost = snapshot.cost {
      let prefix = cost.estimated ? "~" : ""
      let formatted = "\(prefix)\(Self.formatMoney(cost.amount, currency: cost.currency))"
      self.kind = .text(formatted)
      self.accessibilityText = formatted
      return
    }
    if let credits = snapshot.credits {
      let formatted = credits.unlimited == true
        ? SettingsUIStrings.unlimited
        : Self.formatCredits(credits)
      self.kind = .text(formatted)
      self.accessibilityText = formatted
      return
    }
    if let total = snapshot.tokens?.total {
      let formatted = SettingsUIStrings.tokenCount(
        RichChatContextPresentation.formatTokenCount(Int64(total.rounded()))
      )
      self.kind = .text(formatted)
      self.accessibilityText = formatted
      return
    }
    return nil
  }

  static func formatMoney(_ amount: Double, currency: String?) -> String {
    amount.formatted(.currency(code: currency ?? "USD").precision(.fractionLength(2)))
  }

  static func formatCredits(_ credits: SettingsUsageCredits) -> String {
    if let currency = credits.currency, !currency.isEmpty {
      let upper = currency.uppercased()
      if upper == "USD" || upper == "EUR" || upper == "GBP" {
        return formatMoney(credits.balance, currency: upper)
      }
    }
    return SettingsUsagePresentation.quantity(credits.balance, suffix: credits.currency)
  }
}

struct RichChatProviderUsageHeaderSummary: View {
  let summary: RichChatProviderUsageSummary
  let displayMode: SettingsUsageDisplayMode

  var body: some View {
    switch summary.kind {
    case .rings(let outer, let inner, let label, let highest):
      let tone = SettingsUsagePresentation.tone(for: highest)
      HStack(spacing: 6) {
        RichChatUsageSummaryRingsView(
          outerUsedPercent: outer,
          innerUsedPercent: inner,
          displayMode: displayMode
        )
        Text(label)
          .font(.caption.monospacedDigit().weight(tone == .normal ? .regular : .medium))
          .foregroundStyle(toneColor(tone))
          .lineLimit(1)
      }
    case .text(let value):
      Text(value)
        .font(.caption.monospacedDigit())
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
  }

  private func toneColor(_ tone: SettingsUsageTone) -> Color {
    switch tone {
    case .danger: .red
    case .warning: .orange
    case .normal: .primary
    case .unknown: .secondary
    }
  }
}

private struct RichChatUsageSummaryRingsView: View {
  let outerUsedPercent: Double
  let innerUsedPercent: Double?
  let displayMode: SettingsUsageDisplayMode

  var body: some View {
    ZStack {
      ring(usedPercent: outerUsedPercent, size: 16, lineWidth: 1.65)
      if let innerUsedPercent {
        ring(usedPercent: innerUsedPercent, size: 10.5, lineWidth: 1.45)
      }
    }
    .frame(width: 16, height: 16)
    .accessibilityHidden(true)
  }

  private func ring(usedPercent: Double, size: CGFloat, lineWidth: CGFloat) -> some View {
    let finite = usedPercent.isFinite
    let displayPercent = finite
      ? SettingsUsagePresentation.displayPercent(for: usedPercent, mode: displayMode)
      : nil
    let exhaustedRemaining = finite && displayMode == .remaining && (displayPercent.map { $0 <= 0 } ?? false)
    return ZStack {
      Circle().stroke(
        exhaustedRemaining ? Color.red.opacity(0.38) : Color.primary.opacity(0.16),
        lineWidth: lineWidth
      )
      if finite, let displayPercent, !exhaustedRemaining {
        Circle()
          .trim(from: 0, to: displayPercent <= 0 ? 0.001 : CGFloat(displayPercent) / 100)
          .stroke(ringColor(usedPercent), style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
          .rotationEffect(.degrees(-90))
      }
    }
    .frame(width: size, height: size)
  }

  private func ringColor(_ usedPercent: Double) -> Color {
    switch SettingsUsagePresentation.tone(for: usedPercent) {
    case .danger: .red
    case .warning: .orange
    case .normal, .unknown: .primary
    }
  }
}

struct RichChatProviderUsageCard: View {
  let presentation: RichChatProviderUsagePresentation
  let state: SettingsLoadState
  var refresh: (@MainActor () async -> Void)? = nil
  @AppStorage(SettingsUsageDisplayPreferences.storageKey, store: .standard)
  private var storedDisplay = Data()
  @State private var isRefreshing = false

  private var showEstimatedCost: Bool {
    SettingsUsageDisplayPreferences.decoded(storedDisplay)?.showEstimatedCost ?? true
  }

  var body: some View {
    TimelineView(.periodic(from: .now, by: 30)) { context in
      VStack(alignment: .leading, spacing: 8) {
        if let snapshot = presentation.snapshot {
          if !presentation.label.isEmpty || snapshot.plan != nil {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              Text(presentation.label)
                .font(.caption.weight(.medium))
                .foregroundStyle(.primary)
                .lineLimit(1)
              Spacer(minLength: 4)
              if let plan = snapshot.plan, !plan.isEmpty {
                Text(plan)
                  .font(.caption)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
              }
            }
          }
          ForEach(snapshot.windows, id: \.id) { window in
            SettingsUsageWindowMeter(window: window)
          }
          if let credits = snapshot.credits {
            if !snapshot.windows.isEmpty { Divider().opacity(0.45) }
            HStack(spacing: 8) {
              Text(credits.label ?? SettingsUIStrings.credits)
                .foregroundStyle(.secondary)
              Spacer(minLength: 4)
              Text(credits.unlimited == true
                ? SettingsUIStrings.unlimited
                : RichChatProviderUsageSummary.formatCredits(credits))
                .foregroundStyle(.primary)
                .monospacedDigit()
            }
            .font(.caption)
          }
          let metaLine = SettingsUsagePresentation.metaLine(
            snapshot,
            showsEstimatedCost: showEstimatedCost
          )
          if let metaLine {
            if !snapshot.windows.isEmpty || snapshot.credits != nil { Divider().opacity(0.45) }
            Text(metaLine)
              .font(.caption.monospacedDigit())
              .foregroundStyle(.secondary)
          }
          if snapshot.windows.isEmpty && snapshot.credits == nil && metaLine == nil && snapshot.status == .ok {
            Text(SettingsUIStrings.noData).foregroundStyle(.secondary)
          }
          if snapshot.status != .ok {
            Text(SettingsUsagePresentation.statusLabel(snapshot.status)).foregroundStyle(.secondary)
          }
          if presentation.isStale(at: context.date) {
            Text(RichChatStrings.usageStale).foregroundStyle(.secondary)
          }
        } else if state == .loading || state == .idle || isRefreshing {
          ProgressView(SettingsUIStrings.loading)
        } else if case .failed(let failure) = state {
          Text(SettingsUIStrings.failure(failure)).foregroundStyle(.secondary)
        } else {
          Text(SettingsUIStrings.noProvidersTracked).foregroundStyle(.secondary)
        }
        if refresh != nil {
          Button(SettingsUIStrings.refresh, systemImage: "arrow.clockwise", action: refreshNow)
            .poracodeSurfaceButtonStyle()
            .controlSize(.small)
            .disabled(isRefreshing)
        }
      }
      .poracodeChatText(.metadata)
      .padding(12)
    }
  }

  private func refreshNow() {
    guard !isRefreshing, let refresh else { return }
    isRefreshing = true
    Task { await refresh(); isRefreshing = false }
  }
}

struct RichChatProviderUsageSheet: View {
  @Bindable var session: AppSession
  let presentation: RichChatProviderUsagePresentation
  let state: SettingsLoadState
  let refresh: @MainActor () async -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var isRefreshing = false

  var body: some View {
    PoracodeDismissibleSheet(
      title: presentation.label,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      List {
        content
        Section {
          NavigationLink {
            SettingsMoreRouteView(session: session, route: .usage)
          } label: {
            Label(SettingsUIStrings.usageTitle, systemImage: "arrow.up.forward.app")
          }
          .poracodeGroupedRowSurface()
        }
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(700)
      .refreshable { await refresh() }
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          PoracodeToolbarIconButton(
            title: SettingsUIStrings.refresh,
            systemImage: "arrow.clockwise"
          ) {
            refreshNow()
          }
          .disabled(isRefreshing)
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  @ViewBuilder
  private var content: some View {
    if let snapshot = presentation.snapshot {
      Section(SettingsUIStrings.usageTitle) {
        if snapshot.status == .ok, !snapshot.windows.isEmpty {
          ForEach(snapshot.windows, id: \.id) { window in
            SettingsUsageWindowMeter(window: window)
          }
        } else {
          Label(
            SettingsUsagePresentation.statusLabel(snapshot.status),
            systemImage: "gauge.with.dots.needle.67percent"
          )
          .foregroundStyle(.secondary)
        }
      }
    } else if state == .loading || state == .idle {
      Section {
        HStack {
          ProgressView()
          Text(SettingsUIStrings.loading)
        }
      }
    } else {
      Section {
        Label(
          SettingsUIStrings.noProvidersTracked,
          systemImage: "gauge.open.with.lines.needle.33percent"
        )
        .foregroundStyle(.secondary)
      }
    }
  }

  private func refreshNow() {
    guard !isRefreshing else { return }
    isRefreshing = true
    Task {
      await refresh()
      isRefreshing = false
    }
  }
}
