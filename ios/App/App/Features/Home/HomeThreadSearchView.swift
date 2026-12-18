import SwiftUI

enum HomeThreadSearchPresentation {
  static let resultLimit = 50

  static func results(
    from items: [UnifiedThreadListItem],
    query: String,
    limit: Int = resultLimit
  ) -> [UnifiedThreadListItem] {
    let normalized = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let filtered =
      normalized.isEmpty
      ? items
      : items.filter { $0.thread.title.localizedCaseInsensitiveContains(normalized) }
    return Array(
      filtered.sorted { lhs, rhs in
        if lhs.thread.isStarred != rhs.thread.isStarred {
          return lhs.thread.isStarred && !rhs.thread.isStarred
        }
        if lhs.thread.updatedAt != rhs.thread.updatedAt {
          return lhs.thread.updatedAt > rhs.thread.updatedAt
        }
        return lhs.id < rhs.id
      }.prefix(max(0, limit))
    )
  }
}

/// Dedicated native search destination matching compact PWA behavior while
/// using iOS search placement, list rows, dismissal, and navigation depth.
struct HomeThreadSearchView: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodeColorfulProjectBadges) private var colorfulProjectBadges

  let items: [UnifiedThreadListItem]
  let open: (UnifiedThreadListItem) -> Void
  let drafts: RichChatComposerDraftStore
  let lifecycle: HomeThreadLifecycleCoordinator
  var selectedConnectionID: ClientConnectionID? = nil
  var projects: [HomeProjectFilterOption] = []
  var openProject: ((HomeProjectFilterOption) -> Void)? = nil
  var hasBackgroundActivity: (UnifiedThreadListItem) -> Bool = { _ in false }
  var commands: [String]? = nil
  var runCommand: (String) -> Void = { _ in }
  var searchRemoteMessages: ((String) async -> [RemoteConversationSearchEntry])? = nil

  @State private var query = ""
  @State private var searchPresented = false
  @State private var messageHits: [RemoteConversationSearchEntry] = []

  var body: some View {
    NavigationStack {
      Group {
        if results.isEmpty && matchingCommands.isEmpty && matchingProjects.isEmpty && messageHits.isEmpty {
          if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            ContentUnavailableView(
              HomeStrings.emptyThreadsTitle,
              systemImage: "bubble.left.and.bubble.right",
              description: Text(HomeStrings.emptyThreadsDescription)
            )
          } else {
            ContentUnavailableView.search(text: query)
          }
        } else {
          List {
            if !matchingCommands.isEmpty {
              Section(NativeShortcutStrings.other) {
                ForEach(matchingCommands, id: \.self) { command in
                  Button(NativeShortcutStrings.commandTitle(command)) { runCommand(command) }
                    .accessibilityIdentifier("native-e2e.search-command.\(command)")
                }
              }
            }
            if !matchingProjects.isEmpty, let openProject {
              Section(ProjectManagementStrings.title) {
                ForEach(matchingProjects) { option in
                  Button {
                    openProject(option)
                    dismiss()
                  } label: {
                    Label {
                      VStack(alignment: .leading, spacing: 2) {
                        Text(option.project.name)
                          .font(.subheadline.weight(.medium))
                          .foregroundStyle(.primary)
                          .lineLimit(1)
                        Text(HomeDeviceName.display(option.host))
                          .font(.caption)
                          .foregroundStyle(.secondary)
                          .lineLimit(1)
                      }
                    } icon: {
                      Image(systemName: "folder")
                        .foregroundStyle(
                          HomeProjectBadgeColor.tint(
                            for: option.project.id,
                            enabled: colorfulProjectBadges,
                            colorScheme: colorScheme
                          )
                        )
                    }
                  }
                  .buttonStyle(.plain)
                  .accessibilityIdentifier("native-e2e.search-project.\(option.project.id)")
                }
              }
            }
            ForEach(results) { item in resultButton(item) }
            if !messageHits.isEmpty {
              Section(HomeStrings.messages) {
                ForEach(messageHits, id: \.itemID) { hit in
                  Button {
                    if let matched = matchingThread(for: hit) {
                      open(matched)
                      dismiss()
                    }
                  } label: {
                    VStack(alignment: .leading, spacing: 2) {
                      Text(hit.title.isEmpty ? hit.projectName : hit.title)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                      Text(hit.excerpt)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    }
                  }
                  .buttonStyle(.plain)
                }
              }
            }
          }
          .listStyle(.plain)
          .poracodeReadableListMargins(700)
        }
      }
      .navigationTitle(searchTitle)
      .navigationBarTitleDisplayMode(.inline)
      .searchable(
        text: $query,
        isPresented: $searchPresented,
        placement: .navigationBarDrawer(displayMode: .always),
        prompt: searchTitle
      )
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .onAppear { if commands != nil { searchPresented = true } }
      .task(id: query) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let searchRemoteMessages, trimmed.count >= 2 else {
          messageHits = []
          return
        }
        try? await Task.sleep(nanoseconds: 250_000_000)
        guard !Task.isCancelled else { return }
        messageHits = await searchRemoteMessages(trimmed)
      }
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button(SettingsUIStrings.done) { dismiss() }
        }
      }
    }
    .tint(Color.primary)
    .poracodeFormSheetSizing()
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
  }

  private var results: [UnifiedThreadListItem] {
    HomeThreadSearchPresentation.results(from: items, query: query)
  }

  private var searchTitle: String {
    commands == nil ? HomeStrings.searchThreads : NativeShortcutStrings.commandTitle("palette.open")
  }

  private var matchingCommands: [String] {
    let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return (commands ?? []).filter {
      search.isEmpty || NativeShortcutStrings.commandTitle($0).localizedCaseInsensitiveContains(search)
    }
  }

  private var matchingProjects: [HomeProjectFilterOption] {
    let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !search.isEmpty, openProject != nil else { return [] }
    return Array(
      projects
        .filter {
          $0.project.id != RemoteProject.homeScopeID
            && ($0.project.name.localizedCaseInsensitiveContains(search)
              || $0.host.localizedCaseInsensitiveContains(search))
        }
        .prefix(8)
    )
  }

  private func matchingThread(for hit: RemoteConversationSearchEntry) -> UnifiedThreadListItem? {
    if let selectedConnectionID {
      return items.first { $0.connectionID == selectedConnectionID && $0.thread.id == hit.threadID }
    }
    return items.first { $0.thread.id == hit.threadID }
  }

  private func resultButton(_ item: UnifiedThreadListItem) -> some View {
    Button {
      open(item)
      dismiss()
    } label: {
      PoracodeThreadRow(
        thread: item.thread,
        projectName: item.project.name,
        hostName: item.hostName,
        hasDraft: hasDraft(item),
        showsRelativeTime: true,
        showsGitBranch: item.thread.worktreePath?.isEmpty == false,
        hasBackgroundActivity: hasBackgroundActivity(item)
      )
    }
    .buttonStyle(.plain)
    .poracodeRowActions {
      Button(RichChatStrings.closeThread, systemImage: "xmark.circle") {
        dismiss()
        DispatchQueue.main.async {
          lifecycle.requestClose(item)
        }
      }
      .disabled(!lifecycle.canClose(item))
      ThreadLifecycleActionsContent(
        thread: item.thread,
        enabled: lifecycle.canOperate(item),
        isBusy: lifecycle.controller.isBusy,
        perform: { action in
          dismiss()
          DispatchQueue.main.async {
            lifecycle.perform(action, on: item)
          }
        }
      )
    }
    .accessibilityLabel(
      ([
        item.thread.title,
        item.project.name,
        HomeDeviceName.display(item.hostName),
        ThreadLifecycleStrings.status(item.thread.status, hasSessionRef: item.thread.sessionRef != nil),
      ] + (hasDraft(item) ? [HomeStrings.unsentDraft] : [])).joined(separator: ", ")
    )
    .accessibilityIdentifier("native-e2e.search-thread.\(item.thread.id)")
  }

  private func hasDraft(_ item: UnifiedThreadListItem) -> Bool {
    drafts.hasDraft(
      for: RichChatComposerDraftKey(
        connectionID: item.connectionID,
        threadID: item.thread.id
      )
    )
  }

}
