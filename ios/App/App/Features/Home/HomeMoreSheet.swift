import SwiftUI

/// Unified mobile "More" surface. The destination list mirrors the mobile web
/// sheet while honoring the same local shortcut order and visibility preferences,
/// plus the native Terminal and Refresh entries.
/// Pairing lifecycle lives in Connections — there is no single-connection
/// Disconnect action because the app keeps multiple desktops connected.
struct HomeMoreSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.homeWorkspace) private var workspace
  @Environment(\.homeWorkspaceSelection) private var workspaceSelection
  @AppStorage(HomeShortcutPreferences.storageKey) private var shortcutStorageValue =
    HomeShortcutPreferences.defaultStorageValue
  @Bindable var session: AppSession
  @Binding var isRefreshing: Bool

  var body: some View {
    let preferences = shortcutPreferences
    let visibleShortcuts = Set(preferences.visible)
    NavigationStack {
      List {
        Section {
          if let workspaceSelection {
            Picker(HomeStrings.workspace, selection: Binding(
              get: { workspace.preferences.activeID(stored: workspaceSelection.wrappedValue) ?? "" },
              set: { workspaceSelection.wrappedValue = $0 }
            )) {
              ForEach(workspace.preferences.workspaces) { item in Text(item.name).tag(item.id) }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("native-e2e.more.workspace")
          }
          if !visibleShortcuts.contains(.settings(.profile)) {
            NavigationLink {
              DeviceSettingsDestinationView(session: session, destination: .profile)
            } label: {
              PoracodeActionLabel(SettingsUIStrings.profileTitle, systemImage: "person.crop.circle")
            }
          }
          if !visibleShortcuts.contains(.settings(.usage)) {
            NavigationLink {
              DeviceSettingsDestinationView(session: session, destination: .usage)
            } label: {
              PoracodeActionLabel(SettingsUIStrings.usageTitle, systemImage: "chart.bar.xaxis")
            }
          }
          if !visibleShortcuts.contains(.settings(.connections)) {
            NavigationLink {
              DeviceSettingsDestinationView(session: session, destination: .connections)
            } label: {
              PoracodeActionLabel(HomeStrings.connections, systemImage: "server.rack")
            }
            .accessibilityIdentifier("native-e2e.more.connections")
          }
          NavigationLink {
            HomeProjectsView(session: session)
          } label: {
            PoracodeActionLabel(ProjectManagementStrings.title, systemImage: "folder")
          }
          .disabled(session.homeProjectOptions.isEmpty)
          .accessibilityIdentifier("native-e2e.more.projects")
          if let lease = session.currentPortForwardingAccess?.lease {
            NavigationLink {
              PortForwardingSessionView(
                session: session,
                lease: lease,
                embeddedInNavigationStack: true
              )
            } label: {
              PoracodeActionLabel(PortForwardingStrings.title, systemImage: "powerplug")
            }
          }
          NavigationLink {
            ProjectNotesPageView(session: session)
          } label: {
            PoracodeActionLabel(ProjectManagementStrings.notes, systemImage: "note.text")
          }
          ForEach(preferences.moreEntries) { shortcut in
            shortcutDestination(shortcut)
              .accessibilityIdentifier("native-e2e.more.shortcut.\(shortcut.rawValue)")
          }
          NavigationLink {
            HomeTerminalProjectsView(session: session)
          } label: {
            PoracodeActionLabel(TerminalStrings.title, systemImage: "terminal")
          }
          .accessibilityIdentifier("native-e2e.more.terminal")
          NavigationLink {
            BrowserMirrorSessionView(session: session, embeddedInNavigationStack: true)
          } label: {
            PoracodeActionLabel(BrowserMirrorStrings.title, systemImage: "globe")
          }
          .disabled(session.currentBrowserMirrorAccess == nil)
          .accessibilityIdentifier("native-e2e.more.browser-mirror")
          NavigationLink {
            SettingsMoreIndexView(session: session)
          } label: {
            PoracodeActionLabel(SettingsUIStrings.title, systemImage: "slider.horizontal.3")
          }
          .accessibilityIdentifier("native-e2e.more.settings")
        }

        Section {
          Button {
            guard !isRefreshing else { return }
            isRefreshing = true
            dismiss()
            Task {
              defer { isRefreshing = false }
              await session.refreshUnifiedThreadList()
            }
          } label: {
            PoracodeActionLabel(HomeStrings.refresh, systemImage: "arrow.clockwise")
          }
          .disabled(isRefreshing)
          .buttonStyle(.plain)
        }
      }
      .accessibilityIdentifier("native-e2e.more.list")
      .poracodeDrawerListStyle()
      .poracodeReadableListMargins(680)
      .navigationTitle(HomeStrings.more)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button(SettingsUIStrings.done) { dismiss() }
            .accessibilityIdentifier("native-e2e.more.close")
        }
      }
    }
    .tint(Color.primary)
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
  }

  private var shortcutPreferences: HomeShortcutPreferences {
    HomeShortcutPreferences(storageValue: shortcutStorageValue)
  }

  @ViewBuilder
  private func shortcutDestination(_ shortcut: HomeShortcutID) -> some View {
    switch shortcut {
    case .pullRequests:
      NavigationLink {
        PullRequestsPageView(session: session)
      } label: {
        PoracodeActionLabel(shortcut.title, systemImage: shortcut.systemImage)
      }
    case .githubActions:
      NavigationLink {
        GitHubActionsProjectsView(session: session)
      } label: {
        PoracodeActionLabel(shortcut.title, systemImage: shortcut.systemImage)
      }
    case .schedules:
      NavigationLink {
        RemoteIntegrationsSessionView(
          session: session,
          initialRoute: .schedules,
          embeddedInNavigationStack: true
        )
      } label: {
        PoracodeActionLabel(shortcut.title, systemImage: shortcut.systemImage)
      }
    case .settings(let destination):
      NavigationLink {
        DeviceSettingsDestinationView(session: session, destination: destination)
      } label: {
        PoracodeActionLabel(shortcut.title, systemImage: shortcut.systemImage)
      }
      .disabled(destination.requiresSelectedHost && session.currentSettingsHostSelection == nil)
    }
  }
}

