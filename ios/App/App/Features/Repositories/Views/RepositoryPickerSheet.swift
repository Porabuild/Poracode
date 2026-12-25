import SwiftUI

/// Chooses the repositories of a thread and the branch each one starts from.
struct RepositoryPickerSheet: View {
  struct Configuration {
    let list: ProjectRepositoryList
    /// Repositories already in the thread. They stay.
    var inUse: [WorktreeRepository] = []
    /// Changes can only be copied onto the branch they were made on.
    var withChanges = false
    /// The thread works in the main folders, so there is only a branch to see.
    var branchOnly = false
    /// False when repositories are added to a thread that is already running.
    var isNew = true
  }

  enum Step: Hashable {
    case branch(String)
    case oneBranch
  }

  @Bindable var choices: RepositoryChoices
  let configuration: Configuration
  var isBusy = false
  var failure: String?
  let confirmTitle: ([ProjectRepository]) -> String
  let confirm: () -> Void

  @State private var path: [Step] = []
  @State private var query = ""
  /// Fixed while the sheet is open, so a row never moves under the finger.
  @State private var order: [String] = []

  var body: some View {
    NavigationStack(path: $path) {
      list
        .navigationTitle(RepositoriesStrings.repositories)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(for: Step.self, destination: destination)
        .poracodeBottomBar { confirmBar }
    }
    .tint(.primary)
    .task(id: repositories.map(\.id)) {
      if order.isEmpty { order = initialOrder }
      if !configuration.branchOnly, !configuration.withChanges { await choices.load(repositories) }
    }
  }

