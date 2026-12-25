import PhotosUI
import SwiftUI
import UIKit

extension HomeQuickComposeView {
  @ViewBuilder
  func selectorSheet(_ destination: HomeComposerSelector) -> some View {
    if destination == .crew {
      crewRosterSheet
    } else if destination == .repositories {
      repositorySheet
    } else {
    NavigationStack(path: $draft.selectorPath) {
      Group {
        if destination == .model {
          selectorList(destination)
            .searchable(
              text: $draft.modelSearch,
              placement: .navigationBarDrawer(displayMode: .always),
              prompt: Text(HomeStrings.searchModels)
            )
        } else {
          selectorList(destination)
        }
      }
      .navigationDestination(for: HomeComposerDestination.self, destination: selectorDestination)
    }
    }
  }

  private func selectorList(_ destination: HomeComposerSelector) -> some View {
    List {
      switch destination {
      case .project: projectRows
      case .model: modelRows
      case .add: addRows
      case .controls: configurationRows
      case .crew, .repositories: EmptyView()
      }
    }
    .poracodeGroupedListTheme()
    .poracodeDrawerListStyle()
    .environment(\.defaultMinListRowHeight, 56)
    .navigationTitle(destination.title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .confirmationAction) {
        Button(RichChatStrings.done) { draft.selector = nil }
      }
    }
  }

  @ViewBuilder
  var projectRows: some View {
    ForEach(projects) { project in
      Button {
        draft.projectID = project.id
        draft.selector = nil
      } label: {
        HStack(spacing: 12) {
          HomeServerStatusIcon(online: session.socketState == .online)
          VStack(alignment: .leading, spacing: 2) {
            Text(project.name).foregroundStyle(.primary)
            Text(selectedHostLabel).font(.caption).foregroundStyle(.secondary)
          }
          Spacer()
          if project.id == selectedProject?.id {
            Image(systemName: "checkmark").foregroundStyle(.primary)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .poracodeDrawerRowSurface()
    }
  }

  private func pickerRuntimes(for agent: AgentStatusRecord) -> [HomeComposerRuntime] {
    HomeComposerCatalog.runtimes(for: agent).filter {
      (launchSeed?.locksPresentationMode != true || $0.presentationMode == draft.presentationMode) &&
        (agent.kind != launchSeed?.handoffSourceKind || ($0.variant ?? "cli") != launchSeed?.handoffSourceRuntime)
    }
  }

  @ViewBuilder
  var modelRows: some View {
    crewPickerRows
    let candidates = environmentAgents.filter { agent in
      !pickerRuntimes(for: agent).isEmpty &&
        agent.kind != launchSeed?.excludedAgentKind &&
        draft.visibilityDocument.document?.disabledAgents.contains(agent.kind) != true
    }
    let agents = ComposerProviderCatalog.ordered(
      availableAgents + candidates.filter { candidate in !availableAgents.contains { $0.kind == candidate.kind } },
      providerOrder: effectiveProviderOrder(draft.visibilityDocument.document?.providerOrder ?? []))
    let models = agents.flatMap { agent -> [HomeComposerModel] in
      let runtimes = pickerRuntimes(for: agent)
      return runtimes.isEmpty ? modelOptions(for: agent)
        : runtimes.flatMap { modelOptions(for: agent, runtime: $0) }
    }.filter { $0.matches(draft.modelSearch) }
    if models.isEmpty, let defaults,
      defaults.agentKind != launchSeed?.excludedAgentKind
    {
      let advertisedLabel = environmentAgents
        .first(where: { $0.kind == defaults.agentKind })
        .flatMap {
          HomeComposerCatalog.models(
            for: $0,
            presentationMode: draft.presentationMode,
            runtimeVariant: draft.configuredConfiguration?.runtimeVariant
          ).first(where: { $0.modelID == defaults.configuration.model })?.label
        }
      let label = advertisedLabel ?? HomeComposerCatalog.normalizedLabel(
        agentKind: defaults.agentKind,
        modelID: defaults.configuration.model,
        advertisedLabel: defaults.configuration.model
      )
      modelRow(
        HomeComposerModel(
          agentKind: defaults.agentKind,
          modelID: defaults.configuration.model,
          label: label
        )
      )
    } else {
      ForEach(agents, id: \.kind) { agent in
        let rows = models.filter { $0.agentKind == agent.kind }
        let runtimes = pickerRuntimes(for: agent)
        if runtimes.isEmpty && agent.kind != launchSeed?.handoffSourceKind {
          ForEach(rows) { modelRow($0) }
        } else if !rows.isEmpty {
          Section(agent.label) {
            ForEach(runtimes) { runtime in
              let choices = rows.filter { $0.runtime == runtime }
              if !choices.isEmpty {
                Text(runtime.label).font(.caption).foregroundStyle(.secondary)
                ForEach(choices) { modelRow($0) }
              }
            }
          }
        }
      }
      if models.isEmpty {
        ContentUnavailableView(ProviderSelectionStrings.noAgents, systemImage: "person.crop.circle.badge.exclamationmark",
          description: Text(ProviderSelectionStrings.manageAgentsHint))
          .accessibilityIdentifier("native-e2e.new-thread-no-agents")
      }
    }
  }

  func modelRow(_ model: HomeComposerModel) -> some View {
    Button {
      selectModel(model)
    } label: {
      HStack(spacing: 12) {
        HomeProviderIcon(kind: model.agentKind)
          .frame(width: 20, height: 20)
          .foregroundStyle(.secondary)
        VStack(alignment: .leading, spacing: 2) {
          Text(model.label).foregroundStyle(.primary)
          // Provider-content pricing and the sub-provider hint share the
          // muted caption line, joined like the desktop row hints.
          let hints = [model.runtime == nil ? model.providerLabel : nil, model.subProviderLabel, model.modelDescription].compactMap(\.self)
          if !hints.isEmpty {
            Text(hints.joined(separator: " · "))
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        Spacer()
        if (draft.selectedAgentKind ?? defaults?.agentKind) == model.agentKind,
          (model.runtime == nil || (model.runtime?.presentationMode == draft.presentationMode &&
            model.runtime?.variant == effectiveConfiguration?.runtimeVariant)),
          effectiveModelIsRepresentedByRow(model)
        {
          Image(systemName: "checkmark").foregroundStyle(.primary)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .poracodeDrawerRowSurface()
    .accessibilityIdentifier("native-e2e.new-thread-model.\(model.agentKind).\(model.runtime.map { $0.id + "." } ?? "")\(model.modelID)")
  }

  func selectModel(_ model: HomeComposerModel, preservingCrew: Bool = false, persist: Bool = true, dismiss: Bool = true) {
    let previousCrew = effectiveConfiguration?.crew ?? draft.configuredConfiguration?.crew
      ?? draft.restoredSelection?.configuration.crew
    let clearsCrew = !preservingCrew && ThreadCrewBinding(wire: previousCrew) != nil
    let mode = model.runtime?.presentationMode ?? draft.presentationMode
    let modeChanged = mode != draft.presentationMode
    let oldConfiguration = effectiveConfiguration
    guard ownsCurrentConnection, !modeChanged || launchSeed?.locksPresentationMode != true,
      let agent = ComposerProviderCatalog.available(environmentAgents, presentation: mode,
        settings: draft.visibilityDocument.document).first(where: { $0.kind == model.agentKind })
        ?? availableAgents.first(where: { $0.kind == model.agentKind }) else { return }
    if modeChanged {
      draft.preserveRuntimeSelectionOnModeChange = true
      draft.presentationMode = mode
    }
    let variant = model.runtime == nil && !modeChanged && selectedAgent?.kind == agent.kind
      ? oldConfiguration?.runtimeVariant : model.runtime?.variant
    if !modeChanged, selectedAgent?.kind == agent.kind, let current = oldConfiguration,
      current.runtimeVariant == variant {
      var next = ThreadConfig(current)
      let catalog = composerControlsCatalog
      // Pinning an implicit default provider is not a provider change. A
      // same-provider model edit must retain permissions, context and skills.
      catalog.applyModelRowSelection(model.modelID, to: &next)
      draft.selectAgent(agent.kind, preservingContext: true)
      applyComposerControls(next, persist: false)
    } else {
      let instanceID = agent.kind == defaults?.agentKind ? defaults?.agentInstanceID : nil
      let owner = ModelSelectionOwner(agentKind: agent.kind, agentInstanceID: instanceID, presentationMode: draft.presentationMode)
      let preferences = draft.preferences.modelPreferences(for: owner, runtimeVariant: variant)
      let capabilities = HomeComposerCatalog.capabilities(for: agent, presentationMode: draft.presentationMode, runtimeVariant: variant)
      let provider = draft.projectID == RemoteProject.homeScopeID ? nil : draft.preferences.providerConfiguration(for: owner, runtimeVariant: variant)
      let saved = ComposerPreferenceResolution.saved(project: nil, provider: provider,
        preferences: preferences, capabilities: capabilities)
      let base = saved.map(ThreadLaunchConfiguration.init) ?? ThreadLaunchConfiguration(model: "")
      var configuration = ThreadConfig(HomeQuickComposePermissionDefaults.resolve(base, saved: saved != nil,
        capabilities: capabilities, showAllPermissionModes: draft.showAllPermissionModes))
      configuration.runtimeVariant = variant
      let catalog = RichChatComposerControlCatalog(agentStatus: agent, presentationMode: draft.presentationMode,
        configuration: configuration, hiddenModels: draft.hiddenModels,
        agentInstanceID: instanceID,
        modelPreferences: preferences, showAllPermissionModes: draft.showAllPermissionModes)
      catalog.applyModelRowSelection(model.modelID, to: &configuration)
      guard !configuration.model.isEmpty else { return }
      draft.selectAgent(agent.kind)
      draft.configuredConfiguration = ThreadLaunchConfiguration(configuration)
    }
    if clearsCrew, let current = draft.configuredConfiguration {
      var next = current
      next.crew = .null
      draft.configuredConfiguration = next
    }
    if persist && !preservingCrew { rememberComposerSelection() }
    if dismiss { draft.selector = nil }
  }

  /// Whether the effective model is the row's own id or a member the row
  /// represents (a family row stands in for every one of its exact members).
  private func effectiveModelIsRepresentedByRow(_ model: HomeComposerModel) -> Bool {
    guard let effectiveModel = effectiveConfiguration?.model else { return false }
    if effectiveModel == model.modelID { return true }
    guard let agent = environmentAgents.first(where: { $0.kind == model.agentKind }) else {
      return false
    }
    let mode = model.runtime?.presentationMode ?? draft.presentationMode
    let variant = model.runtime == nil
      ? (draft.configuredConfiguration?.runtimeVariant ?? launchSeed?.initialConfiguration?.runtimeVariant)
      : model.runtime?.variant
    let capabilities = HomeComposerCatalog.capabilities(
      for: agent, presentationMode: mode, runtimeVariant: variant)
    let raw = HomeComposerCatalog.models(
      for: agent, presentationMode: mode, runtimeVariant: variant)
    let hidden = ModelVisibility.hiddenModelIDs(
      capabilities: capabilities,
      userHiddenModels: draft.hiddenModels,
      agentKind: agent.kind,
      runtimeVariant: variant ?? ModelVisibility.guiRuntimeVariant(
        for: agent, presentationMode: mode)
    )
    let accepted = Set(
      ModelVisibility.visiblePickerIDs(
        from: raw.map(\.modelID),
        hidden: hidden,
        currentModelID: effectiveModel
      ))
    return ModelFamilies.family(for: effectiveModel, in: capabilities, accepted: accepted)?.model == model.modelID
  }

  @ViewBuilder
  var addRows: some View {
    Section(HomeStrings.add) {
      Button {
        pendingAttachmentPicker = .files
        draft.selector = nil
      } label: {
        PoracodeActionLabel(HomeStrings.files, systemImage: "paperclip")
      }
      .buttonStyle(.plain)
      .poracodeDrawerRowSurface()

      NavigationLink(value: HomeComposerDestination.photos) {
        PoracodeActionLabel(HomeStrings.photos, systemImage: "photo")
      }
      .poracodeDrawerRowSurface()
      .accessibilityIdentifier("native-e2e.new-thread-photos")
    }

    if canTogglePlan {
      Section {
        Button { togglePlan() } label: {
          selectorRow(RichChatStrings.plan, icon: "list.bullet.clipboard",
            selected: composerControlsBinding.wrappedValue.mode == "plan")
        }
        .buttonStyle(.plain)
        .poracodeDrawerRowSurface()
        .accessibilityAddTraits(composerControlsBinding.wrappedValue.mode == "plan" ? .isSelected : [])
        .accessibilityIdentifier("native-e2e.new-thread-plan")
      }
    }

    Section(HomeStrings.context) {
      NavigationLink(value: HomeComposerDestination.plugins) {
        toolsRow(title: RichChatStrings.plugins, icon: "puzzlepiece.extension", count: enabledPluginCount)
      }
      .poracodeDrawerRowSurface()
      .accessibilityIdentifier("native-e2e.new-thread-plugins")
      NavigationLink(value: HomeComposerDestination.mcp) {
        toolsRow(title: HomeStrings.mcpServers, icon: "server.rack", count: draft.tools.rows.filter(\.server.enabled).count)
      }
      .poracodeDrawerRowSurface()
      .accessibilityIdentifier("native-e2e.new-thread-mcp")

      if skillPickerContext != nil {
        NavigationLink(value: HomeComposerDestination.skills) {
          HStack(spacing: 12) {
            Image(systemName: "wand.and.stars")
              .frame(width: 18)
              .foregroundStyle(.secondary)
            Text(SettingsIntegrationsStrings.skills).foregroundStyle(.primary)
            Spacer()
            if !draft.skills.isEmpty {
              Text("\(draft.skills.count)").foregroundStyle(.secondary)
            }
          }
        }
        .poracodeDrawerRowSurface()
      }

      Button {
        openComposerControls()
      } label: {
        PoracodeActionLabel(
          RichChatStrings.composerControls,
          systemImage: "slider.horizontal.3"
        )
      }
      .buttonStyle(.plain)
      .poracodeDrawerRowSurface()
    }

    if launchSeed == nil, repositoryControl != .branchOnly {
      Section(HomeStrings.worktreeMode) {
        ForEach(worktreeModes) { option in
          Button {
            draft.worktreeSelection = option
            if option == .branch, draft.branchSelection?.reusesWorktree == true {
              draft.branchSelection = nil
            }
            rememberComposerSelection()
          } label: {
            selectorRow(option.label, icon: option.icon, selected: worktreeMode == option)
          }
          .buttonStyle(.plain)
          .poracodeDrawerRowSurface()
        }

        if repositoryControl == .none { NavigationLink(value: HomeComposerDestination.branches) {
          HStack(spacing: 12) {
            Image(
              systemName: draft.branchSelection?.reusesWorktree == true
                ? "arrow.triangle.branch" : "point.3.connected.trianglepath.dotted"
            )
            .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
              Text(HomeStrings.branch).foregroundStyle(.primary)
              Text(selectedBranchLabel).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
          }
        }
        .poracodeDrawerRowSurface()
        }

        if worktreeMode != .branch, draft.branchSelection?.reusesWorktree != true {
          TextField(GitOperationsStrings.branchName, text: $draft.worktreeBranchName)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .poracodeDrawerRowSurface()
        }
      }
    }

    if launchSeed?.locksPresentationMode != true { Section(HomeStrings.mode) {
      Button {
        choosePresentation(.gui)
        draft.selector = nil
      } label: {
        selectorRow(HomeStrings.chat, icon: "bubble.left", selected: draft.presentationMode == .gui)
      }
      .buttonStyle(.plain)
      .poracodeDrawerRowSurface()
      .disabled(!supportsPresentationMode(.gui))

      Button {
        choosePresentation(.terminal)
        draft.selector = nil
      } label: {
        selectorRow(HomeStrings.cli, icon: "terminal", selected: draft.presentationMode == .terminal)
      }
      .buttonStyle(.plain)
      .poracodeDrawerRowSurface()
      .disabled(!supportsPresentationMode(.terminal))
    }
    }
  }

  @ViewBuilder
  var photoRows: some View {
    PhotosPicker(selection: $draft.photoItem, matching: .images) {
      PoracodeActionLabel(HomeStrings.photos, systemImage: "photo")
    }
    .buttonStyle(.plain)
    .poracodeDrawerRowSurface()
    .accessibilityIdentifier("native-e2e.new-thread-photo-picker")

    PhotosPicker(selection: $draft.screenshotItem, matching: .screenshots) {
      PoracodeActionLabel(HomeStrings.screenshots, systemImage: "viewfinder")
    }
    .buttonStyle(.plain)
    .poracodeDrawerRowSurface()
    .accessibilityIdentifier("native-e2e.new-thread-screenshot-picker")

    Button {
      guard HomeComposerCameraPicker.isAvailable else {
        draft.failureMessage = HomeStrings.cameraUnavailable
        return
      }
      pendingAttachmentPicker = .camera
      draft.selector = nil
    } label: {
      PoracodeActionLabel(HomeStrings.camera, systemImage: "camera")
    }
    .buttonStyle(.plain)
    .poracodeDrawerRowSurface()
    .disabled(!HomeComposerCameraPicker.isAvailable)
    .accessibilityIdentifier("native-e2e.new-thread-camera")
  }

  func selectorRow(_ title: String, icon: String, selected: Bool) -> some View {
    HStack(spacing: 12) {
      Image(systemName: icon).frame(width: 18).foregroundStyle(.secondary)
      Text(title).foregroundStyle(.primary)
      Spacer()
      if selected { Image(systemName: "checkmark").foregroundStyle(.primary) }
    }
    .contentShape(Rectangle())
  }

  private var enabledPluginCount: Int {
    guard let agent = selectedAgent, let project = selectedProject else { return 0 }
    return ComposerPluginCatalog.rows(document: draft.tools.document.document, agentKind: agent.kind,
      capabilities: HomeComposerCatalog.capabilities(for: agent, presentationMode: draft.presentationMode),
      presentation: draft.presentationMode, location: project.location).filter(\.enabled).count
  }

  private func toolsRow(title: String, icon: String, count: Int) -> some View {
    HStack(spacing: 12) {
      Image(systemName: icon).frame(width: 18).foregroundStyle(.secondary)
      Text(title).foregroundStyle(.primary)
      Spacer()
      if count > 0 { Text("\(count)").foregroundStyle(.secondary) }
    }
  }
}

extension HomeComposerSelector {
  var detents: Set<PresentationDetent> {
    switch self {
    case .project: [.fraction(0.56), .large]
    case .add, .model, .controls, .crew: [.large]
    case .repositories: [.medium, .large]
    }
  }
}
