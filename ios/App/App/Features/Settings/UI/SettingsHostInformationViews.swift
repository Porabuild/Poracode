import SwiftUI

struct SettingsUsageSidebarFocus: Hashable, Sendable {
  let lease: SettingsHostLease
  let providerID: String
}

extension EnvironmentValues {
  @Entry var settingsUsageSidebarFocus: SettingsUsageSidebarFocus? = nil
}

struct SettingsUsageView: View {
  let selection: SettingsHostSelection?
  let composition: SettingsComposition
  let refresh: () -> Void

  @AppStorage(SettingsUsageDisplayPreferences.storageKey, store: .standard)
  private var storedDisplay = Data()
  @Environment(\.settingsSearchField) private var searchField
  @Environment(\.settingsUsageSidebarFocus) private var sidebarFocus
  @State private var appliedFocus: SettingsUsageSidebarFocus?
  @State private var expandedSidebarProvider: String?
  @State private var editMode: EditMode = .inactive

  private var display: SettingsUsageDisplayPreferences {
    SettingsUsageDisplayPreferences.resolved(storedDisplay, legacy: legacyDocument?.usage)
  }

  private var legacyDocument: SettingsDocument? {
    guard let lease = selection?.lease, composition.document.lease == lease else { return nil }
    return composition.document.document
  }

  private var hostFailure: SettingsOperationFailure? {
    guard let selection else { return .offline }
    return selection.gate(.sessionRead)
  }

  private var hasCurrentHost: Bool {
    guard let lease = selection?.lease else { return false }
    return lease == composition.hostInformation.lease && hostFailure == nil
  }

  private var usage: SettingsProviderUsage? {
    hasCurrentHost ? composition.hostInformation.providerUsage : nil
  }

  private var usageState: SettingsLoadState {
    if let hostFailure { return .failed(hostFailure) }
    return hasCurrentHost ? composition.hostInformation.usageState : .loading
  }

  var body: some View {
    ScrollViewReader { scroll in
      usageList.task(id: availableFocus) {
        guard let focus = availableFocus, appliedFocus != focus else { return }
        appliedFocus = focus
        expandedSidebarProvider = focus.providerID
        await Task.yield()
        guard !Task.isCancelled, availableFocus == focus else { return }
        scroll.scrollTo(focus.providerID, anchor: .center)
      }
      .task(id: searchField) { await scroll.scrollToSetting(searchField) }
    }
  }

  private var availableFocus: SettingsUsageSidebarFocus? {
    guard let sidebarFocus, sidebarFocus.lease == selection?.lease,
      usage?.snapshots.contains(where: { $0.providerId == sidebarFocus.providerID }) == true
    else { return nil }
    return sidebarFocus
  }

