import Foundation

/// Whether the composer offers repositories instead of one branch.
enum RepositoryControlKind: Equatable { case choose, branchOnly, none }

/// Which repositories a thread can use, as on the web client.
enum RepositorySelectionRules {
  /// Above this many repositories the user picks, instead of removing most of them.
  static let maximumPreselected = 8
  static let searchCountThreshold = 20

  /// The repository at the project folder, which is part of every thread.
  static func root(_ list: ProjectRepositoryList?) -> ProjectRepository? {
    guard let list, list.layout == .superproject else { return nil }
    return list.repositories.first(where: \.isRoot)
  }

  /// The root when it is listed beside the others: all of them were added, so
  /// they are peers. A root that contains its repositories is not listed.
  static func peerRoot(_ list: ProjectRepositoryList?) -> ProjectRepository? {
    guard let root = root(list), !others(list).contains(where: { $0.source == "found" })
    else { return nil }
    return root
  }

  /// Repositories a user can see, without the project's own one.
  private static func others(_ list: ProjectRepositoryList?) -> [ProjectRepository] {
    guard let list, list.layout != .single else { return [] }
    return list.repositories.filter { !$0.hidden && !$0.isRoot }
  }

  /// Repositories a thread's sheet lists, a peer root first.
  static func choosable(_ list: ProjectRepositoryList?) -> [ProjectRepository] {
    (peerRoot(list).map { [$0] } ?? []) + others(list)
  }

  static func usableCount(_ list: ProjectRepositoryList?) -> Int {
    guard let list else { return 0 }
    return (list.layout == .superproject ? 1 : 0)
      + others(list).count { $0.state == .ready }
  }

  /// A project of separate folders has no checkout of its own, so it can only
  /// use worktrees. A plain folder with one repository has nothing to choose.
  static func controlKind(_ list: ProjectRepositoryList?) -> RepositoryControlKind {
    guard let list, list.layout != .single else { return .none }
    if list.layout == .separate || usableCount(list) >= 2 { return .choose }
    return list.layout == .folder ? .branchOnly : .none
  }

  /// The mode a new thread really uses.
  static func worktreeMode(
    _ mode: HomeComposerWorktree, in list: ProjectRepositoryList?
  ) -> HomeComposerWorktree {
    if controlKind(list) == .branchOnly { return .branch }
    return list?.layout == .separate && mode == .branch ? .worktree : mode
  }

  /// The last thread's repositories, else all of a few, else none. The root is
  /// not a choice, so it is not in here.
  static func defaultSelection(_ list: ProjectRepositoryList) -> Set<String> {
    if root(list) != nil, list.lastSelection == [ProjectRepository.rootID] { return [] }
    let usable = others(list).filter { $0.state == .ready }.map(\.id)
    let last = usable.filter { list.lastSelection?.contains($0) == true }
    if !last.isEmpty { return Set(last) }
    return usable.count <= maximumPreselected ? Set(usable) : []
  }

  /// The root, repositories already in the thread, selected ones, then the rest.
  static func pickerOrder(
    _ repositories: [ProjectRepository], locked: Set<String>, selected: Set<String>
  ) -> [ProjectRepository] {
    let rank = { (id: String) in
      id == ProjectRepository.rootID ? 0 : locked.contains(id) ? 1 : selected.contains(id) ? 2 : 3
    }
    return repositories.enumerated()
      .sorted { (rank($0.element.id), $0.offset) < (rank($1.element.id), $1.offset) }
      .map(\.element)
  }

  static func matching(_ repositories: [ProjectRepository], query: String) -> [ProjectRepository] {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return repositories }
    return repositories.filter {
      $0.name.localizedCaseInsensitiveContains(query)
        || $0.description?.localizedCaseInsensitiveContains(query) == true
    }
  }

  /// As many names as fit, then how many more there are: `api, web-app +5`.
  static func namesLabel(_ names: [String], budget: Int = 24) -> String {
    guard var shown = names.first else { return "" }
    var count = 1
    for name in names.dropFirst() {
      if shown.count + name.count + 2 > budget { break }
      shown += ", \(name)"
      count += 1
    }
    return names.count > count ? "\(shown) +\(names.count - count)" : shown
  }

  struct SharedBranch: Equatable, Identifiable {
    let name: String
    /// How many of the asked repositories have it.
    let count: Int
    var id: String { name }
  }

  /// Branch names over several repositories, the most common first.
  static func sharedBranches(_ lists: [ProjectGitBranchList?]) -> [SharedBranch] {
    var counts: [String: Int] = [:]
    for list in lists {
      for name in Set((list?.branches ?? []).map(\.name)) { counts[name, default: 0] += 1 }
    }
    return counts.map { SharedBranch(name: $0.key, count: $0.value) }
      .sorted { $0.count != $1.count ? $0.count > $1.count : $0.name < $1.name }
  }
}

