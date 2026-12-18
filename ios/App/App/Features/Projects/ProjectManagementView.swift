import SwiftUI

struct ProjectManagementView: View {
  @Environment(\.homeWorkspace) private var workspace
  @Environment(\.dismiss) private var dismiss
  @Bindable var session: AppSession

  @State private var commandController: ProjectControllerCommandController
  @State private var settingsController: ProjectControllerSettingsController
  @State private var directoryController: ProjectControllerDirectoryController
  @State private var notesController: ProjectControllerNotesController
  @State private var creationTarget: ProjectCreationTarget?
  @State private var actionProject: RemoteProject?
  @State private var removalProject: RemoteProject?
  @State private var selectedProjectID: String?
  @State private var preferredCompactColumn: NavigationSplitViewColumn = .sidebar
  private let embeddedInNavigationStack: Bool
  private let initialProjectID: String?

  init(
    session: AppSession,
    embeddedInNavigationStack: Bool = false,
    initialProjectID: String? = nil
  ) {
    self.session = session
    self.embeddedInNavigationStack = embeddedInNavigationStack
    self.initialProjectID = initialProjectID
    let gateway = session.makeProjectSessionGateway()
    _commandController = State(
      initialValue: ProjectControllerCommandController(
        gateway: gateway,
        refreshScheduler: session.makeProjectRefreshScheduler()
      )
    )
    _settingsController = State(
      initialValue: ProjectControllerSettingsController(gateway: gateway)
    )
    _directoryController = State(
      initialValue: ProjectControllerDirectoryController(gateway: gateway)
    )
    _notesController = State(initialValue: ProjectControllerNotesController(gateway: gateway))
  }

  @ViewBuilder
  var body: some View {
    Group {
      if let initialProjectID {
        projectDetail(initialProjectID)
      } else if embeddedInNavigationStack {
        projectList
      } else {
        NavigationSplitView(preferredCompactColumn: $preferredCompactColumn) {
          projectList
        } detail: {
          if let selectedProjectID {
            NavigationStack {
              projectDetail(selectedProjectID, insideProjectSplit: true)
                .id(selectedProjectID)
            }
          } else {
            ContentUnavailableView(
              ProjectManagementStrings.selectProject,
              systemImage: "folder"
            )
          }
        }
        .navigationSplitViewStyle(.balanced)
      }
    }
    .sheet(item: $creationTarget) { target in
      ProjectCreationView(
        controller: commandController, directoryController: directoryController, target: target
      )
      .poracodeFormSheetSizing()
    }
    .task(id: session.currentProjectControllerLease) {
      activateControllers()
    }
    .onChange(of: session.phase) {
      updateAccess()
    }
    .onChange(of: session.state.lastSeenSeq) {
      receiveSnapshot()
    }
    .onChange(of: session.state.snapshot?.projects) {
      receiveSnapshot()
    }
  }

  @ViewBuilder
  private func projectDetail(_ projectID: String, insideProjectSplit: Bool = false) -> some View {
    if let project = commandController.state.projects.first(where: { $0.id == projectID })
      ?? managedProjects.first(where: { $0.id == projectID })
    {
      ProjectEditView(
        session: session,
        project: project,
        commandController: commandController,
        settingsController: settingsController,
        directoryController: directoryController,
        notesController: notesController,
        workspaceUsesCompactNavigation: insideProjectSplit
      )
    } else {
      LoadingStateView(message: ProjectManagementStrings.loading)
    }
  }

  private var visibleProjects: [RemoteProject] {
    commandController.state.projects.filter { project in
      workspace.activeID == nil || session.selectedConnectionId.map {
        workspace.preferences.includes(projectID: project.identity(on: $0).id.rawValue, activeID: workspace.activeID)
      } == true
    }
  }

