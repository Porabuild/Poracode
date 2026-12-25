import SwiftUI

/// Native project-settings index mirroring the compact PWA hierarchy. Each
/// destination owns one coherent patch surface; project utilities remain
/// available below the settings rows without being mixed into General.
struct ProjectEditView: View {
  @Bindable var session: AppSession
  let project: RemoteProject
  @Bindable var commandController: ProjectControllerCommandController
  @Bindable var settingsController: ProjectControllerSettingsController
  @Bindable var directoryController: ProjectControllerDirectoryController
  @Bindable var notesController: ProjectControllerNotesController
  var workspaceUsesCompactNavigation = false
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass

  var body: some View {
    List {
      Section {
        NavigationLink {
          ProjectGeneralSettingsView(
            session: session,
            project: currentProject,
            commandController: commandController,
            directoryController: directoryController
          )
        } label: {
          Label(ProjectSettingsStrings.general, systemImage: "gearshape")
        }
        .accessibilityIdentifier("native-e2e.settings.project-general")

        NavigationLink {
          ProjectWorktreeSettingsView(
            session: session,
            project: currentProject,
            commandController: commandController
          )
        } label: {
          Label(ProjectSettingsStrings.worktrees, systemImage: "arrow.triangle.branch")
        }
        .accessibilityIdentifier("native-e2e.settings.project-worktrees")

        if hasRepositories {
          NavigationLink {
            ProjectRepositoriesSettingsView(session: session, project: currentProject)
          } label: {
            Label(RepositoriesStrings.repositories, systemImage: "square.stack.3d.up")
          }
          .accessibilityIdentifier("repositories.settings")
        }

        if let lease = commandController.state.session?.lease {
          NavigationLink {
            ProjectActionsSettingsView(
              session: session, project: currentProject, lease: lease,
              commandController: commandController
            )
          } label: {
            Label(ProjectSettingsStrings.actions, systemImage: "play")
          }
          .accessibilityIdentifier("native-e2e.settings.project-actions")
        }

        if let identity {
          NavigationLink {
            SettingsIntegrationsSessionView(
              session: session,
              initialProjectIdentity: identity,
              initialRoute: .skills,
              embeddedInNavigationStack: true
            )
          } label: {
            Label(ProjectSettingsStrings.skills, systemImage: "shippingbox")
          }

          NavigationLink {
            HostMemoryCatalogView(projectId: currentProject.id) {
              await session.currentBoundAPIClient()
            }
          } label: {
            Label(ProjectSettingsStrings.memory, systemImage: "brain")
          }

          NavigationLink {
            ProjectMCPSettingsView(
              session: session,
              project: currentProject,
              identity: identity,
              settingsController: settingsController,
              commandController: commandController
            )
          } label: {
            Label(ProjectSettingsStrings.mcpServers, systemImage: "server.rack")
          }
          .accessibilityIdentifier("native-e2e.settings.project-mcp")

          NavigationLink {
            HostPluginsManagementView(projectId: currentProject.id) {
              await session.currentBoundAPIClient()
            }
          } label: {
            Label(ProjectSettingsStrings.plugins, systemImage: "puzzlepiece.extension")
          }
        }

        NavigationLink {
          ProjectSearchSettingsView(
            session: session,
            project: currentProject,
            commandController: commandController
          )
        } label: {
          Label(ProjectSettingsStrings.search, systemImage: "magnifyingglass")
        }
        .accessibilityIdentifier("native-e2e.settings.project-search")
      }

      if let identity {
        Section {
          NavigationLink {
            ProjectNotesView(session: session, identity: identity, controller: notesController)
          } label: {
            Label(ProjectManagementStrings.notes, systemImage: "checklist")
          }
          NavigationLink {
            ProjectWorkspaceSessionView(
              session: session,
              identity: identity,
              location: currentProject.location
            )
            .environment(
              \.horizontalSizeClass,
              workspaceUsesCompactNavigation ? .compact : horizontalSizeClass
            )
          } label: {
            Label(ProjectWorkspaceStrings.title, systemImage: "doc.text.magnifyingglass")
          }
          .accessibilityIdentifier("native-e2e.project.workspace")
          NavigationLink {
            ProjectShellTerminalView(
              session: session,
              projectLocation: currentProject.location
            )
          } label: {
            Label(TerminalStrings.shellOpen, systemImage: "terminal")
          }
          NavigationLink {
            AdvancedOperationsSessionView(
              session: session,
              surface: .project(identity, expectedLocation: currentProject.location)
            )
          } label: {
            Label(AdvancedOperationsStrings.openFromProject, systemImage: "slider.horizontal.3")
          }
          .accessibilityIdentifier("native-e2e.settings.project-advanced")
        }
      }
    }
    .listStyle(.insetGrouped)
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .navigationTitle(currentProject.name)
    .task(id: session.repositoryReadID(projectID: project.id)) {
      await session.repositories.loadProject(project.id)
    }
    .navigationBarTitleDisplayMode(.inline)
    .overlay(alignment: .bottom) {
      if let failure = commandController.state.failure {
        ProjectFailureBanner(failure: failure)
          .padding()
      }
    }
  }

  /// A project with one repository has nothing to set here.
  private var hasRepositories: Bool {
    let entry = session.repositories.entry(project.id)
    return entry?.value.map { $0.layout != .single } ?? (entry?.failure != nil)
  }

  private var currentProject: RemoteProject {
    commandController.state.projects.first(where: { $0.id == project.id }) ?? project
  }

  private var identity: ProjectIdentity? {
    guard let connectionID = commandController.state.session?.lease.connectionId else { return nil }
    return ProjectIdentity(connectionId: connectionID, projectId: project.id)
  }
}
