import SwiftUI

/// The selected desktop's sidebar usage. A replaced host loses both its
/// quota readings and its rail preferences before the new host is shown.
struct HomeSidebarUsageRail: View {
  let session: AppSession
  let openUsage: (SettingsHostLease, String?) -> Void

  @Environment(\.scenePhase) private var scenePhase
  @AppStorage(SettingsUsageDisplayPreferences.storageKey) private var storedDisplay = Data()
  @State private var composition: SettingsComposition

  init(session: AppSession, openUsage: @escaping (SettingsHostLease, String?) -> Void) {
    self.session = session
    self.openUsage = openUsage
    _composition = State(
      initialValue: SettingsComposition(gateway: session.makeSettingsSessionGateway()))
  }

  private struct RefreshKey: Equatable {
    let selection: SettingsHostSelection?
    let settingsRevision: UInt64
    let scenePhase: ScenePhase
  }

  private var refreshKey: RefreshKey {
    let selection = session.currentSettingsHostSelection
    return RefreshKey(
      selection: selection,
      settingsRevision: session.settingsDocumentChanges.revision(
        for: selection?.lease.connectionID),
      scenePhase: scenePhase
    )
  }

  var body: some View {
    let key = refreshKey
    VStack(spacing: 0) {
      if let selection = key.selection, selection.gate(.sessionRead) == nil,
        composition.hostInformation.lease == selection.lease,
        composition.document.lease == selection.lease,
        let usage = composition.hostInformation.providerUsage,
        let document = composition.document.document
      {
        let display = SettingsUsageDisplayPreferences.resolved(
          storedDisplay, legacy: document.usage)
        let snapshots = SettingsUsagePresentation.sidebarSnapshots(
          usage, preferences: document.usage, providerOrder: display.order
        )
        if !snapshots.isEmpty {
          rail(
            snapshots,
            ringLayouts: usage.ringLayouts ?? [:],
            lease: selection.lease,
            displayMode: display.usageDisplayMode
          )
        }
      }
    }
    .task(id: key) {
      guard !Task.isCancelled, key == refreshKey, key.scenePhase == .active else { return }
      composition.activate(key.selection)
      await composition.refresh(route: .usage, query: SettingsProfileQuery())
    }
    .onDisappear { composition.activate(nil) }
  }

  private func rail(
    _ snapshots: [SettingsUsageSnapshot],
    ringLayouts: [String: SettingsUsageRingLayout],
    lease: SettingsHostLease,
    displayMode: SettingsUsageDisplayMode
  ) -> some View {
    HStack(spacing: 6) {
      Button {
        openUsage(lease, nil)
      } label: {
        Text(SettingsUIStrings.usageTitle)
          .font(.caption.weight(.semibold))
          .lineLimit(1)
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("native-e2e.sidebar.usage")
      ScrollView(.horizontal) {
        HStack(spacing: 2) {
          ForEach(snapshots, id: \.providerId) { snapshot in
            let label = SettingsUsagePresentation.providerLabel(snapshot.providerId)
            let presentation = RichChatProviderUsagePresentation(
              providerID: snapshot.providerId, label: label, snapshot: snapshot,
              ringLayout: ringLayouts[snapshot.providerId]
            )
            Button {
              openUsage(lease, snapshot.providerId)
            } label: {
              HomeSidebarUsageIndicator(presentation: presentation, displayMode: displayMode)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
            .accessibilityValue(usageValue(snapshot, displayMode: displayMode))
            .accessibilityIdentifier("native-e2e.sidebar.usage.\(snapshot.providerId)")
          }
        }
      }
      .scrollIndicators(.hidden)
      .frame(height: 44)
    }
    .foregroundStyle(Color.poracodeSecondaryLabel)
    .padding(.horizontal, 12)
    .padding(.vertical, 2)
  }

  private func usageValue(
    _ snapshot: SettingsUsageSnapshot,
    displayMode: SettingsUsageDisplayMode
  ) -> String {
    var values = snapshot.windows.map {
      "\($0.label) \(SettingsUsagePresentation.windowValue($0, displayMode: displayMode))"
    }
    if snapshot.status != .ok || values.isEmpty {
      values.append(SettingsUsagePresentation.statusLabel(snapshot.status))
    }
    return values.joined(separator: ", ")
  }
}

private struct HomeSidebarUsageIndicator: View {
  let presentation: RichChatProviderUsagePresentation
  let displayMode: SettingsUsageDisplayMode

  var body: some View {
    let rings = presentation.rings
    let windows = presentation.snapshot?.windows ?? []
    let outerPercent = rings.outerPercent ?? (windows.count == 1 ? windows.first?.usedPercent : nil)
    ZStack {
      ring(usedPercent: outerPercent, size: 34)
      if let inner = rings.innerPercent { ring(usedPercent: inner, size: 27) }
      HomeProviderIcon(kind: presentation.providerID, agentLabel: presentation.label)
        .frame(width: 13, height: 13)
    }
    .accessibilityHidden(true)
  }

  private func ring(usedPercent: Double?, size: CGFloat) -> some View {
    let finite = usedPercent?.isFinite == true
    let displayPercent =
      finite ? usedPercent.map { SettingsUsagePresentation.displayPercent(for: $0, mode: displayMode) } : nil
    let exhaustedRemaining =
      finite && displayMode == .remaining && (displayPercent.map { $0 <= 0 } ?? false)
    return ZStack {
      Circle().strokeBorder(
        exhaustedRemaining ? Color.red.opacity(0.38) : Color.secondary.opacity(0.22),
        lineWidth: 2
      )
      if let usedPercent, finite, let displayPercent, !exhaustedRemaining {
        Circle()
          .trim(from: 0, to: displayPercent / 100)
          .stroke(ringColor(usedPercent), style: StrokeStyle(lineWidth: 2, lineCap: .round))
          .rotationEffect(.degrees(-90))
      }
    }
    .frame(width: size, height: size)
  }

  private func ringColor(_ percent: Double) -> Color {
    switch SettingsUsagePresentation.tone(for: percent) {
    case .danger: .red
    case .warning: .orange
    case .normal, .unknown: .primary
    }
  }
}