struct HomeTerminalProjectsView: View {
  @Environment(\.homeWorkspace) private var workspace
  @Bindable var session: AppSession

  var body: some View {
    Group {
      if options.isEmpty {
        ContentUnavailableView(
          ProjectManagementStrings.noProjects,
          systemImage: "terminal"
        )
      } else {
        List(options) { option in
          NavigationLink {
            HomeTerminalProjectDestination(session: session, option: option)
          } label: {
            VStack(alignment: .leading, spacing: 3) {
              Label(option.project.name, systemImage: "terminal")
              Text(option.host)
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)
          }
          .disabled(!option.online)
          .accessibilityIdentifier("native-e2e.terminal.project.\(option.project.id)")
        }
        .listStyle(.insetGrouped)
        .poracodeGroupedListTheme()
        .poracodeReadableListMargins(760)
      }
    }
    .navigationTitle(TerminalStrings.title)
    .navigationBarTitleDisplayMode(.inline)
  }

  private var options: [HomeProjectFilterOption] {
    session.homeProjectOptions.filter(workspace.includes)
  }
}

private struct HomeTerminalProjectDestination: View {
  @Bindable var session: AppSession
  let option: HomeProjectFilterOption

  @State private var isReady = false
  @State private var switchFailed = false

  var body: some View {
    Group {
      if isReady {
        ProjectShellTerminalView(
          session: session,
          projectLocation: currentProject.location,
          title: option.project.name
        )
      } else if switchFailed {
        ContentUnavailableView {
          Label(TerminalStrings.failed, systemImage: "network.slash")
        } description: {
          Text(TerminalStrings.shellIdle)
        }
      } else {
        LoadingStateView(message: HomeStrings.loadingProjects)
      }
    }
    .task(id: option.id) {
      if session.selectedConnectionId != option.connectionID {
        await session.switchHost(option.connectionID)
      }
      isReady = session.selectedConnectionId == option.connectionID
      switchFailed = !isReady
    }
  }

  private var currentProject: RemoteProject {
    HomeProjectSnapshotResolver.project(
      connectionID: option.connectionID,
      projectID: option.project.id,
      selectedConnectionID: session.state.selectedConnectionId,
      selectedSnapshot: session.state.snapshot,
      hostSnapshots: session.state.hostSnapshots,
      fallback: option.project
    )
  }
}
