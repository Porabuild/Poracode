import SwiftUI

/// The native profile summary mirrors the PWA's information hierarchy while keeping
/// the controls idiomatic to iOS: menus for scope filters, a segmented range picker,
/// and a vertically scrolling usage dashboard.
struct SettingsProfileDashboard: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodeTheme) private var theme

  let information: SettingsProfileInformation
  let identity: SettingsProfileIdentity
  @Binding var query: SettingsProfileQuery
  let canEdit: Bool
  let edit: () -> Void
  let refresh: () -> Void

  @State private var selectedTab: SettingsProfileDashboardTab = .activity
  @State private var selectedMetric: SettingsProfileHeatmapMetric?

  var body: some View {
    ScrollView {
      LazyVStack(spacing: 28) {
        profileHeader
        tabPicker
        if selectedTab == .activity {
          rangeAndStats
          activity
          SettingsProfileDetails(
            information: information,
            metric: activeMetric,
            window: query.window,
            selectedAccount: query.provider
          )
        } else {
          ProfileCostsSection(information: information, window: $query.window)
        }
      }
      .padding(.horizontal, 12)
      .padding(.top, 24)
      .padding(.bottom, 32)
      .poracodeReadableWidth(760)
    }
    .background(theme.variant(for: colorScheme).background)
    .refreshable { refresh() }
  }

  private var tabPicker: some View {
    Picker(SettingsUIStrings.profileTitle, selection: $selectedTab) {
      Text(SettingsUIStrings.activityTitle).tag(SettingsProfileDashboardTab.activity)
      Text(SettingsUIStrings.costsTitle).tag(SettingsProfileDashboardTab.costs)
    }
    .pickerStyle(.segmented)
    .controlSize(.small)
    .frame(maxWidth: 260)
    .accessibilityIdentifier("native-e2e.settings.profile.tabs")
  }

  private var activeMetric: SettingsProfileHeatmapMetric {
    if selectedMetric == .tokens, !information.tokens.available { return .prompts }
    return selectedMetric ?? (information.tokens.available ? .tokens : .prompts)
  }

  private var profileHeader: some View {
    VStack(spacing: 12) {
      Text(ProfilePresentation.initials(identity.name))
        .font(.system(size: 25, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 80, height: 80)
        .background(ProfilePresentation.avatarColor(identity.avatarColor), in: Circle())
        .shadow(color: .black.opacity(0.08), radius: 2, y: 1)

      VStack(spacing: 3) {
        Text(identity.name)
          .font(.title2.weight(.semibold))
          .foregroundStyle(.primary)
        HStack(spacing: 4) {
          Text("@\(identity.handle)  -  \(identity.plan ?? SettingsUIStrings.localPlan)")
            .font(.subheadline)
            .foregroundStyle(.secondary)
          if canEdit {
            Button(action: edit) {
              Image(systemName: "pencil")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(SettingsUIStrings.edit)
          }
        }
      }

      HStack(spacing: 16) {
        deviceMenu
        if information.core.availableAccounts.count > 1 { accountMenu }
      }
      .font(.subheadline)
      .foregroundStyle(.primary)
      .padding(.top, 8)
    }
    .frame(maxWidth: .infinity)
    .multilineTextAlignment(.center)
  }

  private var deviceMenu: some View {
    Menu {
      Button {
        selectDevice(nil)
      } label: {
        menuActionLabel(SettingsUIStrings.allDevices, systemImage: "globe")
      }
      .buttonStyle(.plain)
      .tint(.secondary)
      ForEach(information.devices.devices, id: \.id) { device in
        Button {
          selectDevice(device)
        } label: {
          menuActionLabel(
            device.label,
            systemImage: ProfilePresentation.deviceSymbol(device.platform)
          )
        }
        .buttonStyle(.plain)
        .tint(.secondary)
      }
    } label: {
      HStack(spacing: 5) {
        deviceSelectorIcon
        Text(selectedDeviceLabel)
          .foregroundStyle(.primary)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
          .layoutPriority(1)
        Image(systemName: "chevron.down")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(.secondary)
          .fixedSize()
      }
      .frame(minWidth: 44, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(SettingsUIStrings.scope)
  }

  private var deviceSelectorIcon: some View {
    ZStack {
      deviceSelectorSymbol("globe")
      deviceSelectorSymbol("laptopcomputer")
      deviceSelectorSymbol("desktopcomputer")
      deviceSelectorSymbol("iphone")
    }
    .foregroundStyle(.secondary)
    .frame(width: 18, height: 18)
    .transaction { $0.disablesAnimations = true }
    .accessibilityHidden(true)
  }

  private func deviceSelectorSymbol(_ symbol: String) -> some View {
    Image(systemName: symbol)
      .opacity(selectedDeviceSymbol == symbol ? 1 : 0)
  }

  private func selectDevice(_ device: SettingsProfileDevice?) {
    var updatedQuery = query
    updatedQuery.scope = device == nil ? .all : .device
    updatedQuery.deviceID = device?.id

    var transaction = Transaction(animation: nil)
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      query = updatedQuery
    }
  }

  private var accountMenu: some View {
    Menu {
      Button {
        query.provider = nil
      } label: {
        menuActionLabel(
          SettingsUIStrings.allAccounts,
          systemImage: "line.3.horizontal.decrease"
        )
      }
      .buttonStyle(.plain)
      .tint(.secondary)
      ForEach(information.core.availableAccounts, id: \.key) { account in
        Button {
          query.provider = account.key
        } label: {
          Text(account.label)
            .foregroundStyle(.primary)
        }
        .buttonStyle(.plain)
      }
    } label: {
      HStack(spacing: 5) {
        Image(systemName: "line.3.horizontal.decrease")
          .foregroundStyle(.secondary)
          .frame(width: 18)
          .fixedSize(horizontal: true, vertical: false)
        Text(selectedAccountLabel)
          .foregroundStyle(.primary)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
          .layoutPriority(1)
        Image(systemName: "chevron.down")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(.secondary)
          .fixedSize()
      }
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(SettingsUIStrings.account)
  }

  private func menuActionLabel(_ title: String, systemImage: String) -> some View {
    Label {
      Text(title)
        .foregroundStyle(.primary)
    } icon: {
      Image(systemName: systemImage)
        .foregroundStyle(.secondary)
    }
  }

  private var selectedDevice: SettingsProfileDevice? {
    let id = query.deviceID ?? information.devices.currentDeviceId
    return information.devices.devices.first { $0.id == id }
  }

  private var selectedDeviceLabel: String {
    query.scope == .all
      ? SettingsUIStrings.allDevices
      : (selectedDevice?.label ?? information.core.device.label)
  }

  private var selectedDeviceSymbol: String {
    query.scope == .all
      ? "globe"
      : ProfilePresentation.deviceSymbol(
        selectedDevice?.platform ?? information.core.device.platform)
  }

  private var selectedAccountLabel: String {
    guard let key = query.provider else { return SettingsUIStrings.allAccounts }
    return information.core.availableAccounts.first { $0.key == key }?.label
      ?? SettingsUIStrings.allAccounts
  }

  private var rangeAndStats: some View {
    VStack(spacing: 12) {
      Picker(SettingsUIStrings.period, selection: $query.window) {
        Text(SettingsUIStrings.sevenDaysShort).tag(SettingsProfileWindow.sevenDays)
        Text(SettingsUIStrings.thirtyDaysShort).tag(SettingsProfileWindow.thirtyDays)
        Text(SettingsUIStrings.allShort).tag(SettingsProfileWindow.all)
      }
      .pickerStyle(.segmented)
      .controlSize(.small)
      .frame(maxWidth: 260)

      ProfileStatGrid(information: information, window: query.window)

      if !information.tokens.unavailableProviders.isEmpty {
        Text(
          SettingsUIStrings.tokenUsageUnavailable(
            information.tokens.unavailableProviders
              .map(ProfilePresentation.providerLabel)
              .joined(separator: ", ")
          )
        )
        .font(.caption2)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
      }
    }
  }

  private var activity: some View {
    VStack(spacing: 12) {
      HStack {
        Text(SettingsUIStrings.activityTitle)
          .font(.subheadline.weight(.semibold))
        Spacer()
        Picker(
          SettingsUIStrings.activityTitle,
          selection: Binding(
            get: { activeMetric },
            set: { selectedMetric = $0 }
          )
        ) {
          Text(SettingsUIStrings.totalPrompts).tag(SettingsProfileHeatmapMetric.prompts)
          Text(SettingsUIStrings.tokensTitle)
            .tag(SettingsProfileHeatmapMetric.tokens)
            .disabled(!information.tokens.available)
        }
        .pickerStyle(.segmented)
        .controlSize(.small)
        .fixedSize(horizontal: true, vertical: false)
      }

      ProfileActivityHeatmap(
        heatmap: activeMetric == .tokens
          ? information.tokens.tokenHeatmap
          : information.core.promptHeatmap
      )
    }
  }
}

private enum SettingsProfileDashboardTab: String, CaseIterable, Hashable {
  case activity
  case costs
}

private struct ProfileCostsSection: View {
  let information: SettingsProfileInformation
  @Binding var window: SettingsProfileWindow

  private var recent: SettingsProfileRecentTokenActivity? { information.tokens.recent }

  private var activePeriod: SettingsProfileTokenPeriodSnapshot? {
    guard let recent else { return nil }
    switch window {
    case .sevenDays: return recent.last7d
    case .thirtyDays, .all: return recent.last30d
    }
  }

  private var providerCosts: [SettingsProfileTokenProvider] {
    let source = activePeriod?.providers.isEmpty == false
      ? (activePeriod?.providers ?? [])
      : information.tokens.providers
    return source
      .filter { ($0.estimatedCostUsd ?? 0) > 0 }
      .sorted { ($0.estimatedCostUsd ?? 0) > ($1.estimatedCostUsd ?? 0) }
  }

  private var accountCosts: [SettingsProfileTokenProvider] {
    information.tokens.accounts
      .filter { ($0.estimatedCostUsd ?? 0) > 0 }
      .sorted { ($0.estimatedCostUsd ?? 0) > ($1.estimatedCostUsd ?? 0) }
  }

  private var totalEstimatedUsd: Double {
    if let period = activePeriod, window != .all, period.estimatedUsd > 0 {
      return period.estimatedUsd
    }
    let fromProviders = information.tokens.providers.compactMap(\.estimatedCostUsd).reduce(0, +)
    if fromProviders > 0 { return fromProviders }
    return activePeriod?.estimatedUsd ?? 0
  }

  private var observedBilling: [SettingsProfileMoney] {
    let items = activePeriod?.observed ?? []
    var totals: [String: Double] = [:]
    var order: [String] = []
    for money in items where money.amount > 0 {
      if totals[money.currency] == nil { order.append(money.currency) }
      totals[money.currency, default: 0] += money.amount
    }
    return order.compactMap { currency in
      totals[currency].map { SettingsProfileMoney(amount: $0, currency: currency) }
    }
  }

  private var hasCostData: Bool {
    totalEstimatedUsd > 0 || !observedBilling.isEmpty || !providerCosts.isEmpty
      || !accountCosts.isEmpty || (recent?.today.estimatedUsd ?? 0) > 0
  }

  var body: some View {
    VStack(spacing: 24) {
      Picker(SettingsUIStrings.period, selection: $window) {
        Text(SettingsUIStrings.sevenDaysShort).tag(SettingsProfileWindow.sevenDays)
        Text(SettingsUIStrings.thirtyDaysShort).tag(SettingsProfileWindow.thirtyDays)
        Text(SettingsUIStrings.allShort).tag(SettingsProfileWindow.all)
      }
      .pickerStyle(.segmented)
      .controlSize(.small)
      .frame(maxWidth: 260)

      if !hasCostData {
        ContentUnavailableView(
          SettingsUIStrings.costsEmptyTitle,
          systemImage: "dollarsign.circle",
          description: Text(SettingsUIStrings.costsEmptyDescription)
        )
        .padding(.vertical, 16)
      } else {
        summaryRows
        if !observedBilling.isEmpty {
          observedBillingSection
        }
        if !providerCosts.isEmpty {
          costBreakdownSection(title: SettingsUIStrings.costByProvider, items: providerCosts)
        }
        if accountCosts.count > 1 {
          costBreakdownSection(title: SettingsUIStrings.costByAccount, items: accountCosts)
        }
        if let period = activePeriod,
          period.inputTokens + period.outputTokens + period.cacheReadTokens + period.cacheWriteTokens > 0
        {
          tokenBreakdownSection(period)
        }
      }
    }
  }

  private var summaryRows: some View {
    VStack(alignment: .leading, spacing: 0) {
      ProfileSectionHeading(SettingsUIStrings.estimatedCost)
      costRow(label: periodLabel, value: formatUsd(totalEstimatedUsd))
      if let recent {
        Divider()
        costRow(label: SettingsUIStrings.todayLabel, value: formatUsd(recent.today.estimatedUsd))
        Divider()
        costRow(label: SettingsUIStrings.yesterdayLabel, value: formatUsd(recent.yesterday.estimatedUsd))
        Divider()
        costRow(label: SettingsUIStrings.lastSevenDaysLabel, value: formatUsd(recent.last7d.estimatedUsd))
        Divider()
        costRow(label: SettingsUIStrings.lastThirtyDaysLabel, value: formatUsd(recent.last30d.estimatedUsd))
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var observedBillingSection: some View {
    VStack(alignment: .leading, spacing: 0) {
      ProfileSectionHeading(SettingsUIStrings.observedSpend)
      ForEach(Array(observedBilling.enumerated()), id: \.offset) { index, money in
        costRow(label: money.currency, value: formatMoney(money.amount, currency: money.currency))
        if index < observedBilling.count - 1 { Divider() }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func costBreakdownSection(
    title: String,
    items: [SettingsProfileTokenProvider]
  ) -> some View {
    let maxCost = items.compactMap(\.estimatedCostUsd).max() ?? 1
    return VStack(alignment: .leading, spacing: 10) {
      ProfileSectionHeading(title)
      ForEach(items, id: \.provider) { item in
        let cost = item.estimatedCostUsd ?? 0
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(item.label)
              .font(.subheadline)
              .lineLimit(1)
            Spacer(minLength: 8)
            Text(formatUsd(cost))
              .font(.subheadline.weight(.medium).monospacedDigit())
          }
          GeometryReader { geometry in
            ZStack(alignment: .leading) {
              Capsule().fill(Color.primary.opacity(0.08))
              Capsule()
                .fill(Color.primary.opacity(0.65))
                .frame(width: max(4, geometry.size.width * min(1, cost / max(0.0001, maxCost))))
            }
          }
          .frame(height: 5)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func tokenBreakdownSection(_ period: SettingsProfileTokenPeriodSnapshot) -> some View {
    let rows: [(String, Int64)] = [
      (SettingsUIStrings.inputTokens, period.inputTokens),
      (SettingsUIStrings.outputTokens, period.outputTokens),
      (SettingsUIStrings.cacheReadTokens, period.cacheReadTokens),
      (SettingsUIStrings.cacheWriteTokens, period.cacheWriteTokens),
    ].filter { $0.1 > 0 }
    return VStack(alignment: .leading, spacing: 0) {
      ProfileSectionHeading(SettingsUIStrings.tokenBreakdown)
      ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
        costRow(label: row.0, value: ProfilePresentation.compact(row.1))
        if index < rows.count - 1 { Divider() }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func costRow(label: String, value: String) -> some View {
    HStack(spacing: 16) {
      Text(label).foregroundStyle(.secondary)
      Spacer(minLength: 8)
      Text(value)
        .fontWeight(.medium)
        .monospacedDigit()
    }
    .font(.subheadline)
    .padding(.vertical, 9)
    .accessibilityElement(children: .combine)
  }

  private var periodLabel: String {
    switch window {
    case .sevenDays: SettingsUIStrings.sevenDays
    case .thirtyDays: SettingsUIStrings.thirtyDays
    case .all: SettingsUIStrings.allTime
    }
  }

  private func formatUsd(_ amount: Double) -> String {
    formatMoney(amount, currency: "USD")
  }

  private func formatMoney(_ amount: Double, currency: String) -> String {
    amount.formatted(.currency(code: currency).precision(.fractionLength(2)))
  }
}
