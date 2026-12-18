import SwiftUI

extension HomeQuickComposeView {
  var branchPicker: some View {
    List {
      if draft.loadingBranches {
        HStack {
          Spacer()
          ProgressView()
          Spacer()
        }
        .poracodeDrawerRowSurface()
      }

      if !filteredBranchOptions.isEmpty {
        Section(GitOperationsStrings.branches) {
          ForEach(filteredBranchOptions) { branch in
            branchRow(branch, worktree: draft.worktreeOptions.first { $0.branch == branch.name })
          }
        }
      }
      if draft.branchOptions.isEmpty, !draft.worktreeOptions.isEmpty {
        Section(GitOperationsStrings.worktrees) {
          ForEach(draft.worktreeOptions) { worktree in worktreeRow(worktree) }
        }
      }

      if let failure = draft.failureMessage {
        Text(failure)
          .font(.caption)
          .foregroundStyle(.red)
          .poracodeDrawerRowSurface()
      }

      if draft.worktreeSelection == .branch {
        Section {
          if draft.creatingBranch {
            HStack {
              TextField(GitOperationsStrings.branchName, text: $draft.newBranchName)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit { Task { await createBranch() } }
              Button(GitOperationsStrings.createBranch) {
                Task { await createBranch() }
              }
              .disabled(draft.newBranchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .poracodeDrawerRowSurface()
          } else {
            Button {
              draft.creatingBranch = true
            } label: {
              Label(GitOperationsStrings.createBranch, systemImage: "plus")
                .foregroundStyle(.primary)
            }
            .buttonStyle(.plain)
            .poracodeDrawerRowSurface()
          }
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeDrawerListStyle()
    .environment(\.defaultMinListRowHeight, 56)
    .navigationTitle(HomeStrings.branch)
    .navigationBarTitleDisplayMode(.inline)
    .searchable(text: $draft.branchSearch)
    .task(id: draft.projectID) { await loadBranches() }
  }

  func branchRow(_ branch: ProjectGitBranchInfo, worktree: ProjectGitWorktreeInfo?) -> some View {
    Button {
      Task { await selectBranch(branch, worktree: worktree) }
    } label: {
      HStack(spacing: 12) {
        if draft.switchingBranch == branch.name {
          ProgressView().controlSize(.small).frame(width: 18, height: 18)
        } else {
          Image(
            systemName: worktree == nil
              ? (branch.isRemote ? "globe" : "point.3.connected.trianglepath.dotted")
              : "arrow.triangle.branch"
          )
          .frame(width: 18)
          .foregroundStyle(.secondary)
        }
        Text(branch.name).foregroundStyle(.primary).lineLimit(1)
        Spacer()
        if selectedBranchLabel == branch.name {
          Image(systemName: "checkmark").foregroundStyle(.primary)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(draft.switchingBranch != nil)
    .poracodeDrawerRowSurface()
  }

  func worktreeRow(_ worktree: ProjectGitWorktreeInfo) -> some View {
    Button {
      selectWorktree(worktree)
    } label: {
      HStack(spacing: 12) {
        Image(systemName: "arrow.triangle.branch")
          .frame(width: 18)
          .foregroundStyle(.secondary)
        Text(worktree.branch).foregroundStyle(.primary).lineLimit(1)
        Spacer()
        if draft.branchSelection?.worktreePath == worktree.path {
          Image(systemName: "checkmark").foregroundStyle(.primary)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .poracodeDrawerRowSurface()
  }

  var enabledMcpCount: Int {
    HomeComposerMCP.allCases.filter(mcpEnabled).count
  }

  func mcpBinding(_ option: HomeComposerMCP) -> Binding<Bool> {
    Binding(
      get: { mcpEnabled(option) },
      set: { setMCP(option, enabled: $0) }
    )
  }

  func setMCP(_ option: HomeComposerMCP, enabled: Bool) {
    guard ownsCurrentConnection, effectiveConfiguration != nil else { return }
    var configuration = composerControlsBinding.wrappedValue
    switch option {
    case .browser: configuration.browserMcp = enabled
    case .crossagents: configuration.crossagentMcp = enabled
    case .chrome: configuration.chromeMcp = enabled
    case .computerUse: configuration.computerUse = enabled
    }
    composerControlsBinding.wrappedValue = configuration
  }

  func mcpEnabled(_ option: HomeComposerMCP) -> Bool {
    let configuration = effectiveConfiguration
    return switch option {
    case .browser: configuration?.browserMcp ?? false
    case .crossagents: configuration?.crossagentMcp ?? false
    case .chrome: configuration?.chromeMcp ?? false
    case .computerUse: configuration?.computerUse ?? false
    }
  }

  var selectedBranchLabel: String {
    draft.branchSelection?.branch
      ?? draft.branchOptions.first(where: \.current)?.name
      ?? currentBranch
      ?? HomeStrings.branch
  }

  var filteredBranchOptions: [ProjectGitBranchInfo] {
    let query = draft.branchSearch.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return draft.branchOptions }
    return draft.branchOptions.filter { $0.name.localizedCaseInsensitiveContains(query) }
  }
}
