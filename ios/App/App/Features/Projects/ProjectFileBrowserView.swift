import SwiftUI
import UIKit

struct ProjectFileBrowserView: View {
  @Bindable var controller: ProjectFileWorkspaceController

  let currentDirectory: String
  let selectedEntry: ProjectWorkspaceEntry?
  let canMutate: Bool
  @Binding var query: String
  @Binding var requestedCreationType: AdvancedProjectEntryType?
  let onOpen: (ProjectWorkspaceEntry) -> Void
  let onOpenDirectory: (String) -> Void
  let onRefresh: () async -> Void
  let onEntryMutated: (ProjectWorkspaceEntryMutation) async -> Void

  @Environment(\.poracodeEmbeddedInInspector) private var embeddedInInspector
  @State private var editor: ProjectEntryEditor?
  @State private var pendingDelete: ProjectWorkspaceEntry?
  @State private var mutationFailure: String?

  var body: some View {
    browserList
      .refreshable { await onRefresh() }
      .alert(
        editor?.title ?? ProjectWorkspaceStrings.files,
        isPresented: Binding(
          get: { editor != nil },
          set: { if !$0 { editor = nil } }
        )
      ) {
        TextField(
          editor?.fieldLabel ?? AdvancedOperationsStrings.field(.nextName),
          text: editorText
        )
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        Button(AdvancedOperationsStrings.cancel, role: .cancel) { editor = nil }
        Button(editor?.actionLabel ?? AdvancedOperationsStrings.confirm) { submitEditor() }
          .disabled(editor?.canSubmit != true)
      }
      .confirmationDialog(
        AdvancedOperationsStrings.action(.deleteProjectEntry),
        isPresented: Binding(
          get: { pendingDelete != nil },
          set: { if !$0 { pendingDelete = nil } }
        ),
        titleVisibility: .visible,
        presenting: pendingDelete
      ) { entry in
        Button(ThreadLifecycleStrings.delete, role: .destructive) {
          pendingDelete = nil
          perform(.delete(path: entry.path))
        }
        Button(AdvancedOperationsStrings.cancel, role: .cancel) { pendingDelete = nil }
      } message: { entry in
        Text(entry.path)
      }
      .task(id: query) {
        guard !query.isEmpty else { return }
        do {
          try await Task.sleep(for: .milliseconds(250))
          try Task.checkCancellation()
        } catch {
          return
        }
        await controller.searchFiles(
          query: query,
          limit: ProjectWorkspaceBounds.searchLimit
        )
      }
      .onChange(of: requestedCreationType) { _, type in
        guard let type else { return }
        requestedCreationType = nil
        editor = .create(parentPath: currentDirectory, type: type)
      }
  }

  private var browserList: some View {
    List {
      if let mutationFailure {
        Section {
          Text(mutationFailure)
            .font(.caption)
            .foregroundStyle(.red)
        }
      }
      if query.isEmpty {
        if ProjectWorkspacePath.parent(of: currentDirectory) != nil {
          directoryHeader
        }
        treeContent
      } else {
        searchContent
      }
    }
    .listStyle(.sidebar)
    .contentMargins(.top, 0, for: .scrollContent)
    .poracodeNavigationTitle(ProjectWorkspaceStrings.files, suppressed: embeddedInInspector)
  }

  @ViewBuilder
  private var directoryHeader: some View {
    Section {
      if let parent = ProjectWorkspacePath.parent(of: currentDirectory) {
        Button {
          onOpenDirectory(parent)
        } label: {
          Label(ProjectWorkspaceStrings.parentFolder, systemImage: "arrow.up")
        }
        .accessibilityHint(
          ProjectWorkspaceStrings.openEntry(
            parent.isEmpty ? ProjectWorkspaceStrings.root : parent
          )
        )
      }
    } header: {
      Text(currentDirectory.isEmpty ? ProjectWorkspaceStrings.root : currentDirectory)
        .lineLimit(1)
    }
  }

  @ViewBuilder
  private var treeContent: some View {
    switch controller.treeList.loadState {
    case .idle, .loading:
      loadingRows
    case .loaded, .empty:
      if let result = controller.treeList.value {
        entriesSection(result.entries)
      } else {
        emptyRow(ProjectWorkspaceStrings.noFiles)
      }
    case .failed(let failure):
      failureRow(failure) {
        Task { await onRefresh() }
      }
    }
  }

  @ViewBuilder
  private var searchContent: some View {
    switch controller.fileSearch.loadState {
    case .idle, .loading:
      loadingRows
    case .loaded, .empty:
      if let result = controller.fileSearch.value {
        entriesSection(result.entries)
        Section {
          Text(
            ProjectWorkspaceStrings.searchSummary(
              matches: result.entries.count,
              indexed: result.totalIndexed
            )
          )
          .font(.caption)
          .foregroundStyle(.secondary)
        }
      } else {
        emptyRow(ProjectWorkspaceStrings.noSearchResults)
      }
    case .failed(let failure):
      failureRow(failure) {
        Task {
          await controller.searchFiles(
            query: query,
            limit: ProjectWorkspaceBounds.searchLimit
          )
        }
      }
    }
  }