  private var list: some View {
    List {
      if repositories.isEmpty {
        Text(RepositoriesStrings.noneFound)
          .foregroundStyle(.secondary)
          .repositoryRow()
      }
      ForEach(visible) { repository in
        RepositoryPickerRow(
          repository: repository,
          state: rowState(repository),
          base: configuration.branchOnly
            ? .ready(name: repository.currentBranch ?? "", ref: "")
            : choices.base(for: repository, withChanges: configuration.withChanges),
          canChangeBranch: !configuration.withChanges && !configuration.branchOnly,
          toggle: {
            choices.toggle(
              repository, in: configuration.list, isNew: configuration.isNew)
          },
          chooseBranch: { path.append(.branch(repository.id)) }
        )
        .repositoryRow()
      }
      if showsOneBranch {
        Button { path.append(.oneBranch) } label: {
          HStack(spacing: 12) {
            Image(systemName: "arrow.triangle.branch").foregroundStyle(.secondary)
            Text(RepositoriesStrings.useOneBranch)
            Spacer(minLength: 8)
            Image(systemName: "chevron.right")
              .font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .repositoryRow()
        .accessibilityIdentifier("repositories.one-branch")
      }
      if let failure {
        Text(failure).font(.footnote).foregroundStyle(.red).repositoryRow()
      }
    }
    .poracodeGroupedListTheme()
    .poracodeDrawerListStyle()
    .searchable(
      text: $query, placement: .navigationBarDrawer(displayMode: .always),
      prompt: Text(RepositoriesStrings.searchPrompt(repositories.count)))
  }

  private var confirmBar: some View {
    RepositoryConfirmBar(title: confirmTitle(selected), isBusy: isBusy, confirm: confirm)
      .disabled(!canConfirm)
      .accessibilityIdentifier("repositories.confirm")
  }

  @ViewBuilder
  private func destination(_ step: Step) -> some View {
    switch step {
    case .branch(let id):
      if let repository = repositories.first(where: { $0.id == id }) {
        RepositoryBranchPicker(
          title: repository.name,
          branches: choices.branches[id],
          selected: choices.base(for: repository, withChanges: false).name,
          select: {
            choices.setBase($0, for: id)
            path = []
          },
          retry: { Task { await choices.load([repository], refresh: true) } }
        )
      }
    case .oneBranch:
      SharedBranchPicker(
        branches: RepositorySelectionRules.sharedBranches(
          oneBranchTargets.map { choices.branches[$0.id]?.list }),
        total: oneBranchTargets.count,
        select: {
          choices.useOneBranch($0, for: oneBranchTargets)
          path = []
        })
    }
  }

  // MARK: State

  private var inUseIDs: Set<String> { Set(configuration.inUse.map(\.id)) }

  private var repositories: [ProjectRepository] {
    if configuration.branchOnly {
      return configuration.list.repositories.filter { !$0.hidden }
    }
    return RepositorySelectionRules.choosable(configuration.list)
  }

  private var selectedIDs: Set<String> {
    choices.selected(in: configuration.list, isNew: configuration.isNew)
      .subtracting(inUseIDs)
  }

  private var selected: [ProjectRepository] { repositories.filter { selectedIDs.contains($0.id) } }

  private var initialOrder: [String] {
    RepositorySelectionRules.pickerOrder(repositories, locked: inUseIDs, selected: selectedIDs)
      .map(\.id)
  }

  private var visible: [ProjectRepository] {
    let rank = Dictionary(
      (order.isEmpty ? initialOrder : order).enumerated().map { ($0.element, $0.offset) },
      uniquingKeysWith: { a, _ in a })
    let ordered = repositories.sorted { (rank[$0.id] ?? .max) < (rank[$1.id] ?? .max) }
    return RepositorySelectionRules.matching(ordered, query: query)
  }

  private var oneBranchTargets: [ProjectRepository] {
    selected.isEmpty
      ? repositories.filter { $0.state == .ready && !inUseIDs.contains($0.id) } : selected
  }

  private var showsOneBranch: Bool {
    !configuration.branchOnly && !configuration.withChanges && query.isEmpty
      && oneBranchTargets.count > 1
  }

  private func rowState(_ repository: ProjectRepository) -> RepositoryPickerRow.State {
    if let checkout = configuration.inUse.first(where: { $0.id == repository.id }) {
      return .inUse(branch: checkout.branch)
    }
    if repository.state != .ready { return .unavailable }
    if configuration.branchOnly { return .shown }
    if configuration.isNew, repository.isRoot { return .fixed }
    return selectedIDs.contains(repository.id) ? .selected : .available
  }

  /// What confirming uses, which may be a root that is not listed.
  private var starting: [ProjectRepository] {
    choices.starting(in: configuration.list, isNew: configuration.isNew)
      .filter { !inUseIDs.contains($0.id) }
  }

  private var canConfirm: Bool {
    if configuration.branchOnly { return true }
    return !isBusy && !starting.isEmpty
      && !starting.contains { choices.base(for: $0, withChanges: configuration.withChanges).isBroken }
  }
}

/// The one action of a repository sheet. Its background is solid, so rows that
/// scroll under it never show through the button.
struct RepositoryConfirmBar: View {
  let title: String
  let isBusy: Bool
  let confirm: () -> Void

  @Environment(\.poracodePalette) private var palette

  var body: some View {
    Button(action: confirm) {
      HStack(spacing: 8) {
        if isBusy { ProgressView().controlSize(.small) }
        Text(title).lineLimit(1)
      }
      .frame(maxWidth: .infinity, minHeight: 32)
    }
    .poracodeGlassButtonStyle()
    .controlSize(.large)
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .background(palette.background.ignoresSafeArea(edges: .bottom))
  }
}

struct RepositoryPickerRow: View {
  enum State: Equatable {
    case selected, available, unavailable, shown
    /// Part of every new thread. Only its branch can change.
    case fixed
    case inUse(branch: String)

    var isChecked: Bool {
      switch self {
      case .selected, .fixed, .inUse: true
      case .available, .unavailable, .shown: false
      }
    }

    var canToggle: Bool { self == .selected || self == .available }
  }

  let repository: ProjectRepository
  let state: State
  let base: RepositoryBase
  let canChangeBranch: Bool
  let toggle: () -> Void
  let chooseBranch: () -> Void

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    let layout = dynamicTypeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
    layout {
      name.frame(maxWidth: .infinity, alignment: .leading)
      trailing
    }
    .frame(minHeight: 44)
  }

  @ViewBuilder
  private var name: some View {
    if state == .shown {
      label
    } else if state == .fixed {
      // Not a button, so VoiceOver reads it as selected and offers no action.
      label
        .accessibilityAddTraits(.isSelected)
        .accessibilityIdentifier("repositories.row.\(repository.name)")
    } else {
      Button(action: toggle) { label }
        .buttonStyle(.plain)
        .disabled(!state.canToggle)
        .accessibilityAddTraits(state.isChecked ? .isSelected : [])
        .accessibilityIdentifier("repositories.row.\(repository.name)")
    }
  }

  private var label: some View {
    HStack(spacing: 12) {
      if state != .shown {
        Image(systemName: state.isChecked ? "checkmark.circle.fill" : "circle")
          .font(.title3)
          .foregroundStyle(state == .selected ? .primary : .tertiary)
          .accessibilityHidden(true)
      }
      // Large text puts the note on its own line instead of cutting it off.
      let isLarge = dynamicTypeSize.isAccessibilitySize
      let layout = isLarge
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
        : AnyLayout(HStackLayout(spacing: 12))
      layout {
        Text(repository.name)
          .foregroundStyle(state == .unavailable ? .secondary : .primary)
          .lineLimit(isLarge ? 3 : 1)
        if let note {
          Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(isLarge ? nil : 1)
        }
      }
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder
  private var trailing: some View {
    switch state {
    case .unavailable:
      EmptyView()
    case .inUse(let branch):
      branchText(branch)
    case .selected, .available, .shown, .fixed:
      if canChangeBranch {
        Button(action: chooseBranch) {
          HStack(spacing: 6) {
            branchText(RepositoriesStrings.base(base), isProblem: base.isBroken)
            Image(systemName: "chevron.right")
              .font(.caption2.weight(.semibold)).foregroundStyle(.tertiary)
          }
          .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
          RepositoriesStrings.branchOf(repository.name, RepositoriesStrings.base(base)))
      } else {
        branchText(RepositoriesStrings.base(base), isProblem: base.isBroken)
      }
    }
  }

  private func branchText(_ text: String, isProblem: Bool = false) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(isProblem ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
      .lineLimit(1)
      .truncationMode(.middle)
  }

  private var note: String? {
    switch state {
    case .inUse: RepositoriesStrings.inUse
    case .unavailable: RepositoriesStrings.notReady(repository.state)
    case .selected, .available, .shown, .fixed: nil
    }
  }
}

private struct RepositoryBranchPicker: View {
  let title: String
  let branches: RepositoryChoices.Branches?
  let selected: String
  let select: (String) -> Void
  let retry: () -> Void

  @State private var query = ""

  var body: some View {
    List {
      if let list = branches?.list {
        rows(list.branches.filter { !$0.isRemote }, title: RepositoriesStrings.local)
        rows(remoteOnly(list), title: RepositoriesStrings.remote)
      } else if branches?.hasReadError == true {
        Text(RepositoriesStrings.couldNotReadBranches).foregroundStyle(.secondary).repositoryRow()
        Button(ProjectWorkspaceStrings.retry, action: retry).repositoryRow()
      } else {
        ProgressView().frame(maxWidth: .infinity).repositoryRow()
      }
    }
    .poracodeGroupedListTheme()
    .poracodeDrawerListStyle()
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(.inline)
    .searchable(
      text: $query, placement: .navigationBarDrawer(displayMode: .always),
      prompt: Text(RepositoriesStrings.searchBranches))
  }

  /// A branch that also exists here is listed once.
  private func remoteOnly(_ list: ProjectGitBranchList) -> [ProjectGitBranchInfo] {
    let local = Set(list.branches.filter { !$0.isRemote }.map(\.name))
    return list.branches.filter { $0.isRemote && !local.contains($0.name) }
  }

  @ViewBuilder
  private func rows(_ branches: [ProjectGitBranchInfo], title: String) -> some View {
    let matching = branches.filter {
      query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)
    }
    if !matching.isEmpty {
      Section(title) {
        ForEach(matching) { branch in
          Button { select(RepositoryBranchRef.qualifiedName(branch) ?? branch.name) } label: {
            HStack(spacing: 12) {
              Text(branch.name).lineLimit(2)
              Spacer(minLength: 8)
              if branch.name == selected { Image(systemName: "checkmark") }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(branch.name == selected ? .isSelected : [])
          .repositoryRow()
        }
      }
    }
  }
}

private struct SharedBranchPicker: View {
  let branches: [RepositorySelectionRules.SharedBranch]
  let total: Int
  let select: (String) -> Void

  @State private var query = ""

  var body: some View {
    List {
      ForEach(branches.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }) {
        branch in
        Button { select(branch.name) } label: {
          HStack(spacing: 12) {
            Text(branch.name).lineLimit(2)
            Spacer(minLength: 8)
            Text(RepositoriesStrings.inRepositories(branch.count, of: total))
              .font(.footnote).foregroundStyle(.secondary)
          }
          .frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .repositoryRow()
      }
    }
    .poracodeGroupedListTheme()
    .poracodeDrawerListStyle()
    .navigationTitle(RepositoriesStrings.useOneBranch)
    .navigationBarTitleDisplayMode(.inline)
    .searchable(
      text: $query, placement: .navigationBarDrawer(displayMode: .always),
      prompt: Text(RepositoriesStrings.searchBranches))
  }
}

extension View {
  /// List rows of the repository screens: gaps and tone, no divider lines.
  func repositoryRow() -> some View {
    listRowSeparator(.hidden).poracodeDrawerRowSurface()
  }
}