  private var usageList: some View {
    List {
      Section(SettingsUIStrings.usageDisplayMode) {
        Picker(SettingsUIStrings.usageDisplayMode, selection: displayModeBinding) {
          Text(SettingsUIStrings.usageDisplayUsed).tag(SettingsUsageDisplayMode.used)
          Text(SettingsUIStrings.usageDisplayRemaining).tag(SettingsUsageDisplayMode.remaining)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .settingsSearchAnchor(.usageDisplayMode)
      }
      Section {
        Toggle(isOn: estimatedCostBinding) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.showEstimatedCost)
            Text(SettingsUIStrings.showEstimatedCostDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .settingsSearchAnchor(.usageShowEstimatedCost)
        .accessibilityIdentifier("native-e2e.usage.show-estimated-cost")
      }
      if let usage {
        quotaRows(usage)
      } else {
        switch usageState {
        case .idle, .loading, .loaded:
          SettingsLoadingView()
            .listRowBackground(Color.clear)
        case .failed(let failure):
          SettingsUnavailableView(failure: failure, retry: refresh)
            .listRowBackground(Color.clear)
        }
      }
    }
    .poracodeGroupedListTheme()
    .contentMargins(.top, 0, for: .scrollContent)
    .poracodeReadableListMargins(740)
    .environment(\.editMode, $editMode)
    .refreshable {
      guard composition.selection == selection else { return }
      await composition.refresh(route: .usage, query: SettingsProfileQuery())
    }
    .overlay(alignment: .bottom) {
      if usage != nil, case .failed(let failure) = usageState {
        SettingsRefreshFailureBanner(failure: failure, retry: refresh)
          .padding()
      }
    }
    .toolbar {
      if (usage?.snapshots.count ?? 0) > 1 {
        PoracodeTrailingBottomBarItem {
          Button(
            editMode.isEditing ? SettingsUIStrings.done : SettingsUIStrings.edit,
            systemImage: editMode.isEditing ? "checkmark" : "arrow.up.arrow.down"
          ) {
            withAnimation {
              editMode = editMode.isEditing ? .inactive : .active
            }
          }
          .accessibilityIdentifier("native-e2e.usage.reorder")
        }
      }
    }
    .onChange(of: legacyDocument, initial: true) { _, document in
      if let document,
        let migrated = SettingsUsageDisplayPreferences.migrated(currentDisplayData, from: document.usage)
      {
        storedDisplay = migrated
      }
    }
    .onChange(of: selection?.lease) { _, _ in
      editMode = .inactive
      expandedSidebarProvider = nil
    }
  }

  @ViewBuilder
  private func quotaRows(_ usage: SettingsProviderUsage) -> some View {
    if usage.fromCache {
      Label(SettingsUIStrings.cached, systemImage: "clock.arrow.circlepath")
        .foregroundStyle(.secondary)
    }
    if usage.snapshots.isEmpty {
      Text(SettingsUIStrings.noProvidersTracked)
        .foregroundStyle(.secondary)
    }
    let snapshots = SettingsUsagePresentation.ordered(
      usage.snapshots, providerOrder: display.order
    )
    let latestFetchedAt = snapshots.lazy.map(\.fetchedAt).max()
    ForEach(snapshots, id: \.providerId) { snapshot in
      SettingsUsageProviderSection(
        snapshot: snapshot,
        displayMode: display.usageDisplayMode,
        showsEstimatedCost: display.showEstimatedCost,
        latestFetchedAt: latestFetchedAt,
        isExpanded: Binding(
          get: { expandedSidebarProvider == snapshot.providerId || !display.isCollapsed(snapshot.providerId) },
          set: { expanded in
            if expandedSidebarProvider == snapshot.providerId { expandedSidebarProvider = nil }
            updateDisplay { $0.setCollapsed(!expanded, providerID: snapshot.providerId) }
          }
        )
      )
      .id(snapshot.providerId)
    }
    .onMove { offsets, destination in
      var visible = snapshots.map { SettingsUsagePresentation.providerGroupID($0.providerId) }
      visible.move(fromOffsets: offsets, toOffset: destination)
      let visibleSet = Set(visible)
      updateDisplay {
        $0.order = visible + $0.order.filter { !visibleSet.contains($0) }
      }
    }
    if let fetchedAt = latestFetchedAt, fetchedAt > 0 {
      let date = Date(timeIntervalSince1970: TimeInterval(fetchedAt) / 1_000)
      Text(SettingsUIStrings.updatedAgo(SettingsUsageRelative.format(date)))
        .font(.footnote)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
    }
  }

  private var displayModeBinding: Binding<SettingsUsageDisplayMode> {
    Binding(
      get: { display.usageDisplayMode },
      set: { value in updateDisplay { $0.usageDisplayMode = value } }
    )
  }

  private var estimatedCostBinding: Binding<Bool> {
    Binding(
      get: { display.showEstimatedCost },
      set: { value in updateDisplay { $0.showEstimatedCost = value } }
    )
  }

  private func updateDisplay(_ change: (inout SettingsUsageDisplayPreferences) -> Void) {
    var updated = SettingsUsageDisplayPreferences.decoded(currentDisplayData) ?? .init()
    if let legacy = legacyDocument?.usage {
      updated = updated.seeding(from: legacy)
    }
    change(&updated)
    if let encoded = try? JSONEncoder().encode(updated) {
      storedDisplay = encoded
    }
  }

  private var currentDisplayData: Data {
    UserDefaults.standard.data(forKey: SettingsUsageDisplayPreferences.storageKey) ?? Data()
  }
}

/// One provider card, mirroring the mobile web usage cards: provider header
/// with plan and status, collapsed WindowChips, per-window bars, credits, and
/// the UsageCostLine footer.
struct SettingsUsageProviderSection: View {
  let snapshot: SettingsUsageSnapshot
  var displayMode: SettingsUsageDisplayMode = .used
  let showsEstimatedCost: Bool
  var latestFetchedAt: Int64? = nil
  @Binding var isExpanded: Bool

  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    DisclosureGroup(isExpanded: $isExpanded) {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(snapshot.windows, id: \.id) { window in
          SettingsUsageWindowMeter(window: window)
        }
        if let credits = snapshot.credits {
          HStack {
            Text(credits.label ?? SettingsUIStrings.credits)
            Spacer()
            if credits.unlimited == true {
              Text(SettingsUIStrings.unlimited)
            } else {
              Text(SettingsUsagePresentation.quantity(credits.balance, suffix: credits.currency))
                .monospacedDigit()
            }
          }
          .font(.footnote)
        }
        if let meta = metaLine {
          UsageCostLine(text: meta)
        }
        if let staleDate = staleUpdatedDate {
          Text(SettingsUIStrings.updatedAgo(SettingsUsageRelative.format(staleDate)))
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
      }
      .padding(.vertical, 2)
    } label: {
      VStack(alignment: .leading, spacing: 6) {
        HStack(alignment: .firstTextBaseline) {
          HStack(spacing: 8) {
            HomeProviderIcon(kind: SettingsUsagePresentation.providerGroupID(snapshot.providerId))
              .frame(width: 16, height: 16)
              .foregroundStyle(.secondary)
              .opacity(0.78)
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
              Text(SettingsUsagePresentation.providerLabel(SettingsUsagePresentation.providerGroupID(snapshot.providerId)))
                .font(.body.weight(.medium))
              if let account = snapshot.authenticatedAs {
                Text(account)
                  .font(.caption)
                  .foregroundStyle(.secondary)
              }
            }
          }
          Spacer()
          VStack(alignment: .trailing, spacing: 2) {
            Text(snapshot.plan ?? statusLabel(snapshot.status))
            if snapshot.plan != nil, snapshot.status != .ok {
              Text(statusLabel(snapshot.status))
            }
          }
          .font(.caption)
          .foregroundStyle(.secondary)
        }
        if !isExpanded, hasCollapsedChips {
          UsageWindowChips(
            windows: snapshot.windows,
            credits: snapshot.credits,
            displayMode: displayMode,
            colorScheme: colorScheme
          )
        }
      }
    }
    .disclosureGroupStyle(SettingsUsageDisclosureStyle())
  }

  private var hasCollapsedChips: Bool {
    !snapshot.windows.isEmpty || snapshot.credits != nil
  }

  private var metaLine: String? {
    SettingsUsagePresentation.metaLine(
      snapshot,
      showsEstimatedCost: showsEstimatedCost
    )
  }

  private var staleUpdatedDate: Date? {
    SettingsUsagePresentation.staleUpdatedDate(for: snapshot, latestFetchedAt: latestFetchedAt)
  }

  private func statusLabel(_ status: SettingsUsageStatus) -> String {
    SettingsUsagePresentation.statusLabel(status)
  }
}

