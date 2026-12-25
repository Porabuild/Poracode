import SwiftUI

enum HomeThreadSearchScope: String, CaseIterable, Identifiable {
  case all
  case threads
  case messages
  case commands

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: SettingsUIStrings.allShort
    case .threads: SettingsUIStrings.totalThreads
    case .messages: HomeStrings.messages
    case .commands: NativeShortcutStrings.other
    }
  }
}

enum HomeThreadSearchPresentation {
  static let resultLimit = 50

  static func results(
    from items: [UnifiedThreadListItem],
    query: String,
    limit: Int = resultLimit,
    gitSummary: ((UnifiedThreadListItem) -> GitThreadSummary?)? = nil
  ) -> [UnifiedThreadListItem] {
    let normalized = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let filtered =
      normalized.isEmpty
      ? items
      : items.filter { item in
        item.thread.title.localizedCaseInsensitiveContains(normalized)
          || item.project.name.localizedCaseInsensitiveContains(normalized)
          || item.hostName.localizedCaseInsensitiveContains(normalized)
          || HomeDeviceName.display(item.hostName).localizedCaseInsensitiveContains(normalized)
          || (item.thread.worktreeBranch?.localizedCaseInsensitiveContains(normalized) == true)
          || (gitSummary?(item)?.branch.localizedCaseInsensitiveContains(normalized) == true)
      }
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
  var gitSummary: ((UnifiedThreadListItem) -> GitThreadSummary?)? = nil
  var hasBackgroundActivity: (UnifiedThreadListItem) -> Bool = { _ in false }
  var commands: [String]? = nil
  var isCommandPalette: Bool = false
  var runCommand: (String) -> Void = { _ in }
  var searchRemoteMessages: ((String) async -> [RemoteConversationSearchEntry])? = nil
  var openMessageHit: ((RemoteConversationSearchEntry) -> Void)? = nil

  @State private var query = ""
  @State private var scope: HomeThreadSearchScope = .all
  @State private var searchPresented = false
  @State private var messageHits: [RemoteConversationSearchEntry] = []

  private var availableScopes: [HomeThreadSearchScope] {
    var scopes: [HomeThreadSearchScope] = [.all, .threads]
    if searchRemoteMessages != nil { scopes.append(.messages) }
    if !(commands ?? []).isEmpty { scopes.append(.commands) }
    return scopes
  }

  private var visibleCommands: [String] {
    guard scope == .all || scope == .commands else { return [] }
    return matchingCommands
  }

  private var visibleProjects: [HomeProjectFilterOption] {
    guard scope == .all || scope == .threads else { return [] }
    return matchingProjects
  }

  private var visibleThreads: [UnifiedThreadListItem] {
    guard scope == .all || scope == .threads else { return [] }
    return results
  }

  private var visibleMessages: [RemoteConversationSearchEntry] {
    guard scope == .all || scope == .messages else { return [] }
    return messageHits
  }

  private var hasAnyVisibleResult: Bool {
    !visibleThreads.isEmpty || !visibleCommands.isEmpty || !visibleProjects.isEmpty || !visibleMessages.isEmpty
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        if availableScopes.count > 2 {
          scopeBar
          Divider().opacity(0.4)
        }
        Group {
          if !hasAnyVisibleResult {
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
              if !visibleCommands.isEmpty {
                Section(NativeShortcutStrings.other) {
                  ForEach(visibleCommands, id: \.self) { command in
                    Button(NativeShortcutStrings.commandTitle(command)) { runCommand(command) }
                      .accessibilityIdentifier("native-e2e.search-command.\(command)")
                  }
                }
              }
              if !visibleProjects.isEmpty, let openProject {
                Section(ProjectManagementStrings.title) {
                  ForEach(visibleProjects) { option in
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
              ForEach(visibleThreads) { item in resultButton(item) }
              if !visibleMessages.isEmpty {
                Section(HomeStrings.messages) {
                  ForEach(visibleMessages, id: \.itemID) { hit in
                    Button {
                      if let matched = matchingThread(for: hit) {
                        open(matched)
                        dismiss()
                      } else if let openMessageHit {
                        openMessageHit(hit)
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
                      .frame(maxWidth: .infinity, alignment: .leading)
                      .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("native-e2e.search-message.\(hit.itemID)")
                  }
                }
              }
            }
            .listStyle(.plain)
            .poracodeReadableListMargins(700)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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
      .onAppear { if isCommandPalette { searchPresented = true } }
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

  private var scopeBar: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(availableScopes) { candidate in
          let selected = scope == candidate
          Button {
            withAnimation(.snappy(duration: 0.16)) { scope = candidate }
          } label: {
            Text(candidate.title)
              .font(.caption.weight(selected ? .semibold : .medium))
              .foregroundStyle(selected ? Color.primary : .secondary)
              .padding(.horizontal, 12)
              .padding(.vertical, 6)
              .background(
                selected ? Color.primary.opacity(0.12) : Color.primary.opacity(0.05),
                in: Capsule()
              )
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selected ? .isSelected : [])
          .accessibilityIdentifier("native-e2e.search-scope.\(candidate.rawValue)")
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 8)
    }
  }

  private var results: [UnifiedThreadListItem] {
    HomeThreadSearchPresentation.results(from: items, query: query, gitSummary: gitSummary)
  }

  private var searchTitle: String {
    isCommandPalette ? NativeShortcutStrings.commandTitle("palette.open") : HomeStrings.searchThreads
  }

  private var matchingCommands: [String] {
    let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let commands, !commands.isEmpty else { return [] }
    if !isCommandPalette && scope == .all && search.isEmpty { return [] }
    return commands.filter {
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
              || $0.host.localizedCaseInsensitiveContains(search)
              || HomeDeviceName.display($0.host).localizedCaseInsensitiveContains(search))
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
        gitSummary: gitSummary?(item),
        hasDraft: hasDraft(item),
        showsRelativeTime: true,
        showsGitBranch: item.thread.worktreePath?.isEmpty == false,
        hasBackgroundActivity: hasBackgroundActivity(item),
        connectionID: item.connectionID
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
