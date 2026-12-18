import SwiftUI

extension HomeView {
  @ViewBuilder
  func secondarySheetContent(for destination: HomeSheetDestination) -> some View {
    switch destination {
    case .search, .threadFilters, .more:
      EmptyView()
    case .connections:
      dismissibleNavigationSheet {
        HostSwitcherView(session: session)
      }
    case .workspaces:
      dismissibleNavigationSheet {
        HomeWorkspaceSettingsView(session: session)
      }
    case .pullRequests:
      dismissibleNavigationSheet {
        PullRequestsPageView(session: session)
      }
    case .githubActions:
      dismissibleNavigationSheet {
        GitHubActionsProjectsView(session: session)
      }
    case .schedules:
      RemoteIntegrationsSessionView(session: session, initialRoute: .schedules)
    case .projectManagement:
      dismissibleNavigationSheet {
        HomeProjectsView(session: session)
      }
    case .terminal:
      dismissibleNavigationSheet {
        HomeTerminalProjectsView(session: session)
      }
    case .usage:
      SettingsSessionView(session: session, initialRoute: .usage)
    case .providerUsage(let focus):
      SettingsSessionView(session: session, initialRoute: .usage)
        .environment(\.settingsUsageSidebarFocus, focus)
    case .settings:
      SettingsSessionView(session: session)
    case .settingsDestination(let destination):
      SettingsSessionView(session: session, destination: destination)
    case .newsProjectGit(let option):
      dismissibleNavigationSheet {
        HomeProjectMenuDestinationView(session: session, destination: .gitChanges(option))
      }
    case .remoteIntegrations:
      RemoteIntegrationsSessionView(session: session)
    case .browserMirror:
      BrowserMirrorSessionView(session: session)
    case .portForwarding(let lease):
      PortForwardingSessionView(session: session, lease: lease)
    }
  }

  private func dismissibleNavigationSheet<Content: View>(
    @ViewBuilder content: () -> Content
  ) -> some View {
    NavigationStack {
      content()
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button(SettingsUIStrings.done) { sheetDestination = nil }
          }
        }
    }
    .tint(Color.primary)
  }
}