  @ViewBuilder
  private func entriesSection(_ entries: [ProjectWorkspaceEntry]) -> some View {
    if entries.isEmpty {
      emptyRow(
        query.isEmpty ? ProjectWorkspaceStrings.noFiles : ProjectWorkspaceStrings.noSearchResults
      )
    } else {
      Section {
        ForEach(ProjectWorkspaceBounds.entries(entries)) { entry in
          Button {
            onOpen(entry)
          } label: {
            ProjectWorkspaceEntryRow(
              entry: entry,
              isSelected: entry.id == selectedEntry?.id
            )
          }
          .buttonStyle(.plain)
          .accessibilityLabel(ProjectWorkspaceStrings.openEntry(entry.name))
          .accessibilityIdentifier("native-e2e.project-file.\(entry.path)")
          .poracodeRowActions { entryActions(entry) }
          .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
              pendingDelete = entry
            } label: {
              Label(ThreadLifecycleStrings.delete, systemImage: "trash")
            }
            .disabled(!canMutate || isMutating)
          }
        }
      }
    }
  }

  @ViewBuilder
  private func entryActions(_ entry: ProjectWorkspaceEntry) -> some View {
    if entry.type == .directory {
      Button(createLabel(.file), systemImage: "doc.badge.plus") {
        editor = .create(parentPath: entry.path, type: .file)
      }
      .disabled(!canMutate || isMutating)
      Button(createLabel(.directory), systemImage: "folder.badge.plus") {
        editor = .create(parentPath: entry.path, type: .directory)
      }
      .disabled(!canMutate || isMutating)
    }
    Button(copyLabel(.absolutePath), systemImage: "doc.on.doc") {
      UIPasteboard.general.string = ProjectEntryEditor.absolutePath(
        for: entry.path,
        in: controller.context?.lease.location
      )
    }
    Button(copyLabel(.path), systemImage: "list.bullet.clipboard") {
      UIPasteboard.general.string = entry.path
    }
    Button(ThreadLifecycleStrings.rename, systemImage: "pencil") {
      editor = .rename(entry)
    }
    .disabled(!canMutate || isMutating)
    Button(ThreadLifecycleStrings.moveToWorktreeConfirm, systemImage: "folder") {
      editor = .move(entry)
    }
    .disabled(!canMutate || isMutating)
    Button(ThreadLifecycleStrings.delete, systemImage: "trash", role: .destructive) {
      pendingDelete = entry
    }
    .disabled(!canMutate || isMutating)
  }

  private var loadingRows: some View {
    Section {
      ForEach(0..<4, id: \.self) { _ in
        ProjectWorkspaceEntryRow(
          entry: ProjectWorkspaceEntry(
            path: ProjectWorkspaceStrings.loading,
            name: ProjectWorkspaceStrings.loading,
            type: .file
          ),
          isSelected: false
        )
      }
      .redacted(reason: .placeholder)
      .allowsHitTesting(false)
    }
  }

  private func emptyRow(_ title: String) -> some View {
    Section {
      Label(title, systemImage: query.isEmpty ? "folder" : "magnifyingglass")
        .foregroundStyle(.secondary)
    }
  }

  private func failureRow(
    _ failure: ProjectOperationFailure,
    retry: @escaping () -> Void
  ) -> some View {
    Section {
      Text(ProjectWorkspaceStrings.failureMessage(failure))
        .font(.callout)
        .foregroundStyle(.secondary)
      Button(ProjectWorkspaceStrings.retry, action: retry)
    }
  }

  private var isMutating: Bool {
    controller.entryMutation.loadState == .loading
  }

  private var editorText: Binding<String> {
    Binding(
      get: { editor?.value ?? "" },
      set: { editor?.value = $0 }
    )
  }

  private func createLabel(_ type: AdvancedProjectEntryType) -> String {
    let kind =
      type == .file
      ? AdvancedOperationsStrings.entryTypeFile : AdvancedOperationsStrings.entryTypeDirectory
    return "\(AdvancedOperationsStrings.action(.createProjectEntry)) · \(kind)"
  }

  private func copyLabel(_ field: AdvancedFormFieldKey) -> String {
    "\(SettingsIntegrationsStrings.copy) · \(AdvancedOperationsStrings.field(field))"
  }

  private func submitEditor() {
    guard let editor, let result = editor.submission(selectedPath: selectedEntry?.path) else {
      return
    }
    self.editor = nil
    perform(result.mutation, openCreatedPath: result.openPath)
  }

  private func perform(
    _ mutation: ProjectWorkspaceEntryMutation,
    openCreatedPath: String? = nil
  ) {
    guard canMutate, !isMutating else { return }
    mutationFailure = nil
    Task {
      guard await controller.mutateEntry(mutation) else {
        if case .failed(let failure) = controller.entryMutation.loadState {
          mutationFailure = ProjectWorkspaceStrings.failureMessage(failure)
        }
        return
      }
      await onEntryMutated(mutation)
      if !query.isEmpty {
        await controller.searchFiles(
          query: query,
          limit: ProjectWorkspaceBounds.searchLimit
        )
      }
      if let openCreatedPath {
        onOpen(
          ProjectWorkspaceEntry(
            path: openCreatedPath,
            name: openCreatedPath.split(separator: "/").last.map(String.init) ?? openCreatedPath,
            type: .file
          )
        )
      }
    }
  }
}
