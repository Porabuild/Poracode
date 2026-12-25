import SwiftUI

/// The repositories of a project, with the saved text and branch of each.
struct ProjectRepositoriesSettingsView: View {
  @Bindable var session: AppSession
  let project: RemoteProject

  @State private var choices: RepositoryChoices

  init(session: AppSession, project: RemoteProject) {
    self.session = session
    self.project = project
    let projectID = project.id
    _choices = State(
      initialValue: RepositoryChoices(
        loadBranches: session.repositoryBranchLoader { [weak session] in
          session?.projects.first { $0.id == projectID }
        }))
  }

  var body: some View {
    List {
      let entry = session.repositories.entry(project.id)
      if entry?.failure != nil {
        VStack(alignment: .leading, spacing: 8) {
          Text(RepositoriesStrings.searchFailed).foregroundStyle(.secondary)
          Button(ProjectWorkspaceStrings.retry) { Task { await load(refresh: true) } }
            .poracodeSurfaceButtonStyle().controlSize(.small)
        }
        .listRowSeparator(.hidden)
      }
      if let list = entry?.value {
        Section {
          ForEach(list.repositories) { repository in
            NavigationLink {
              RepositorySettingsView(
                session: session, projectID: project.id, repository: repository, choices: choices)
            } label: {
              row(repository)
            }
            .listRowSeparator(.hidden)
          }
          if list.repositories.isEmpty {
            Text(RepositoriesStrings.noneFound).foregroundStyle(.secondary)
          }
        } footer: {
          if list.truncated == true { Text(RepositoriesStrings.truncated) }
        }
      } else if entry?.failure == nil {
        ProgressView().frame(maxWidth: .infinity)
      }
    }
    .listStyle(.insetGrouped)
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .navigationTitle(RepositoriesStrings.repositories)
    .navigationBarTitleDisplayMode(.inline)
    .refreshable { await load(refresh: true) }
    .task(id: session.repositoryReadID(projectID: project.id)) { await load() }
  }

  private func load(refresh: Bool = false) async {
    await session.repositories.loadProject(project.id, refresh: refresh)
  }

  private func row(_ repository: ProjectRepository) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 8) {
        Text(repository.name).foregroundStyle(repository.hidden ? .secondary : .primary)
        if repository.hidden {
          Text(RepositoriesStrings.hidden).font(.caption).foregroundStyle(.secondary)
        }
      }
      if let detail = detail(repository) {
        Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
      }
    }
    .frame(minHeight: 44)
    .accessibilityElement(children: .combine)
  }

  private func detail(_ repository: ProjectRepository) -> String? {
    if repository.state != .ready { return RepositoriesStrings.notReady(repository.state) }
    return repository.description?.isEmpty == false
      ? repository.description : repository.baseBranch ?? repository.currentBranch
  }
}

/// What the user edits for one repository. Only changed fields are sent.
struct RepositorySettingsDraft: Equatable {
  var description: String
  var baseBranch: String
  var hidden: Bool

  init(_ repository: ProjectRepository) {
    description = repository.description ?? ""
    baseBranch = repository.baseBranch ?? ""
    hidden = repository.hidden
  }

  /// An empty text or branch clears the saved one.
  func patch(from repository: ProjectRepository) -> ProjectRepositoryPatch {
    let saved = Self(repository)
    var patch = ProjectRepositoryPatch()
    let text = description.trimmingCharacters(in: .whitespacesAndNewlines)
    if text != saved.description { patch.description = .some(text.isEmpty ? nil : text) }
    if baseBranch != saved.baseBranch {
      patch.baseBranch = .some(baseBranch.isEmpty ? nil : baseBranch)
    }
    if hidden != saved.hidden { patch.hidden = hidden }
    return patch
  }
}

private struct RepositorySettingsView: View {
  let session: AppSession
  let projectID: String
  let repository: ProjectRepository
  let choices: RepositoryChoices

  @Environment(\.dismiss) private var dismiss
  @State private var draft: RepositorySettingsDraft
  @State private var isSaving = false
  @State private var failure: String?

  init(session: AppSession, projectID: String, repository: ProjectRepository, choices: RepositoryChoices) {
    self.session = session
    self.projectID = projectID
    self.repository = repository
    self.choices = choices
    _draft = State(initialValue: RepositorySettingsDraft(repository))
  }

  var body: some View {
    Form {
      if repository.state != .ready {
        Text(
          repository.state == .missing
            ? RepositoriesStrings.folderNotFound : RepositoriesStrings.notDownloadedHint
        )
        .foregroundStyle(.secondary)
      }
      Section {
        TextField(RepositoriesStrings.repositoryDescription, text: $draft.description, axis: .vertical)
          .accessibilityLabel(RepositoriesStrings.repositoryDescription)
      }
      Section {
        Picker(RepositoriesStrings.baseBranch, selection: $draft.baseBranch) {
          Text(RepositoriesStrings.defaultBranch).tag("")
          ForEach(branches, id: \.self) { Text($0).tag($0) }
        }
        .pickerStyle(.navigationLink)
        .disabled(repository.state != .ready)
      } footer: {
        if choices.branches[repository.id]?.hasReadError == true {
          Text(RepositoriesStrings.couldNotReadBranches)
        }
      }
      // The project's own repository cannot be left out of its threads.
      if !repository.isRoot {
        Section {
          Toggle(RepositoriesStrings.hideFromGit, isOn: $draft.hidden).poracodeSwitchStyle()
        }
      }
      if let failure { Text(failure).font(.footnote).foregroundStyle(.red) }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(760)
    .navigationTitle(repository.name)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .confirmationAction) {
        Button(ProjectManagementStrings.save, systemImage: "checkmark", action: save)
          .disabled(
            isSaving || draft.patch(from: repository).isEmpty
              || session.repositoryAccess?.canManageProjects != true)
      }
    }
    .task { await choices.load([repository]) }
  }

  private var branches: [String] {
    var seen: Set<String> = [""]
    let known = choices.branches[repository.id]?.list?.branches.map(\.name) ?? []
    return ([draft.baseBranch] + known).filter { seen.insert($0).inserted }
  }

  private func save() {
    isSaving = true
    failure = nil
    Task {
      defer { isSaving = false }
      do {
        try await session.repositories.update(
          projectID, repositoryID: repository.id, patch: draft.patch(from: repository))
        dismiss()
      } catch is CancellationError {
        return
      } catch {
        failure = RepositoriesStrings.message(error)
      }
    }
  }
}
