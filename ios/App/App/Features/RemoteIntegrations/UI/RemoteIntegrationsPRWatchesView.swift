import SwiftUI

struct RemoteIntegrationsPRWatchesView: View {
  let selection: RemoteIntegrationsHostSelection?
  let projects: [RemoteIntegrationsProjectOption]
  let agents: [AgentStatusRecord]
  let composition: RemoteIntegrationsComposition
  let isPresentationActive: Bool

  @State private var projectID: String
  @State private var prNumber = 1
  @State private var editor: RemoteIntegrationsPRWatchEditorTarget?
  @State private var confirmation: RemoteIntegrationsPRWatchConfirmation?

  init(
    selection: RemoteIntegrationsHostSelection?,
    projects: [RemoteIntegrationsProjectOption],
    agents: [AgentStatusRecord],
    composition: RemoteIntegrationsComposition,
    isPresentationActive: Bool
  ) {
    self.selection = selection
    self.projects = projects
    self.agents = agents
    self.composition = composition
    self.isPresentationActive = isPresentationActive
    _projectID = State(initialValue: projects.first?.id ?? "")
  }

  var body: some View {
    Group {
      if let failure = composition.gate(.sessionRead) {
        RemoteIntegrationsUnavailableView(failure: failure)
      } else {
        watchList
      }
    }
    .navigationTitle(RemoteIntegrationsStrings.prWatches)
    .navigationBarTitleDisplayMode(.inline)
    .task(id: loadIdentity) {
      guard isPresentationActive else { return }
      composition.activate(selection)
    }
    .onChange(of: selection?.lease.connectionID) { _, _ in
      projectID = projects.first?.id ?? ""
    }
    .onChange(of: projects, initial: true) { _, updated in
      if !updated.isEmpty, !updated.contains(where: { $0.id == projectID }) {
        projectID = updated.first?.id ?? ""
      }
    }
    .sheet(item: $editor) { target in
      RemoteIntegrationsPRWatchEditor(
        target: target,
        projects: projects,
        agents: agents,
        controller: composition.prWatch
      )
      .poracodeFormSheetSizing()
    }
    .confirmationDialog(
      confirmationTitle,
      isPresented: Binding(
        get: { confirmation != nil },
        set: { if !$0 { confirmation = nil } }
      ),
      titleVisibility: .visible,
      presenting: confirmation
    ) { item in
      switch item {
      case .check:
        Button(RemoteIntegrationsStrings.checkNow) {
          Task { await composition.prWatch.check() }
        }
      case .delete:
        Button(RemoteIntegrationsStrings.delete, role: .destructive) {
          Task { await composition.prWatch.delete() }
        }
      }
      Button(RemoteIntegrationsStrings.cancel, role: .cancel) {}
    } message: { item in
      if item == .delete {
        Text(RemoteIntegrationsStrings.deletePRWatchMessage)
      }
    }
    .overlay(alignment: .bottom) {
      RemoteIntegrationsMutationBanner(
        notice: composition.prWatch.notice,
        failure: composition.prWatch.mutationFailure,
        dismiss: composition.prWatch.clearFeedback
      )
      .padding()
    }
  }

  private var loadIdentity: RemoteIntegrationsLoadIdentity {
    RemoteIntegrationsLoadIdentity(
      access: selection?.access,
      lifecycleGeneration: composition.lifecycleGeneration,
      isPresentationActive: isPresentationActive
    )
  }

  private var watchList: some View {
    List {
      targetSection
      switch composition.prWatch.state {
      case .idle:
        unavailableSection(
          title: RemoteIntegrationsStrings.selectPR,
          description: RemoteIntegrationsStrings.selectPRDescription,
          systemImage: "arrow.triangle.branch"
        )
      case .loading:
        Section {
          HStack {
            Spacer()
            ProgressView(RemoteIntegrationsStrings.loading)
            Spacer()
          }
        }
      case .failed(let failure):
        Section {
          Label(
            RemoteIntegrationsStrings.failure(failure),
            systemImage: "exclamationmark.triangle"
          )
          Button(RemoteIntegrationsStrings.retry) { loadTarget() }
        }
      case .loaded:
        if let watch = composition.prWatch.watch {
          watchSections(watch)
        } else {
          unavailableSection(
            title: RemoteIntegrationsStrings.noPRWatch,
            description: RemoteIntegrationsStrings.noPRWatchDescription,
            systemImage: "eye.slash"
          )
          if !mutationDisabled, let key = targetKey {
            Section {
              Button(RemoteIntegrationsStrings.createPRWatch, systemImage: "plus") {
                editor = .create(key)
              }
            }
          }
        }
      }
      if composition.gate(.sessionOperate) != nil {
        Section { RemoteIntegrationsReadOnlyNotice() }
      }
    }
    .poracodeGroupedListTheme()
    .scrollDismissesKeyboard(.interactively)
    .poracodeReadableListMargins(760)
    .refreshable {
      if let targetKey { await composition.prWatch.load(targetKey) }
    }
  }

