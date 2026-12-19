import SwiftUI

/// Workspaces belong to this remote client. Filing a project changes the local
/// view across all paired hosts and never mutates a host's own workspace ids.
struct HomeWorkspaceSettingsView: View {
  @Environment(\.homeWorkspaceSelection) private var activeSelection
  @Bindable var session: AppSession
  @AppStorage(HomeWorkspacePreferences.storageKey) private var storage = ""
  @State private var editor: HomeWorkspace?
  @State private var editorName = ""
  @State private var editorIcon = "briefcase"
  @State private var showingEditor = false
  @State private var deletion: HomeWorkspace?

  private var preferences: HomeWorkspacePreferences { .init(stored: storage) }
  private var projects: [HomeProjectFilterOption] {
    session.homeProjectOptions.filter { $0.project.id != RemoteProject.homeScopeID }
  }
  private var homeThreads: [UnifiedThreadListItem] {
    UnifiedThreadPresentation.entries(hosts: session.state.hosts, selectedConnectionID: session.selectedConnectionId,
      selectedSnapshot: session.snapshot, hostSnapshots: session.state.hostSnapshots)
      .filter { $0.project.id == RemoteProject.homeScopeID }
  }

  var body: some View {
    List {
      Section(HomeStrings.workspaces) {
        ForEach(preferences.workspaces) { workspace in
          workspaceRow(workspace)
        }
      }
      Section(ProjectManagementStrings.title) {
        ForEach(projects) { option in
          filingRow(title: option.project.name, host: option.host, selection: Binding(
            get: { preferences.workspace(forProject: option.identity.id.rawValue) ?? "" },
            set: { id in update { $0.assignProject(option.identity.id.rawValue, to: id.isEmpty ? nil : id) } }
          ))
        }
      }
      if !homeThreads.isEmpty {
        Section(SettingsUIStrings.totalThreads) {
          ForEach(homeThreads) { item in
            filingRow(title: item.thread.title, host: item.hostName, selection: Binding(
              get: { preferences.workspace(forThread: item.id) ?? "" },
              set: { id in update { $0.assignThread(item.id, to: id.isEmpty ? nil : id) } }
            ))
          }
        }
      }
    }
    .disabled(!preferences.canEdit)
    .poracodeGroupedListTheme()
    .poracodeDrawerListStyle()
    .poracodeReadableListMargins(760)
    .navigationTitle(HomeStrings.workspaces)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      PoracodeTrailingBottomBarItem {
        Button(HomeStrings.addWorkspace, systemImage: "plus") { edit(nil) }
          .disabled(!preferences.canEdit)
          .accessibilityIdentifier("native-e2e.workspaces.add")
      }
    }
    .sheet(isPresented: $showingEditor) {
      HomeWorkspaceEditorSheet(
        title: editor == nil ? HomeStrings.addWorkspace : ThreadLifecycleStrings.rename,
        name: $editorName,
        icon: $editorIcon,
        save: saveWorkspace
      )
    }
    .confirmationDialog(HomeStrings.deleteWorkspace,
      isPresented: Binding(get: { deletion != nil }, set: { if !$0 { deletion = nil } }),
      presenting: deletion
    ) { workspace in
      Button(HomeStrings.deleteWorkspace, role: .destructive) { remove(workspace) }
      Button(SettingsUIStrings.cancel, role: .cancel) { deletion = nil }
    } message: { _ in Text(HomeStrings.deleteWorkspaceMessage) }
  }

  private func workspaceRow(_ workspace: HomeWorkspace) -> some View {
    let isActive = preferences.activeID(stored: activeSelection?.wrappedValue ?? "") == workspace.id
    return Button { edit(workspace) } label: {
      HStack {
        Label(workspace.name, systemImage: workspace.systemImage)
        Spacer(minLength: 8)
        if isActive {
          Image(systemName: "checkmark")
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
        }
      }
      .foregroundStyle(.primary)
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("native-e2e.workspaces.row.\(workspace.id)")
    .accessibilityAddTraits(isActive ? .isSelected : [])
    .poracodeRowActions { workspaceActions(workspace) }
  }

  @ViewBuilder
  private func workspaceActions(_ workspace: HomeWorkspace) -> some View {
    Button(ThreadLifecycleStrings.rename, systemImage: "pencil") { edit(workspace) }
    Button(HomeStrings.deleteWorkspace, systemImage: "trash", role: .destructive) { deletion = workspace }
      .disabled(preferences.workspaces.count <= 1)
  }

  private func filingRow(title: String, host: String, selection: Binding<String>) -> some View {
    HStack {
      VStack(alignment: .leading, spacing: 3) {
        Text(title).foregroundStyle(.primary)
        Text(HomeDeviceName.display(host)).font(.caption).foregroundStyle(.secondary)
      }
      Spacer(minLength: 8)
      Picker(HomeStrings.workspace, selection: selection) {
        Text(HomeStrings.unfiled).tag("")
        ForEach(preferences.workspaces) { workspace in Text(workspace.name).tag(workspace.id) }
      }
      .labelsHidden()
      .pickerStyle(.menu)
      .tint(.primary)
      .accessibilityLabel("\(title), \(HomeDeviceName.display(host)), \(HomeStrings.workspace)")
    }
  }

  private func edit(_ workspace: HomeWorkspace?) {
    editor = workspace
    editorName = workspace?.name ?? ""
    editorIcon = workspace?.icon ?? HomeWorkspace.iconIDs[preferences.workspaces.count % HomeWorkspace.iconIDs.count]
    showingEditor = true
  }

  private func saveWorkspace() {
    if let editor {
      update { $0.rename(editor.id, to: editorName, icon: editorIcon) }
    } else {
      var value = preferences
      guard let id = value.add(name: editorName, icon: editorIcon) else { return }
      storage = value.encoded
      activeSelection?.wrappedValue = id
    }
  }

  private func remove(_ workspace: HomeWorkspace) {
    update { $0.remove(workspace.id) }
    if activeSelection?.wrappedValue == workspace.id {
      activeSelection?.wrappedValue = preferences.workspaces.first?.id ?? ""
    }
    deletion = nil
  }

  private func update(_ edit: (inout HomeWorkspacePreferences) -> Void) {
    var value = preferences
    edit(&value)
    storage = value.encoded
  }
}