private struct UsageWindowChips: View {
  let windows: [SettingsUsageWindow]
  let credits: SettingsUsageCredits?
  let displayMode: SettingsUsageDisplayMode
  let colorScheme: ColorScheme

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(windows, id: \.id) { window in
          let tone = SettingsUsagePresentation.tone(for: window.usedPercent)
          HStack(spacing: 5) {
            Circle()
              .fill(tone.color(in: colorScheme))
              .frame(width: 6, height: 6)
            Text(window.label)
              .foregroundStyle(.secondary)
            Text(SettingsUsagePresentation.windowValue(window, displayMode: displayMode))
              .foregroundStyle(.primary)
              .monospacedDigit()
          }
          .font(.caption2)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(Color.primary.opacity(0.06), in: Capsule())
        }
        if let credits {
          HStack(spacing: 5) {
            Circle()
              .fill(Color.secondary)
              .frame(width: 6, height: 6)
            Text(credits.label ?? SettingsUIStrings.credits)
              .foregroundStyle(.secondary)
            Text(
              credits.unlimited == true
                ? SettingsUIStrings.unlimited
                : SettingsUsagePresentation.quantity(credits.balance, suffix: credits.currency)
            )
            .foregroundStyle(.primary)
            .monospacedDigit()
          }
          .font(.caption2)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(Color.primary.opacity(0.06), in: Capsule())
        }
      }
    }
  }
}

private struct UsageCostLine: View {
  let text: String

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: "chart.line.uptrend.xyaxis")
        .font(.caption2)
        .foregroundStyle(.tertiary)
        .accessibilityHidden(true)
      Text(text)
        .font(.caption)
        .foregroundStyle(.secondary)
        .monospacedDigit()
    }
    .padding(.top, 2)
    .accessibilityElement(children: .combine)
  }
}

private struct SettingsUsageDisclosureStyle: DisclosureGroupStyle {
  func makeBody(configuration: Configuration) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        withAnimation(.easeInOut(duration: 0.2)) {
          configuration.isExpanded.toggle()
        }
      } label: {
        HStack(spacing: 8) {
          configuration.label
          Image(systemName: "chevron.down")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .rotationEffect(.degrees(configuration.isExpanded ? 0 : -90))
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if configuration.isExpanded {
        configuration.content
      }
    }
  }
}
