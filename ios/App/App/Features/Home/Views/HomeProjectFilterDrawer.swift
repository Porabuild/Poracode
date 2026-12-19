import SwiftUI

struct HomeProjectFilterDrawer: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.homeWorkspace) private var workspace
  @Environment(\.homeWorkspaceSelection) private var workspaceSelection

  @Bindable var session: AppSession
  let options: [HomeProjectFilterOption]
  @Binding var selectedProjectIDs: Set<String>
  @Binding var status: HomeThreadListStatus
  let doneCount: Int?

  @State private var projectActions: HomeProjectFilterOption?
  @State private var selectedDetent: PresentationDetent

  init(
    session: AppSession,
    options: [HomeProjectFilterOption],
    selectedProjectIDs: Binding<Set<String>>,
    status: Binding<HomeThreadListStatus>,
    doneCount: Int?
  ) {
    self.session = session
    self.options = options
    _selectedProjectIDs = selectedProjectIDs
    _status = status
    self.doneCount = doneCount
    _selectedDetent = State(
      initialValue: .height(Self.filterPreferredHeight(optionCount: options.count, showsStatus: doneCount != nil))
    )
  }

  var body: some View {
    NavigationStack {
      List {
        if let doneCount {
          Section {
            HomeThreadStatusFilterRow(status: .active, isSelected: status == .active) { status = .active }
            HomeThreadStatusFilterRow(status: .done, count: doneCount, isSelected: status == .done) { status = .done }
          }
        }

        let showsWorkspaces = workspaceSelection != nil && workspace.preferences.workspaces.count > 1
        if let workspaceSelection, showsWorkspaces {
          let activeWorkspaceID = workspace.preferences.activeID(stored: workspaceSelection.wrappedValue)
          Section(HomeStrings.workspaces) {
            Button {
              workspaceSelection.wrappedValue = HomeWorkspacePreferences.allWorkspacesID
            } label: {
              HStack(spacing: 12) {
                Image(systemName: "square.grid.2x2")
                  .foregroundStyle(.secondary)
                  .frame(width: 22)
                  .accessibilityHidden(true)
                Text(HomeStrings.unfiled)
                  .font(.subheadline)
                Spacer(minLength: 8)
                if activeWorkspaceID == nil {
                  Image(systemName: "checkmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                    .accessibilityHidden(true)
                }
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .poracodeDrawerRowSurface()
            .accessibilityAddTraits(activeWorkspaceID == nil ? .isSelected : [])
            .accessibilityIdentifier("native-e2e.project-filter.workspace.all")

            ForEach(workspace.preferences.workspaces) { item in
              HomeWorkspaceFilterRow(
                item: item,
                isSelected: activeWorkspaceID == item.id
              ) {
                workspaceSelection.wrappedValue = item.id
              }
            }
          }
        }

        Section {
          HomeAllProjectsFilterRow(
            isSelected: selectedProjectIDs.isEmpty,
            select: selectAllProjects
          )

          ForEach(options) { option in
            HomeProjectFilterRow(
              option: option,
              isSelected: selectedProjectIDs.isEmpty || selectedProjectIDs.contains(option.id),
              select: { toggle(option.id) },
              openActions: { projectActions = option }
            )
          }
        } header: {
          if showsWorkspaces {
            Text(ProjectManagementStrings.title)
          }
        }
      }
      .poracodeDrawerListStyle()
      .navigationTitle(doneCount == nil ? HomeStrings.filterProjects : HomeStrings.filterThreads)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button(SettingsUIStrings.done, systemImage: "checkmark") { dismiss() }
            .accessibilityIdentifier("native-e2e.project-filter.done")
        }
      }
      .navigationDestination(item: $projectActions) { option in
        HomeProjectActionsDrawer(
          session: session,
          option: option,
          selectedDetent: $selectedDetent
        )
      }
    }
    .tint(Color.primary)
    .poracodeFormSheetSizing()
    .presentationDetents([.height(compactHeight), .large], selection: $selectedDetent)
    .presentationDragIndicator(.visible)
    .onAppear {
      selectedDetent = dynamicTypeSize.isAccessibilitySize ? .large : .height(compactHeight)
    }
    .onChange(of: projectActions?.id) { _, _ in
      selectedDetent = dynamicTypeSize.isAccessibilitySize ? .large : .height(compactHeight)
    }
  }

  private var preferredHeight: CGFloat {
    let extraWorkspaceCount =
      workspaceSelection != nil && workspace.preferences.workspaces.count > 1
      ? workspace.preferences.workspaces.count + 1
      : 0
    return Self.filterPreferredHeight(
      optionCount: options.count + extraWorkspaceCount,
      showsStatus: doneCount != nil,
      showsWorkspaceHeader: extraWorkspaceCount > 0
    )
  }

  private var compactHeight: CGFloat {
    guard let option = projectActions else { return preferredHeight }
    let project = HomeProjectSnapshotResolver.project(
      connectionID: option.connectionID,
      projectID: option.project.id,
      selectedConnectionID: session.state.selectedConnectionId,
      selectedSnapshot: session.state.snapshot,
      hostSnapshots: session.state.hostSnapshots,
      fallback: option.project
    )
    return HomeProjectActionsDrawer.preferredHeight(for: project)
  }

  private static func filterPreferredHeight(
    optionCount: Int,
    showsStatus: Bool,
    showsWorkspaceHeader: Bool = false
  ) -> CGFloat {
    let statusHeight: CGFloat = showsStatus ? 102 : 0
    let workspaceHeaderHeight: CGFloat = showsWorkspaceHeader ? 44 : 0
    return min(188 + CGFloat(optionCount) * 56 + statusHeight + workspaceHeaderHeight, 560)
  }

  private func selectAllProjects() {
    selectedProjectIDs.removeAll()
  }

  private func toggle(_ id: String) {
    selectedProjectIDs = HomeProjectFilterSelection.toggling(
      id,
      selection: selectedProjectIDs,
      available: Set(options.map(\.id))
    )
  }
}