private struct HomeWorkspaceEditorSheet: View {
  let title: String
  @Binding var name: String
  @Binding var icon: String
  let save: () -> Void

  @Environment(\.dismiss) private var dismiss
  @FocusState private var nameFocused: Bool

  private var canSave: Bool {
    !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    NavigationStack {
      Form {
        Section(HomeStrings.workspaceName) {
          TextField(HomeStrings.workspaceName, text: $name)
            .focused($nameFocused)
            .submitLabel(.done)
            .onSubmit {
              guard canSave else { return }
              save()
              dismiss()
            }
            .accessibilityIdentifier("native-e2e.workspaces.editor.name")
        }

        Section {
          LazyVGrid(
            columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4),
            spacing: 10
          ) {
            ForEach(HomeWorkspace.iconIDs, id: \.self) { iconID in
              let isSelected = icon == iconID
              Button {
                icon = iconID
              } label: {
                Image(systemName: HomeWorkspace.systemImage(for: iconID))
                  .font(.title3)
                  .foregroundStyle(isSelected ? Color.primary : .secondary)
                  .frame(maxWidth: .infinity)
                  .frame(height: 44)
                  .background(
                    isSelected ? Color.primary.opacity(0.14) : Color.primary.opacity(0.05),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                  )
                  .overlay {
                    if isSelected {
                      RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.45), lineWidth: 1.5)
                    }
                  }
              }
              .buttonStyle(.plain)
              .accessibilityLabel(iconID)
              .accessibilityAddTraits(isSelected ? .isSelected : [])
              .accessibilityIdentifier("native-e2e.workspaces.editor.icon.\(iconID)")
            }
          }
          .padding(.vertical, 4)
        }
      }
      .poracodeGroupedListTheme()
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(SettingsUIStrings.cancel) { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(SettingsUIStrings.save) {
            save()
            dismiss()
          }
          .disabled(!canSave)
          .accessibilityIdentifier("native-e2e.workspaces.editor.save")
        }
      }
      .onAppear { nameFocused = true }
    }
    .tint(Color.primary)
    .poracodeFormSheetSizing()
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}