  private var projectList: some View {
    Group {
      if visibleProjects.isEmpty {
        ContentUnavailableView {
          Label(ProjectManagementStrings.noProjects, systemImage: "folder.badge.plus")
        } description: {
          if canManageProjects {
            Text(ProjectManagementStrings.emptyHint)
          }
        }
      } else {
        List(visibleProjects) { project in
          Button {
            if !embeddedInNavigationStack, initialProjectID == nil, hasManageCapability,
              canManageProjects
            {
              selectedProjectID = project.id
              preferredCompactColumn = .detail
            } else {
              actionProject = project
            }
          } label: {
            ProjectManagementRow(
              project: project,
              isSynced: isSynced(project),
              isSelected: !embeddedInNavigationStack && initialProjectID == nil
                && selectedProjectID == project.id
            )
          }
          .buttonStyle(.plain)
          .accessibilityLabel(project.name)
          .poracodeRowActions {
            projectRowActions(for: project)
          }
        }
        .listStyle(.insetGrouped)
        .poracodeGroupedListTheme()
        .poracodeReadableListMargins(760)
      }
    }
    .navigationTitle(ProjectManagementStrings.title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if !embeddedInNavigationStack, initialProjectID == nil {
        ToolbarItem(placement: .cancellationAction) {
          Button(SettingsUIStrings.done, systemImage: "checkmark") { dismiss() }
            .accessibilityIdentifier("native-e2e.projects.management.close")
        }
      }
      ToolbarItem(placement: .topBarTrailing) {
        HostSelectionMenu(session: session)
      }
      if hasManageCapability {
        if #available(iOS 26.0, *) {
          ToolbarSpacer(.flexible, placement: .bottomBar)
        } else {
          ToolbarItem(placement: .bottomBar) {
            Spacer(minLength: 0)
          }
        }
        ToolbarItem(placement: .bottomBar) {
          Button(ProjectManagementStrings.add, systemImage: "plus") {
            if let lease = session.currentProjectControllerLease {
              creationTarget = .init(lease: lease)
            }
          }
          .disabled(!canManageProjects)
          .accessibilityIdentifier("native-e2e.projects.add")
        }
      }
    }
    .confirmationDialog(
      actionProject?.name ?? ProjectManagementStrings.title,
      isPresented: Binding(
        get: { actionProject != nil },
        set: { if !$0 { actionProject = nil } }
      ),
      titleVisibility: .visible
    ) {
      if let project = actionProject {
        Button(
          isSynced(project)
            ? ProjectManagementStrings.excludeFromSync
            : ProjectManagementStrings.includeInSync
        ) {
          if let connectionId = session.selectedConnectionId {
            session.projectSyncPreferences.setSynced(
              !isSynced(project),
              connectionID: connectionId,
              projectID: project.id
            )
          }
        }
        if hasManageCapability {
          Button(ProjectManagementStrings.edit) {
            if !embeddedInNavigationStack, initialProjectID == nil {
              selectedProjectID = project.id
              preferredCompactColumn = .detail
            } else {
              editorProjectID = project.id
            }
          }
          .disabled(!canManageProjects)
          Button(ProjectManagementStrings.remove, role: .destructive) {
            removalProject = project
          }
          .disabled(!canManageProjects)
        }
        Button(ProjectManagementStrings.cancel, role: .cancel) {}
      }
    }
    .confirmationDialog(
      removalProject.map { ProjectManagementStrings.removeConfirmTitle($0.name) }
        ?? ProjectManagementStrings.remove,
      isPresented: Binding(
        get: { removalProject != nil },
        set: { if !$0 { removalProject = nil } }
      ),
      titleVisibility: .visible
    ) {
      Button(ProjectManagementStrings.remove, role: .destructive) {
        if let project = removalProject {
          if selectedProjectID == project.id {
            selectedProjectID = nil
            preferredCompactColumn = .sidebar
          }
          if editorProjectID == project.id {
            editorProjectID = nil
          }
          Task {
            await commandController.perform(.remove(projectId: project.id), detectSetup: false)
          }
        }
        removalProject = nil
      }
      Button(ProjectManagementStrings.cancel, role: .cancel) {
        removalProject = nil
      }
    } message: {
      if let project = removalProject {
        Text(ProjectManagementStrings.removeConfirmMessage(project.name))
      }
    }
    .navigationDestination(item: $editorProjectID) { projectID in
      projectDetail(projectID)
    }
    .overlay(alignment: .bottom) {
      if let failure = commandController.state.failure {
        ProjectFailureBanner(failure: failure)
          .padding()
      } else if let notice = availabilityNotice {
        PoracodeNoticeBanner(message: notice, systemImage: "info.circle", tone: .neutral)
          .padding()
      }
    }
  }

  @ViewBuilder
  private func projectRowActions(for project: RemoteProject) -> some View {
    Button(
      isSynced(project)
        ? ProjectManagementStrings.excludeFromSync
        : ProjectManagementStrings.includeInSync,
      systemImage: isSynced(project) ? "arrow.triangle.2.circlepath.circle" : "checkmark.circle"
    ) {
      if let connectionId = session.selectedConnectionId {
        session.projectSyncPreferences.setSynced(
          !isSynced(project),
          connectionID: connectionId,
          projectID: project.id
        )
      }
    }
    if hasManageCapability {
      Button(ProjectManagementStrings.edit, systemImage: "pencil") {
        if !embeddedInNavigationStack, initialProjectID == nil {
          selectedProjectID = project.id
          preferredCompactColumn = .detail
        } else {
          editorProjectID = project.id
        }
      }
      .disabled(!canManageProjects)
      Button(ProjectManagementStrings.remove, systemImage: "trash", role: .destructive) {
        removalProject = project
      }
      .disabled(!canManageProjects)
    }
  }

  /// The PWA mobile list keeps the full editor as iOS-native depth, reached
  /// from the row action sheet instead of the row itself.
  @State private var editorProjectID: String?

  private func isSynced(_ project: RemoteProject) -> Bool {
    session.selectedConnectionId.map {
      session.projectSyncPreferences.isSynced(connectionID: $0, projectID: project.id)
    } ?? true
  }

  private var canManageProjects: Bool {
    session.currentProjectControllerSession?.gate(.projectsManage) == nil
  }

  private var hasManageCapability: Bool {
    session.currentProjectControllerSession?.capabilities.contains(.projectsManage) == true
  }

  private var availabilityNotice: String? {
    guard let controllerSession = session.currentProjectControllerSession else { return nil }
    if !controllerSession.isOnline { return ProjectManagementStrings.offlineNotice }
    if controllerSession.gate(.projectsManage) != nil {
      return ProjectManagementStrings.noManageScopeNotice
    }
    return nil
  }

  private func activateControllers() {
    guard let controllerSession = session.currentProjectControllerSession else {
      deactivateControllers()
      return
    }
    commandController.activate(
      controllerSession,
      projects: managedProjects,
      snapshotSequence: session.state.lastSeenSeq
    )
    settingsController.activate(controllerSession)
    directoryController.activate(controllerSession)
    notesController.activate(controllerSession)
  }

  private func updateAccess() {
    guard let controllerSession = session.currentProjectControllerSession else {
      deactivateControllers()
      return
    }
    commandController.updateAccess(controllerSession)
    settingsController.activate(controllerSession)
    directoryController.updateAccess(controllerSession)
    notesController.activate(controllerSession)
  }

  private func deactivateControllers() {
    commandController.deactivate()
    settingsController.deactivate()
    directoryController.deactivate()
    notesController.deactivate()
    creationTarget = nil
    actionProject = nil
    removalProject = nil
    editorProjectID = nil
    selectedProjectID = nil
    preferredCompactColumn = .sidebar
  }

  private func receiveSnapshot() {
    guard let lease = session.currentProjectControllerLease else { return }
    commandController.receiveSnapshot(
      projects: managedProjects,
      sequence: session.state.lastSeenSeq,
      lease: lease
    )
  }

  private var managedProjects: [RemoteProject] {
    ProjectManagementPresentation.selectableProjects(session.state.snapshot?.projects ?? [])
  }
}