  private var targetSection: some View {
    Section(RemoteIntegrationsStrings.target) {
      if projects.isEmpty {
        TextField(RemoteIntegrationsStrings.projectID, text: $projectID)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .privacySensitive()
      } else {
        Picker(RemoteIntegrationsStrings.project, selection: $projectID) {
          ForEach(projects) { project in
            Text(project.name).tag(project.id)
          }
        }
      }
      Stepper(value: $prNumber, in: 1...RemoteIntegrationsPRWatchDraft.maximumPRNumber) {
        LabeledContent(RemoteIntegrationsStrings.prNumber) {
          Text(prNumber, format: .number)
            .monospacedDigit()
        }
      }
      Button(RemoteIntegrationsStrings.lookUp, systemImage: "magnifyingglass") {
        loadTarget()
      }
      .disabled(targetKey == nil)
      .accessibilityIdentifier("native-e2e.pr-watches.lookup")
    }
  }

  @ViewBuilder
  private func watchSections(_ watch: RemoteIntegrationsPRWatch) -> some View {
    Section(RemoteIntegrationsStrings.pullRequest) {
      LabeledContent(RemoteIntegrationsStrings.prNumber) {
        Text(watch.prNumber, format: .number)
          .monospacedDigit()
      }
      LabeledContent(RemoteIntegrationsStrings.headBranch) {
        Text(watch.headBranch)
          .privacySensitive()
      }
      Toggle(RemoteIntegrationsStrings.watchEnabled, isOn: .constant(watch.watchEnabled))
        .disabled(true)
        .poracodeSwitchStyle()
      Toggle(RemoteIntegrationsStrings.autoMerge, isOn: .constant(watch.autoMerge))
        .disabled(true)
        .poracodeSwitchStyle()
      if watch.hasLastError {
        Label(RemoteIntegrationsStrings.lastCheckFailed, systemImage: "exclamationmark.triangle")
          .foregroundStyle(.secondary)
      }
    }
    Section {
      Button(RemoteIntegrationsStrings.edit, systemImage: "pencil") {
        editor = .edit(watch)
      }
      Button(RemoteIntegrationsStrings.checkNow, systemImage: "arrow.clockwise") {
        confirmation = .check
      }
      Button(RemoteIntegrationsStrings.delete, systemImage: "trash", role: .destructive) {
        confirmation = .delete
      }
    }
    .disabled(mutationDisabled)
  }

  private func unavailableSection(
    title: String,
    description: String,
    systemImage: String
  ) -> some View {
    Section {
      ContentUnavailableView {
        Label(title, systemImage: systemImage)
      } description: {
        Text(description)
      }
      .listRowBackground(Color.clear)
    }
  }

  private var targetKey: RemoteIntegrationsPRWatchKey? {
    let clean = projectID.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty, prNumber >= 1 else { return nil }
    return RemoteIntegrationsPRWatchKey(projectId: clean, prNumber: prNumber)
  }

  private var mutationDisabled: Bool {
    composition.gate(.sessionOperate) != nil || composition.prWatch.isMutating
  }

  private func loadTarget() {
    guard let targetKey else { return }
    Task { await composition.prWatch.load(targetKey) }
  }

  private var confirmationTitle: String {
    switch confirmation {
    case .check: RemoteIntegrationsStrings.confirmCheckPRWatch
    case .delete: RemoteIntegrationsStrings.confirmDeletePRWatch
    case nil: ""
    }
  }
}

struct RemoteIntegrationsLoadIdentity: Hashable {
  let access: RemoteIntegrationsHostAccess?
  let lifecycleGeneration: UInt64
  let isPresentationActive: Bool
}

enum RemoteIntegrationsPRWatchEditorTarget: Identifiable {
  case create(RemoteIntegrationsPRWatchKey)
  case edit(RemoteIntegrationsPRWatch)

  var id: String {
    switch self {
    case .create(let key): "create:\(key.projectId):\(key.prNumber)"
    case .edit(let watch): "edit:\(watch.projectId):\(watch.prNumber)"
    }
  }
}

enum RemoteIntegrationsPRWatchConfirmation: String, Identifiable {
  case check
  case delete

  var id: Self { self }
}
