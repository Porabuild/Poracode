import SwiftUI
import UIKit

private enum DeviceSettingsSplitItem: Hashable {
  case destination(DeviceSettingsDestination)
  case desktop
  case diagnostics
  case search(SettingsSearchDestination)
}

/// Native settings index matching the compact PWA's device/desktop split.
/// Device-owned controls stay local; host-owned settings live under Desktop Settings.
struct DeviceSettingsView: View {
  @Environment(\.openURL) private var openURL

  @Bindable var session: AppSession
  let selection: SettingsHostSelection?
  let gateway: any SettingsSessionGateway
  var usesSplitNavigation = false
  var onDismiss: (() -> Void)? = nil

  @State private var settingsQuery = ""
  @State private var selectedItem: DeviceSettingsSplitItem? = .destination(.general)
  @State private var selectedSearchField: SettingsSearchField?
  @AppStorage(GitHubPullRequestCreationMode.storageKey) private var createPRMode =
    GitHubPullRequestCreationMode.dialog.rawValue

  private static let deviceLocalDestinations: [DeviceSettingsDestination] = [
    .workspaces, .general, .shortcuts, .appearance, .audio, .notifications, .terminal,
  ]

  var body: some View {
    if usesSplitNavigation {
      NavigationSplitView {
        List(selection: $selectedItem) {
          listBody(split: true)
        }
        .listStyle(.sidebar)
        .navigationTitle(SettingsUIStrings.title)
        .searchable(
          text: $settingsQuery,
          placement: .navigationBarDrawer(displayMode: .always),
          prompt: SettingsUIStrings.search
        )
      } detail: {
        let currentItem = selectedItem ?? .destination(.general)
        NavigationStack {
          splitDetail(for: currentItem)
            .environment(\.settingsSearchField, selectedSearchField)
            .toolbar { dismissToolbar }
        }
        .id(currentItem)
      }
      .navigationSplitViewStyle(.balanced)
      .onChange(of: selectedItem) { _, _ in
        if !NativeSettingsSearch.isActive(settingsQuery) {
          selectedSearchField = nil
        }
      }
    } else {
      List {
        listBody(split: false)
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(740)
      .navigationTitle(SettingsUIStrings.title)
      .navigationBarTitleDisplayMode(.inline)
      .searchable(
        text: $settingsQuery,
        placement: .navigationBarDrawer(displayMode: .always),
        prompt: SettingsUIStrings.search
      )
    }
  }

  @ToolbarContentBuilder
  private var dismissToolbar: some ToolbarContent {
    if let onDismiss {
      ToolbarItem(placement: .topBarTrailing) {
        Button(SettingsUIStrings.done, systemImage: "checkmark", action: onDismiss)
          .accessibilityIdentifier("native-e2e.settings.close")
      }
    }
  }

  @ViewBuilder
  private func listBody(split: Bool) -> some View {
    if NativeSettingsSearch.isActive(settingsQuery) {
      SettingsSearchResults(
        session: session,
        selection: selection,
        gateway: gateway,
        query: settingsQuery,
        onSelect: split ? { selectSearchHit($0) } : nil
      ) {
        createPRPicker
      }
    } else {
      sections(split: split)
    }
  }

  @ViewBuilder
  private func sections(split: Bool) -> some View {
    Section {
      ForEach(Self.deviceLocalDestinations, id: \.self) { destination in
        deviceRow(destination, split: split)
      }
      createPRPicker
    } header: {
      Text(SettingsUIStrings.personalSection)
    } footer: {
      Text(SettingsUIStrings.deviceSettingsSummary)
    }

    Section {
      deviceRow(.connections, split: split)
      if split {
        NavigationLink(value: DeviceSettingsSplitItem.desktop) {
          DeviceSettingsLabel(
            title: SettingsUIStrings.desktopSettingsTitle,
            description: SettingsUIStrings.desktopSettingsDescription,
            systemImage: "desktopcomputer"
          )
        }
        .disabled(selection == nil)
        .accessibilityIdentifier("native-e2e.settings.desktop")
      } else {
        NavigationLink {
          SettingsHostView(
            session: session,
            selection: selection,
            gateway: gateway,
            usesStackNavigation: true
          )
        } label: {
          DeviceSettingsLabel(
            title: SettingsUIStrings.desktopSettingsTitle,
            description: SettingsUIStrings.desktopSettingsDescription,
            systemImage: "desktopcomputer"
          )
        }
        .disabled(selection == nil)
        .accessibilityIdentifier("native-e2e.settings.desktop")
      }
    } header: {
      Text(HomeStrings.connections)
    } footer: {
      Text(SettingsUIStrings.desktopSettingsSummary)
    }

    Section {
      deviceRow(.changelog, split: split)
      if split {
        NavigationLink(value: DeviceSettingsSplitItem.diagnostics) {
          DeviceSettingsLabel(
            title: SettingsUIStrings.diagnosticsTitle,
            systemImage: "stethoscope"
          )
        }
        .accessibilityIdentifier("native-e2e.settings.diagnostics")
      } else {
        NavigationLink {
          CrashDiagnosticsSettingsView()
        } label: {
          DeviceSettingsLabel(
            title: SettingsUIStrings.diagnosticsTitle,
            systemImage: "stethoscope"
          )
        }
        .accessibilityIdentifier("native-e2e.settings.diagnostics")
      }
      externalLink(
        SettingsUIStrings.privacyPolicy,
        systemImage: "hand.raised",
        urlString: "https://poracode.com/privacy"
      )
      externalLink(
        SettingsUIStrings.support,
        systemImage: "questionmark.circle",
        urlString: "https://poracode.com/support"
      )
    }
  }

  @ViewBuilder
  private func deviceRow(_ destination: DeviceSettingsDestination, split: Bool) -> some View {
    if split {
      NavigationLink(value: DeviceSettingsSplitItem.destination(destination)) {
        DeviceSettingsLabel(
          title: destination.title,
          description: destination.description,
          systemImage: destination.systemImage
        )
      }
      .disabled(destination.requiresSelectedHost && session.currentSettingsHostSelection == nil)
      .accessibilityIdentifier("native-e2e.settings.\(destination.rawValue)")
    } else {
      DeviceSettingsDestinationLink(session: session, destination: destination)
    }
  }

  @ViewBuilder
  private func splitDetail(for item: DeviceSettingsSplitItem) -> some View {
    switch item {
    case .destination(let destination):
      DeviceSettingsDestinationView(session: session, destination: destination)
    case .desktop:
      SettingsHostView(
        session: session,
        selection: selection,
        gateway: gateway,
        usesStackNavigation: true
      )
    case .diagnostics:
      CrashDiagnosticsSettingsView()
    case .search(let route):
      SettingsSearchDestinationView(
        session: session,
        selection: selection,
        gateway: gateway,
        route: route
      )
    }
  }

  private func selectSearchHit(_ hit: SettingsSearchHit) {
    selectedSearchField = hit.id.field
    switch hit.id.destination {
    case .device(let page): selectedItem = .destination(page)
    case .desktop: selectedItem = .desktop
    case .diagnostics: selectedItem = .diagnostics
    case .createPRAction: break
    default: selectedItem = .search(hit.id.destination)
    }
  }

  private var createPRPicker: some View {
    Picker(SettingsUIStrings.defaultCreatePRAction, selection: $createPRMode) {
      Text(SettingsUIStrings.openDialog).tag(GitHubPullRequestCreationMode.dialog.rawValue)
      Text(SettingsUIStrings.autoGenerate).tag(GitHubPullRequestCreationMode.auto.rawValue)
    }
    .accessibilityIdentifier("native-e2e.settings.git.create-pr-mode")
  }

  private func externalLink(
    _ title: String,
    systemImage: String,
    urlString: String
  ) -> some View {
    Button {
      guard let url = URL(string: urlString) else { return }
      openURL(url)
    } label: {
      HStack(spacing: 12) {
        Image(systemName: systemImage)
          .foregroundStyle(.secondary)
        Text(title)
          .foregroundStyle(.primary)
        Spacer(minLength: 8)
        Image(systemName: "arrow.up.right")
          .font(.caption)
          .foregroundStyle(.tertiary)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