/// The branch a new worktree of one repository starts from.
enum RepositoryBase: Equatable {
  /// `ref` goes to the host; `name` is what the user reads.
  case ready(name: String, ref: String)
  case loading(name: String)
  case missing(name: String)
  case unreadable(name: String)
  case none

  var name: String {
    switch self {
    case .ready(let name, _), .loading(let name), .missing(let name), .unreadable(let name): name
    case .none: ""
    }
  }

  var ref: String? {
    if case .ready(_, let ref) = self { return ref }
    return nil
  }

  /// A branch that is still being read is not a problem yet.
  var isBroken: Bool {
    switch self {
    case .ready, .loading: false
    case .missing, .unreadable, .none: true
    }
  }

  static func resolve(
    repository: ProjectRepository,
    chosen: String?,
    branches: ProjectGitBranchList?,
    hasReadError: Bool,
    withChanges: Bool,
    projectBase: String? = nil
  ) -> Self {
    // Uncommitted changes can only be copied onto the branch they were made on.
    if withChanges {
      return RepositoryBranchRef.checkedOut(repository.currentBranch)
        .map { .ready(name: $0, ref: $0) } ?? .none
    }
    let current = RepositoryBranchRef.checkedOut(
      branches.flatMap { $0.current.isEmpty ? nil : $0.current } ?? repository.currentBranch)
    let list = branches?.branches
    // As in a project with one repository, a project setting that is gone is ignored.
    let projectBase = projectBase.flatMap { base in
      repository.isRoot && !base.isEmpty
        && list?.contains { $0.name == base || RepositoryBranchRef.qualifiedName($0) == base } != false
        ? base : nil
    }
    let wanted =
      chosen ?? repository.baseBranch ?? projectBase ?? branches?.defaultBranch ?? current ?? ""
    let name = RepositoryBranchRef.localName(wanted, in: list ?? [])
    guard let list else { return hasReadError ? .unreadable(name: name) : .loading(name: name) }
    guard !wanted.isEmpty else { return .none }
    let exists = list.contains {
      $0.name == wanted || $0.name == name || RepositoryBranchRef.qualifiedName($0) == wanted
    }
    return exists
      ? .ready(name: name, ref: RepositoryBranchRef.originRef(wanted, in: list))
      : .missing(name: wanted)
  }
}

/// Maps between a branch and its remote-tracking ref (`src/shared/worktreeBaseRef.ts`).
enum RepositoryBranchRef {
  /// The branch a status or list names. Nil for a detached HEAD.
  static func checkedOut(_ branch: String?) -> String? {
    branch.flatMap { ["", "HEAD", "detached", "(detached)"].contains($0) ? nil : $0 }
  }

  static func qualifiedName(_ branch: ProjectGitBranchInfo) -> String? {
    guard branch.isRemote, let remote = branch.remote, !remote.isEmpty else { return nil }
    return "\(remote)/\(branch.name)"
  }

  static func localName(_ ref: String, in branches: [ProjectGitBranchInfo]) -> String {
    if branches.contains(where: { !$0.isRemote && $0.name == ref }) { return ref }
    if let remote = branches.first(where: { qualifiedName($0) == ref }) { return remote.name }
    return ref.hasPrefix("origin/") ? String(ref.dropFirst("origin/".count)) : ref
  }

  /// A new worktree starts from the remote's copy of a branch when there is one.
  static func originRef(_ name: String, in branches: [ProjectGitBranchInfo]) -> String {
    if branches.contains(where: { qualifiedName($0) == name }) { return name }
    let local = localName(name, in: branches)
    let remotes = branches.filter { $0.isRemote && $0.name == local }
    let origin = remotes.first { ($0.remote ?? "origin") == "origin" }
    return origin.flatMap(qualifiedName) ?? remotes.lazy.compactMap(qualifiedName).first ?? local
  }
}
