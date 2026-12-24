import Foundation

struct HomeWorktreeThreadGroup: Identifiable, Sendable, Equatable {
  let id: String
  let connectionID: ClientConnectionID
  let hostName: String
  let project: RemoteProject
  let worktreePath: String
  let worktreeBranch: String
  let threads: [UnifiedThreadListItem]

  var updatedAt: String {
    threads.map(\.thread.updatedAt).max() ?? ""
  }

  var collapsedStatusTone: HomeWorktreeStatusTone? {
    collapsedStatusTone(hasBackgroundActivity: { _ in false })
  }

  func collapsedStatusTone(hasBackgroundActivity: (UnifiedThreadListItem) -> Bool) -> HomeWorktreeStatusTone? {
    if threads.contains(where: { !$0.thread.isDone && $0.thread.status == "finished" && !hasBackgroundActivity($0) }) {
      return .finished
    }
    if threads.contains(where: { !$0.thread.isDone && ["working", "idle", "finished"].contains($0.thread.status)
      && ($0.thread.status == "working" || hasBackgroundActivity($0)) }) {
      return .working
    }
    return nil
  }
}

struct HomeConversationThreadGroup: Identifiable, Sendable, Equatable {
  let id: String
  let connectionID: ClientConnectionID
  let hostName: String
  let project: RemoteProject
  let groupID: String
  let groupName: String
  let threads: [UnifiedThreadListItem]

  var updatedAt: String {
    threads.map(\.thread.updatedAt).max() ?? ""
  }
}

enum HomeWorktreeStatusTone: Sendable, Equatable {
  case finished
  case working
}

enum HomeThreadListEntry: Identifiable, Sendable, Equatable {
  case thread(UnifiedThreadListItem)
  case worktree(HomeWorktreeThreadGroup)
  case conversation(HomeConversationThreadGroup)

  var id: String {
    switch self {
    case .thread(let item): item.id
    case .worktree(let group): group.id
    case .conversation(let group): group.id
    }
  }

  var isPinned: Bool {
    switch self {
    case .thread(let item): item.thread.isStarred
    case .worktree(let group): group.threads.contains { $0.thread.isStarred }
    case .conversation(let group): group.threads.contains { $0.thread.isStarred }
    }
  }
}

enum HomeThreadListStatus: String {
  case active
  case done
}

struct HomeThreadListScope {
  let active: [UnifiedThreadListItem]
  let done: [UnifiedThreadListItem]
  let isProjectFiltered: Bool

  init(workspaceThreads: [UnifiedThreadListItem], projectIDs: Set<String>) {
    let scoped = HomeThreadListPresentation.filter(workspaceThreads, searchText: "", projectIDs: projectIDs)
    active = scoped.filter { !$0.thread.isDone }
    done = scoped.filter { $0.thread.isDone }.sorted {
      $0.thread.updatedAt == $1.thread.updatedAt ? $0.id < $1.id : $0.thread.updatedAt > $1.thread.updatedAt
    }
    isProjectFiltered = !projectIDs.isEmpty
  }

  subscript(status: HomeThreadListStatus) -> [UnifiedThreadListItem] {
    status == .done ? done : active
  }

  func emptyMessage(status: HomeThreadListStatus, isSplit: Bool) -> (title: String, detail: String?) {
    if !isSplit && status == .done {
      return (HomeStrings.noDoneThreads, isProjectFiltered ? HomeStrings.adjustProjectFilter : nil)
    }
    if isProjectFiltered {
      return (HomeStrings.noMatchingThreads, HomeStrings.adjustProjectFilter)
    }
    if !isSplit && !done.isEmpty {
      return (HomeStrings.noActiveThreads, HomeStrings.showDoneThreadsHint)
    }
    return (HomeStrings.emptyThreadsTitle, HomeStrings.emptyThreadsDescription)
  }
}

enum HomeThreadListPresentation {
  /// First unpinned entry after the leading pinned ones; nil when only one kind is listed.
  static func pinnedGapEntryID(in entries: [HomeThreadListEntry]) -> String? {
    guard entries.first?.isPinned == true else { return nil }
    return entries.first { !$0.isPinned }?.id
  }

  static func keyboardOrder(
    from items: [UnifiedThreadListItem], currentID: String, groupsDone: Bool = true,
    workspaceWide: Bool = false
  ) -> [String] {
    guard let current = items.first(where: { $0.id == currentID }) else { return [] }
    let scoped = workspaceWide ? items : items.filter {
      $0.connectionID == current.connectionID && $0.project.id == current.project.id
    }
    let active = entries(from: scoped.filter { !$0.thread.isDone })
    let doneThreads = scoped.filter { $0.thread.isDone }
    let done = groupsDone ? entries(from: doneThreads) : doneThreads.map(HomeThreadListEntry.thread)
    return (active + done).flatMap { entry in
      switch entry {
      case .thread(let item): [item.id]
      case .worktree(let group): group.threads.map(\.id)
      case .conversation(let group): group.threads.map(\.id)
      }
    }
  }

