import Foundation

/// Text of the repository screens, translated in `Repositories.xcstrings`.
enum RepositoriesStrings {
  static var repositories: String { localized("repositories", "Repositories") }
  static var noneFound: String { localized("noneFound", "No repositories found") }
  static var useOneBranch: String { localized("useOneBranch", "Use one branch") }
  static var searchRepos: String { localized("searchRepos", "Search repos") }
  static func searchCount(_ count: String) -> String {
    format("searchCount", "Search %@ repos", count)
  }
  static var searchBranches: String { localized("searchBranches", "Search branches") }
  static var couldNotReadBranches: String { localized("couldNotReadBranches", "Couldn't read branches") }
  static var inUse: String { localized("inUse", "In use") }
  static var folderStays: String { localized("folderStays", "Folder stays") }
  static var folderNotFound: String { localized("folderNotFound", "Folder not found") }
  static var notDownloaded: String { localized("notDownloaded", "Not downloaded") }
  static var notDownloadedHint: String { localized("notDownloadedHint", "Not downloaded. Run git submodule update in the project folder.") }
  static var chooseBranch: String { localized("chooseBranch", "Choose a branch") }
  static func branchNotFound(_ branchName: String) -> String {
    format("branchNotFound", "%@ not found", branchName)
  }
  static func branchOfNamed(_ name: String, _ branch: String) -> String {
    format("branchOfNamed", "Branch of %1$@: %2$@", name, branch)
  }
  static var chooseRepositories: String { localized("chooseRepositories", "Choose repositories") }
  static func needsBranch(_ blockedNames: String) -> String {
    format("needsBranch", "%@ needs a branch", blockedNames)
  }
  static func namesFrom(_ names: String, _ branch: String) -> String {
    format("namesFrom", "%1$@ from %2$@", names, branch)
  }
  static func namesFromCount(_ names: String, _ count: String) -> String {
    format("namesFromCount", "%1$@ from %2$@ branches", names, count)
  }
  static func reposOnBranches(_ repositoryCount: String, _ branchCount: String) -> String {
    format("reposOnBranches", "%1$@ repos on %2$@ branches", repositoryCount, branchCount)
  }
  static func reposOnBranch(_ count: Int, _ branch: String) -> String {
    format("reposOnBranch", "%1$lld repos on %2$@", count, branch)
  }
  static func namesOn(_ names: String, _ branch: String) -> String {
    format("namesOn", "%1$@ on %2$@", names, branch)
  }
  static func addNames(_ names: String) -> String {
    format("addNames", "Add %@", names)
  }
  static var changeRepos: String { localized("changeRepos", "Change repos") }
  static var tryAgain: String { localized("tryAgain", "Try again") }
  static func problemNotFound(_ name: String, _ branch: String) -> String {
    format("problemNotFound", "%1$@: %2$@ not found", name, branch)
  }
  static func problemUnreadable(_ name: String) -> String {
    format("problemUnreadable", "%@: couldn't read the branches", name)
  }
  static func problemChoose(_ name: String) -> String {
    format("problemChoose", "%@: choose a branch", name)
  }
  static var searchFailed: String { localized("searchFailed", "Couldn't look for repositories in this folder.") }
  static var truncated: String { localized("truncated", "This folder is too large to search completely. Add missing repositories yourself.") }
  static func addToThread(_ name: String) -> String {
    format("addToThread", "Add %@ to this thread?", name)
  }
  static var notNow: String { localized("notNow", "Not now") }
  static var notPushed: String { localized("notPushed", "This work has not been pushed.") }
  static func uncheckedNamed(_ name: String) -> String {
    format("uncheckedNamed", "Couldn't check %@ for work that has not been pushed.", name)
  }
  static var unchecked: String { localized("unchecked", "Couldn't check for work that has not been pushed.") }
  static var deleteWorktree: String { localized("deleteWorktree", "Delete worktree") }
  static var allRepos: String { localized("allRepos", "All repos") }
  static func onInstead(_ currentBranch: String, _ branch: String) -> String {
    format("onInstead", "On %1$@ instead of %2$@.", currentBranch, branch)
  }
  static func detachedInstead(_ branch: String) -> String {
    format("detachedInstead", "On a detached HEAD instead of %@.", branch)
  }
  static var restoreBranch: String { localized("restoreBranch", "Restore branch") }
  static func couldNotReadChanges(_ name: String) -> String {
    format("couldNotReadChanges", "Couldn't read changes in %@.", name)
  }
  static var noChanges: String { localized("noChanges", "No changes in any repository") }
  static var noneToShow: String { localized("noneToShow", "No repositories to show") }
  static var chooseToCommit: String { localized("chooseToCommit", "Choose a repository to commit") }
  static var rewindSummary: String { localized("rewindSummary", "Files go back in these repositories. Commits stay.") }
  static func addedLater(_ names: String) -> String {
    format("addedLater", "Added later and left as they are: %@", names)
  }
  static var repositoryDescription: String { localized("repositoryDescription", "Description") }
  static var baseBranch: String { localized("baseBranch", "Base branch") }
  static var defaultBranch: String { localized("defaultBranch", "Repository default branch") }
  static var hideFromGit: String { localized("hideFromGit", "Hide from Git") }
  static var hidden: String { localized("hidden", "Hidden") }
  static var local: String { localized("local", "Local") }
  static var remote: String { localized("remote", "Remote") }
  static var commit: String { localized("commit", "Commit") }
  static var uncertain: String {
    localized("uncertain", "The host didn't confirm this. Try again to finish it.")
  }
  static var moveThread: String { localized("moveThread", "Move thread") }
  static var moveTitle: String { localized("moveTitle", "Move to a worktree?") }
  static var changesMove: String {
    localized("changesMove", "These changes move with the thread.")
  }
  static func movedTo(_ branch: String) -> String {
    format("movedTo", "Moved the thread to a new worktree on \"%@\".", branch)
  }
  static func changesKept(_ names: String) -> String {
    format("changesKept", "Changes also remain in the original folder of %@.", names)
  }
  static func changesUnreadable(_ names: String) -> String {
    format("changesUnreadable", "%@: couldn't read changes", names)
  }
  static var removalRefused: String {
    localized("removalRefused", "Nothing was deleted. Some work has not been pushed.")
  }