  /// Mirrors the compact PWA's two-pass grouping: multi-thread worktrees win,
  /// then provider-handoff groups collect the remaining threads. Composite
  /// keys prevent a path or group id from crossing a host/project boundary.
  static func entries(from items: [UnifiedThreadListItem]) -> [HomeThreadListEntry] {
    let grouped = Dictionary(
      grouping: items.compactMap { item -> (GroupKey, UnifiedThreadListItem)? in
        guard let path = item.thread.worktreePath, !path.isEmpty else { return nil }
        return (
          GroupKey(
            connectionID: item.connectionID,
            projectID: item.project.id,
            worktreePath: path
          ),
          item
        )
      }, by: \.0)
    let multiThreadGroups = grouped.compactMapValues { pairs -> [UnifiedThreadListItem]? in
      let values = pairs.map(\.1)
      return values.count >= 2 ? values : nil
    }

    let worktreeGroupedItemIDs = Set(multiThreadGroups.values.flatMap { $0.map(\.id) })
    let conversationPairs = items.compactMap {
      item -> (ConversationGroupKey, UnifiedThreadListItem)? in
      guard !worktreeGroupedItemIDs.contains(item.id),
        let groupID = item.thread.groupId?.nilIfEmpty
      else { return nil }
      return (
        ConversationGroupKey(
          connectionID: item.connectionID,
          projectID: item.project.id,
          groupID: groupID
        ),
        item
      )
    }
    let conversationGroups = Dictionary(grouping: conversationPairs, by: \.0)
      .compactMapValues { pairs -> [UnifiedThreadListItem]? in
        let values = pairs.map(\.1)
        return values.count >= 2 ? values : nil
      }

    var emittedWorktrees = Set<GroupKey>()
    var emittedConversations = Set<ConversationGroupKey>()
    var result: [HomeThreadListEntry] = []
    for item in items {
      if let path = item.thread.worktreePath, !path.isEmpty {
        let key = GroupKey(
          connectionID: item.connectionID,
          projectID: item.project.id,
          worktreePath: path
        )
        if let members = multiThreadGroups[key] {
          guard emittedWorktrees.insert(key).inserted else { continue }
          result.append(
            .worktree(
              HomeWorktreeThreadGroup(
                id: "worktree:\(key.connectionID.rawValue):\(key.projectID):\(key.worktreePath)",
                connectionID: item.connectionID,
                hostName: item.hostName,
                project: item.project,
                worktreePath: path,
                worktreeBranch: item.thread.worktreeBranch?.nilIfEmpty ?? path,
                threads: members
              )
            )
          )
          continue
        }
      }
      if let groupID = item.thread.groupId?.nilIfEmpty {
        let key = ConversationGroupKey(
          connectionID: item.connectionID,
          projectID: item.project.id,
          groupID: groupID
        )
        if let members = conversationGroups[key] {
          guard emittedConversations.insert(key).inserted else { continue }
          result.append(
            .conversation(
              HomeConversationThreadGroup(
                id: "conversation:\(key.connectionID.rawValue):\(key.projectID):\(groupID)",
                connectionID: item.connectionID,
                hostName: item.hostName,
                project: item.project,
                groupID: groupID,
                groupName: item.thread.groupName?.nilIfEmpty ?? item.thread.title,
                threads: members
              )
            )
          )
          continue
        }
      }
      result.append(.thread(item))
    }
    return result
  }

  static func filter(
    _ items: [UnifiedThreadListItem],
    searchText: String,
    projectIDs: Set<String>
  ) -> [UnifiedThreadListItem] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    return items.filter { item in
      let projectKey = projectIdentity(item)
      guard projectIDs.isEmpty || projectIDs.contains(projectKey) else { return false }
      guard !query.isEmpty else { return true }
      return item.thread.title.localizedCaseInsensitiveContains(query)
        || item.thread.groupName?.localizedCaseInsensitiveContains(query) == true
        || item.project.name.localizedCaseInsensitiveContains(query)
        || item.hostName.localizedCaseInsensitiveContains(query)
        || item.thread.worktreeBranch?.localizedCaseInsensitiveContains(query) == true
    }
  }

  static func projectIdentity(_ item: UnifiedThreadListItem) -> String {
    "\(item.connectionID.rawValue):\(item.project.id)"
  }

  private struct GroupKey: Hashable {
    let connectionID: ClientConnectionID
    let projectID: String
    let worktreePath: String
  }

  private struct ConversationGroupKey: Hashable {
    let connectionID: ClientConnectionID
    let projectID: String
    let groupID: String
  }
}

enum HomeDeviceName {
  static func display(_ label: String) -> String {
    let prefixes = ["Poracode on ", "Pora.code on ", "Lightcode on "]
    for prefix in prefixes where label.lowercased().hasPrefix(prefix.lowercased()) {
      let name = String(label.dropFirst(prefix.count))
      return name.isEmpty ? label : name
    }
    return label
  }
}

extension String {
  fileprivate var nilIfEmpty: String? { isEmpty ? nil : self }
}