  static func commits(_ count: Int) -> String { format("commits", "%lld commits", count) }
  static func changedFiles(_ count: Int) -> String {
    format("changedFiles", "%lld changed files", count)
  }
  static func inRepositories(_ count: Int, of total: Int) -> String {
    format("inRepositories", "in %1$lld of %2$lld repos", count, total)
  }

  // MARK: Composed text

  static func searchPrompt(_ count: Int) -> String {
    count > RepositorySelectionRules.searchCountThreshold ? searchCount(String(count)) : searchRepos
  }

  static func notReady(_ state: ProjectRepository.State) -> String {
    state == .missing ? folderNotFound : notDownloaded
  }

  static func base(_ base: RepositoryBase) -> String {
    switch base {
    case .ready(let name, _), .loading(let name): name
    case .missing(let name): branchNotFound(name)
    case .unreadable: couldNotReadBranches
    case .none: chooseBranch
    }
  }

  static func branchOf(_ name: String, _ branch: String) -> String { branchOfNamed(name, branch) }

  /// `Commit · api`, so the button names the one repository it commits to.
  static func commit(to name: String) -> String { "\(commit) · \(name)" }

  static func drift(from branch: String, to current: String?) -> String {
    RepositoryBranchRef.checkedOut(current).map { onInstead($0, branch) } ?? detachedInstead(branch)
  }

  /// `2 commits, 3 changed files`, then `· Folder stays` if it is kept.
  static func risk(_ repository: WorktreeRemovalRepository) -> String {
    let work = [
      repository.unpushed > 0 ? commits(repository.unpushed) : nil,
      repository.uncommitted > 0 ? changedFiles(repository.uncommitted) : nil,
    ].compactMap { $0 }.joined(separator: ", ")
    return repository.kept ? "\(work) · \(folderStays)" : work
  }

  static func removal(_ findings: WorktreeRemovalFindings) -> String? {
    if let failure = findings.failure {
      return failure.repositoryName.map(uncheckedNamed) ?? unchecked
    }
    let lines =
      (findings.atRisk.isEmpty ? [] : [notPushed])
      + findings.atRisk.map { "\($0.name): \(risk($0))" }
      + findings.kept.map { "\($0.name): \(folderStays)" }
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
  }

  static func message(_ error: any Error) -> String {
    if let problem = error as? RepositoryLaunchProblem {
      switch problem {
      case .nothingSelected: return chooseRepositories
      case .searchFailed: return searchFailed
      case .base(let name, let base):
        switch base {
        case .missing(let branch): return problemNotFound(name, branch)
        case .unreadable, .loading: return problemUnreadable(name)
        case .none, .ready: return problemChoose(name)
        }
      }
    }
    switch error as? RepositoryFailure ?? .unavailable {
    // The host's sentence names the repository and the reason.
    case .rejected(_, let message) where !message.isEmpty: return message
    case .uncertain: return uncertain
    case .rejected, .unavailable, .unsupported: return GitOperationsStrings.unavailable
    }
  }

  private static func localized(_ key: String, _ fallback: String) -> String {
    NSLocalizedString(
      "repositories.\(key)", tableName: "Repositories", bundle: .main, value: fallback, comment: "")
  }

  private static func format(
    _ key: String, _ fallback: String, _ arguments: any CVarArg...
  ) -> String {
    String(format: localized(key, fallback), locale: .current, arguments: arguments)
  }
}
