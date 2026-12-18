import Foundation

extension HomeQuickComposeView {
  var environmentAgents: [AgentStatusRecord] {
    guard ownsCurrentConnection else { return [] }
    return ComposerProviderCatalog.inEnvironment(session.state.replay.agentStatuses.ordered, location: selectedProject?.location)
  }

  var projects: [RemoteProject] {
    guard ownsCurrentConnection else { return [] }
    return session.projects.filter { project in
      let included = workspace.activeID == nil || launchSeed != nil || project.id == RemoteProject.homeScopeID
        || session.selectedConnectionId.map { workspace.preferences.includes(projectID: project.identity(on: $0).id.rawValue, activeID: workspace.activeID) } == true
      return included && project.disabled != true
    }
  }

  var currentBranch: String? {
    guard let project = selectedProject else { return nil }
    return session.threads(for: project.id)
      .compactMap { session.state.replay.summary(forThread: $0.id)?.branch.nilIfBlank }
      .first
  }

  var availableAgents: [AgentStatusRecord] {
    guard ownsCurrentConnection else { return [] }
    return ComposerProviderCatalog.available(
      environmentAgents,
      presentation: draft.presentationMode, settings: draft.visibilityDocument.document
    ).filter { $0.kind != launchSeed?.excludedAgentKind }
  }

  func effectiveProviderOrder(_ fallback: [String]) -> [String] {
    session.composerPreferences.providerOrder(connectionID: draft.connectionID,
      location: selectedProject?.location, fallback: fallback)
  }

  func supportsPresentationMode(_ mode: ThreadPresentationMode) -> Bool {
    ComposerProviderCatalog.available(
      environmentAgents,
      presentation: mode, settings: draft.visibilityDocument.document
    ).contains { $0.kind != launchSeed?.excludedAgentKind }
  }

  /// The picker rows for one agent: hidden ids removed (user override, then
  /// provider defaults), the current selection re-admitted so a configured
  /// hidden model stays labeled, resumable, and check-marked.
  func modelOptions(for agent: AgentStatusRecord, runtime: HomeComposerRuntime? = nil) -> [HomeComposerModel] {
    let mode = runtime?.presentationMode ?? draft.presentationMode
    let variant = runtime == nil ? draft.configuredConfiguration?.runtimeVariant ?? launchSeed?.initialConfiguration?.runtimeVariant : runtime?.variant
    let selectedKind = draft.selectedAgentKind ?? defaults?.agentKind
    let effectiveVariant = (draft.configuredConfiguration ?? defaults?.configuration)?.runtimeVariant
      ?? launchSeed?.initialConfiguration?.runtimeVariant
    let matchesSelection = agent.kind == selectedKind && (
      runtime == nil
        || (mode == draft.presentationMode && runtime?.variant == effectiveVariant)
    )
    let options = HomeComposerCatalog.pickerModels(
      for: agent,
      presentationMode: mode,
      runtimeVariant: variant,
      userHiddenModels: draft.hiddenModels,
      currentModelID: matchesSelection ? (draft.selectedModel ?? defaults?.configuration.model) : nil
    )
    if !options.isEmpty || runtime != nil {
      return options.map { model in
        var row = model
        row.runtime = runtime
        return row
      }
    }
    guard agent.kind == defaults?.agentKind, let model = defaults?.configuration.model else {
      return []
    }
    let advertisedLabel = HomeComposerCatalog.models(
      for: agent, presentationMode: draft.presentationMode, runtimeVariant: variant
    ).first(where: { $0.modelID == model })?.label
    return [
      HomeComposerModel(
        agentKind: agent.kind,
        modelID: model,
        label: advertisedLabel ?? HomeComposerCatalog.normalizedLabel(
          agentKind: agent.kind, modelID: model, advertisedLabel: model),
        providerLabel: HomeComposerCatalog.pickerProviderLabel(for: agent, presentationMode: draft.presentationMode)
      )
    ]
  }

  func defaultEffort(for agent: AgentStatusRecord, modelID: String, runtimeVariant: String? = nil) -> String? {
    HomeComposerCatalog.defaultEffort(
      capabilities: HomeComposerCatalog.capabilities(
        for: agent, presentationMode: draft.presentationMode, runtimeVariant: runtimeVariant),
      modelID: modelID
    )
  }

  /// Reads the host settings document once so the saved visibility lists
  /// reach the model pickers. An unavailable document (offline, no lease) is
  /// not a failure — the provider's advertised defaults still apply.
  func loadVisibilityOverrides() async {
    guard ownsCurrentConnection, !session.state.liveLifecycle.isInBackground else { return }
    await loadComposerTools()
    guard ownsCurrentConnection else { return }
    draft.hiddenModels = draft.visibilityDocument.document?.hiddenModels ?? [:]
    draft.showAllPermissionModes = draft.visibilityDocument.document?.showAllPermissionModes ?? false
    normalizeDisabledProviderSelection()
  }

  func normalizeDisabledProviderSelection() {
    guard ownsCurrentConnection, launchSeed == nil, let kind = draft.selectedAgentKind,
      draft.visibilityDocument.document?.disabledAgents.contains(kind) == true,
      let replacement = availableAgents.first,
      let model = modelOptions(for: replacement).first else { return }
    // Like the PWA's effectiveAgentKind fallback, an explicit disabled-provider
    // preference selects an available provider. Reading settings is not a new
    // preference write, and it does not dismiss an open model picker.
    selectModel(model, persist: false, dismiss: false)
  }

  func loadComposerTools(servers: Bool = false) async {
    guard ownsCurrentConnection, !session.state.liveLifecycle.isInBackground else { return }
    draft.tools.activate(selection: session.currentSettingsHostSelection,
      projectSession: session.currentProjectControllerSession, project: selectedProject)
    await draft.tools.load(servers: servers)
  }

  var settingsRefreshKey: ComposerSettingsRefreshKey {
    .init(selection: session.currentSettingsHostSelection,
      revision: session.settingsDocumentChanges.revision(for: draft.connectionID),
      foreground: !session.state.liveLifecycle.isInBackground, expanded: isExpanded,
      mutating: draft.tools.isMutating || draft.crews.isMutating)
  }

  func reloadComposerSettings() async {
    guard settingsRefreshKey.foreground, !settingsRefreshKey.mutating else { return }
    async let visibility: Void = loadVisibilityOverrides()
    async let crews: Void = loadCrews()
    _ = await (visibility, crews)
  }

  func launchDefaults(for project: RemoteProject) -> HomeThreadLaunchDefaults? {
    func selection(_ kind: String, instanceID: String? = nil,
      configuration: ThreadLaunchConfiguration) -> HomeThreadLaunchDefaults? {
      let canonical = HomeComposerCatalog.canonicalKind(kind)
      guard let agent = availableAgents.first(where: { $0.kind == canonical }) else { return nil }
      var configuration = configuration
      let preferred = canonical != kind ? "sdk" : configuration.runtimeVariant
      guard let runtime = launchRuntime(for: agent, preferred: preferred) else {
        if agent.raw["runtimeVariants"]?.objectValue != nil, HomeComposerCatalog.isGrok(agent.kind) { return nil }
        return resolved(agent, instanceID, configuration)
      }
      configuration.runtimeVariant = runtime.variant
      return resolved(agent, instanceID, configuration)
    }

    func resolved(_ agent: AgentStatusRecord, _ instanceID: String?, _ seed: ThreadLaunchConfiguration)
      -> HomeThreadLaunchDefaults? {
      guard let model = launchModel(for: agent, preferredID: seed.model.nilIfBlank,
        runtimeVariant: seed.runtimeVariant) else { return nil }
      var configuration = seed
      configuration.model = model.modelID
      configuration.mode = RichChatComposerControlCatalog.restoredDraftMode(configuration.mode,
        capabilities: HomeComposerCatalog.capabilities(for: agent, presentationMode: draft.presentationMode,
          runtimeVariant: configuration.runtimeVariant))
      return .init(agentKind: agent.kind, agentInstanceID: instanceID, configuration: configuration)
    }

    if project.id == draft.projectID, let saved = draft.restoredSelection,
      !session.state.catalogMutationsSupported || saved.owner.agentInstanceID != nil,
      let choice = selection(saved.owner.agentKind, instanceID: saved.owner.agentInstanceID,
        configuration: ThreadLaunchConfiguration(saved.configuration)) {
      return choice
    }
    if let object = project.lastDraftConfig?.objectValue,
      let kind = object["agentKind"]?.stringValue?.nilIfBlank,
      let data = try? JSONDecoding.encoder.encode(JSONValue.object(object)),
      let config = try? JSONDecoding.decode(ThreadConfig.self, from: data),
      let choice = selection(kind, configuration: ThreadLaunchConfiguration(config)) {
      return choice
    }
    let recent = session.threads(for: project.id).filter {
      ThreadPresentationFilter.matches($0.presentationMode, mode: draft.presentationMode.rawValue)
    }.sorted { $0.updatedAt > $1.updatedAt }
    for thread in recent {
      var configuration = thread.config.lifecycleLaunchConfiguration
      if HomeComposerCatalog.isGrok(HomeComposerCatalog.canonicalKind(thread.agentKind)),
        thread.sessionRef?.providerSessionID.hasPrefix("sdk:") == true {
        configuration.runtimeVariant = "sdk"
      }
      if let choice = selection(thread.agentKind, instanceID: thread.agentInstanceId,
        configuration: configuration) { return choice }
    }
    for agent in availableAgents {
      if let choice = selection(agent.kind, configuration: .init(model: "")) { return choice }
    }
    return nil
  }

  func launchRuntime(for agent: AgentStatusRecord, preferred: String?) -> HomeComposerRuntime? {
    let choices = HomeComposerCatalog.runtimes(for: agent).filter { $0.presentationMode == draft.presentationMode }
    if draft.presentationMode == .terminal {
      return preferred == nil || preferred == "cli" ? choices.first : nil
    }
    if let preferred { return choices.first { $0.variant == preferred } }
    return choices.first
  }

  func launchModel(
    for agent: AgentStatusRecord,
    preferredID: String? = nil,
    runtimeVariant: String? = nil
  ) -> HomeComposerModel? {
    let rawModels = HomeComposerCatalog.models(for: agent, presentationMode: draft.presentationMode,
      runtimeVariant: runtimeVariant)
    if let preferredID, let advertised = rawModels.first(where: { $0.modelID == preferredID }) {
      return advertised
    }
    let models = HomeComposerCatalog.pickerModels(for: agent, presentationMode: draft.presentationMode,
      runtimeVariant: runtimeVariant, userHiddenModels: draft.hiddenModels)
    if let preferredID = preferredID?.nilIfBlank {
      return HomeComposerModel(agentKind: agent.kind, modelID: preferredID,
        label: HomeComposerCatalog.normalizedLabel(agentKind: agent.kind, modelID: preferredID,
          advertisedLabel: preferredID))
    }
    return models.first
  }

  var targetConfiguration: ThreadLaunchConfiguration? {
    guard let agent = selectedAgent else { return nil }
    let base = draft.configuredConfiguration ?? (agent.kind == defaults?.agentKind ? defaults?.configuration : nil)
    var variant = base?.runtimeVariant
    if let kind = draft.selectedAgentKind, HomeComposerCatalog.canonicalKind(kind) != kind { variant = "sdk" }
    if HomeComposerCatalog.isGrok(agent.kind), agent.raw["runtimeVariants"]?.objectValue != nil {
      guard let runtime = launchRuntime(for: agent, preferred: variant) else { return nil }
      variant = runtime.variant
    }
    let capabilities = HomeComposerCatalog.capabilities(for: agent,
      presentationMode: draft.presentationMode, runtimeVariant: variant)
    if var configured = draft.configuredConfiguration {
      configured.runtimeVariant = variant
      if !HomeComposerCatalog.supportsWorkflows(capabilities: capabilities, modelID: configured.model) {
        configured.workflows = nil
      }
      return configured
    }
    guard let model = draft.selectedModel ?? base?.model
      ?? launchModel(for: agent, runtimeVariant: variant)?.modelID else { return nil }
    var configuration = base ?? ThreadLaunchConfiguration(model: model,
      effort: defaultEffort(for: agent, modelID: model, runtimeVariant: variant))
    configuration.model = model
    configuration.runtimeVariant = variant
    configuration.workflows = nil
    if launchSeed?.initialConfiguration != nil { return configuration }
    return restoredProviderConfiguration(configuration, agent: agent)
  }

  func openComposerControls() {
    guard ownsCurrentConnection, effectiveConfiguration != nil else { return }
    draft.selector = .controls
  }

  func applyComposerControls(_ configuration: ThreadConfig, persist: Bool = true) {
    guard ownsCurrentConnection, let kind = selectedAgent?.kind else { return }
    // A local edit pins the provider with its config. Later catalog/project
    // updates from another client must not retarget this unsent selection.
    draft.selectAgent(kind, preservingContext: true)
    draft.configuredConfiguration = ThreadLaunchConfiguration(ModelSelectionBindings.validated(configuration, owner: composerSelectionOwner))
    if persist { rememberComposerSelection() }
  }


}

struct HomeThreadLaunchDefaults {
  let agentKind: String
  let agentInstanceID: String?
  let configuration: ThreadLaunchConfiguration
}

struct HomeComposerRuntime: Identifiable, Equatable {
  let presentationMode: ThreadPresentationMode
  let variant: String?
  let label: String
  var id: String { variant ?? presentationMode.rawValue }
}

struct HomeComposerModel: Identifiable, Equatable {
  let agentKind: String
  let modelID: String
  let label: String
  var subProviderLabel: String?
  var providerLabel: String?
  /// Provider-content pricing/cost text, surfaced verbatim as a muted row
  /// hint. Projected family rows never carry one — the representative's cost
  /// does not describe the whole family.
  var modelDescription: String? = nil

  var runtime: HomeComposerRuntime?
  var id: String { runtime.map { "\(agentKind)\u{0}\($0.id)\u{0}\(modelID)" } ?? "\(agentKind)\u{0}\(modelID)" }

  func matches(_ search: String) -> Bool {
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return true }
    return [label, modelID, providerLabel ?? "", subProviderLabel ?? "", agentKind]
      .contains { $0.localizedCaseInsensitiveContains(query) }
  }
}

struct HomeComposerBranchSelection: Equatable {
  let branch: String
  var worktreePath: String?

  var reusesWorktree: Bool { worktreePath != nil }
}

enum HomeComposerCatalog {
  static func preferredPresentationMode(
    from agents: [AgentStatusRecord]
  ) -> ThreadPresentationMode {
    if !availableAgents(from: agents, presentationMode: .gui).isEmpty {
      return .gui
    }
    if !availableAgents(from: agents, presentationMode: .terminal).isEmpty {
      return .terminal
    }
    return .gui
  }

  static func availableAgents(
    from agents: [AgentStatusRecord],
    presentationMode: ThreadPresentationMode
  ) -> [AgentStatusRecord] {
    agents.filter {
      $0.installed
        && supportsPresentation($0, mode: presentationMode)
    }
  }

  static func supportsPresentation(
    _ agent: AgentStatusRecord,
    mode: ThreadPresentationMode
  ) -> Bool {
    let capabilities = agent.capabilities
    if isGrok(agent.kind), let variants = agent.raw["runtimeVariants"]?.objectValue {
      if mode == .terminal {
        return capabilities["presentationModes"]?.arrayValue?.contains(.string("terminal")) == true
      }
      return !grokGuiRuntimes(variants).isEmpty
    }
    if let modes = capabilities["presentationModes"]?.arrayValue?.compactMap(\.stringValue),
      !modes.isEmpty
    {
      return modes.contains(mode.rawValue)
    }
    if let single = capabilities["presentationMode"]?.stringValue, !single.isEmpty {
      return single == mode.rawValue
    }
    return true
  }

  static func isGrok(_ kind: String) -> Bool {
    kind == "grok" || kind.hasPrefix("grok:")
  }

  static func canonicalKind(_ kind: String) -> String {
    guard kind == "cursor" || kind.hasPrefix("cursor:") else { return kind }
    return "grok" + kind.dropFirst("cursor".count)
  }

  static func runtimes(for agent: AgentStatusRecord) -> [HomeComposerRuntime] {
    guard isGrok(agent.kind) else { return [] }
    guard let variants = agent.raw["runtimeVariants"]?.objectValue else { return [] }
    var rows: [HomeComposerRuntime] = []
    if supportsPresentation(agent, mode: .terminal) {
      rows.append(.init(presentationMode: .terminal, variant: nil, label: "CLI"))
    }
    return rows + grokGuiRuntimes(variants)
  }

  private static func grokGuiRuntimes(_ variants: [String: JSONValue]) -> [HomeComposerRuntime] {
    ["acp", "sdk"].compactMap { id in
      guard let variant = variants[id]?.objectValue, variant["installed"]?.boolValue == true,
        variant["presentationMode"]?.stringValue == "gui",
        id != "sdk" || variant["authState"]?.stringValue == "authenticated" else { return nil }
      return .init(presentationMode: .gui, variant: id, label: id.uppercased())
    }
  }

  static func capabilities(
    for agent: AgentStatusRecord,
    presentationMode: ThreadPresentationMode,
    runtimeVariant: String? = nil
  ) -> [String: JSONValue] {
    if presentationMode == .gui, let runtimeVariant {
      guard let variant = agent.raw["runtimeVariants"]?.objectValue?[runtimeVariant]?.objectValue,
        variant["presentationMode"]?.stringValue == "gui" else { return [:] }
      return variant["capabilities"]?.objectValue ?? [:]
    }
    var resolved = agent.capabilities
    if let override = resolved["presentationCapabilities"]?.objectValue?[presentationMode.rawValue]?
      .objectValue
    {
      for key in [
        "models", "efforts", "modelEfforts", "defaultEffort", "modelDefaultEfforts",
        "defaultHiddenModels", "contextSizes", "modelContextSizes", "defaultContextSize",
        "fastModels", "thinkingModels", "workflowModels", "workflowLabel", "subProviders",
        "modelSubProvider", "modelFamilies",
      ] {
        resolved.removeValue(forKey: key)
      }
      resolved.merge(override) { _, scoped in scoped }
      resolved["models"] = override["models"] ?? .array([])
      resolved["efforts"] = override["efforts"] ?? .array([])
      resolved["modelEfforts"] = override["modelEfforts"] ?? .object([:])
    }

    guard let runtimeLabel = resolved["runtimeLabel"]?.stringValue?.lowercased(),
      let variant = agent.raw["runtimeVariants"]?.objectValue?[runtimeLabel]?.objectValue,
      variant["presentationMode"]?.stringValue == presentationMode.rawValue,
      let runtimeCapabilities = variant["capabilities"]?.objectValue
    else { return resolved }
    return runtimeCapabilities
  }

  /// Whether the provider offers the per-thread workflow-mode toggle for this
  /// model (`workflowModels`, exact ids).
  static func supportsWorkflows(capabilities: [String: JSONValue], modelID: String) -> Bool {
    capabilities["workflowModels"]?.arrayValue?.compactMap(\.stringValue).contains(modelID) == true
  }

  /// The provider's own name for workflow mode (`workflowLabel`); `nil` leaves
  /// the caller on the localized generic label.
  static func workflowLabel(capabilities: [String: JSONValue]) -> String? {
    capabilities["workflowLabel"]?.stringValue?.nilIfBlank
  }

  /// Providers that name both presentation lanes advertise the two suffixes.
  /// A single lane can instead include its runtime name in the provider label.
  static func pickerProviderLabel(
    for agent: AgentStatusRecord, presentationMode: ThreadPresentationMode, runtimeVariant: String? = nil
  ) -> String? {
    if isGrok(agent.kind), let runtime = runtimes(for: agent).first(where: {
      $0.presentationMode == presentationMode && $0.variant == runtimeVariant
    }) {
      return agent.label.hasSuffix(" \(runtime.label)") ? agent.label : "\(agent.label) \(runtime.label)"
    }
    let scopes = agent.capabilities["presentationCapabilities"]?.objectValue
    let scopedRuntime = scopes?[presentationMode.rawValue]?.objectValue?["runtimeLabel"]?.stringValue
    guard let runtime = (scopedRuntime ?? agent.capabilities["runtimeLabel"]?.stringValue)?.nilIfBlank else {
      return nil
    }
    if agent.label.hasSuffix(" \(runtime)") { return agent.label }
    guard scopes?["terminal"]?.objectValue?["runtimeLabel"]?.stringValue?.nilIfBlank != nil,
      scopes?["gui"]?.objectValue?["runtimeLabel"]?.stringValue?.nilIfBlank != nil
    else { return nil }
    return "\(agent.label) \(runtime)"
  }

  static func models(
    for agent: AgentStatusRecord,
    presentationMode: ThreadPresentationMode,
    runtimeVariant: String? = nil
  ) -> [HomeComposerModel] {
    let capability = capabilities(for: agent, presentationMode: presentationMode, runtimeVariant: runtimeVariant)
    let providerLabel = pickerProviderLabel(for: agent, presentationMode: presentationMode, runtimeVariant: runtimeVariant)
    var seen = Set<String>()
    return capability["models"]?.arrayValue?.compactMap { value in
      guard let object = value.objectValue,
        let modelID = object["id"]?.stringValue,
        !modelID.isEmpty,
        seen.insert(modelID).inserted
      else { return nil }
      let advertisedLabel = object["label"]?.stringValue ?? modelID
      return HomeComposerModel(
        agentKind: agent.kind,
        modelID: modelID,
        label: normalizedLabel(
          agentKind: agent.kind, modelID: modelID, advertisedLabel: advertisedLabel),
        subProviderLabel: subProviderLabel(
          modelID: modelID,
          capability: capability,
          providerLabel: agent.label
        ),
        providerLabel: providerLabel,
        modelDescription: object["description"]?.stringValue
      )
    } ?? []
  }

  /// The static independent effort default for one model: absent inside a
  /// model-bound effort family (the coordinate is encoded in the member UID
  /// and displayed from the relation), otherwise the advertised per-model or
  /// global default.
  static func defaultEffort(
    capabilities: [String: JSONValue], modelID: String
  ) -> String? {
    if let family = ModelFamilies.family(for: modelID, in: capabilities),
      family.bindings.effort == .model
    {
      return nil
    }
    return capabilities["modelDefaultEfforts"]?.objectValue?[modelID]?.stringValue
      ?? capabilities["defaultEffort"]?.stringValue
  }

  /// The composer's visible model list: the raw inventory with the
  /// user/provider hidden ids removed (the current selection re-admitted so a
  /// configured model stays labeled and resumable), then every represented
  /// family member collapsed into one labeled family row at the
  /// representative's position. Without a valid descriptor this is the
  /// visibility-filtered `models` — surfaces that must keep exact choices
  /// (schedules, handoff) stay on `models`.
  static func pickerModels(
    for agent: AgentStatusRecord,
    presentationMode: ThreadPresentationMode,
    runtimeVariant: String? = nil,
    userHiddenModels: [String: [String]]? = nil,
    currentModelID: String? = nil
  ) -> [HomeComposerModel] {
    let capability = capabilities(for: agent, presentationMode: presentationMode, runtimeVariant: runtimeVariant)
    let raw = models(for: agent, presentationMode: presentationMode, runtimeVariant: runtimeVariant)
    guard !raw.isEmpty else { return [] }
    let hidden = ModelVisibility.hiddenModelIDs(
      capabilities: capability,
      userHiddenModels: userHiddenModels,
      agentKind: agent.kind,
      runtimeVariant: runtimeVariant ?? ModelVisibility.guiRuntimeVariant(
        for: agent, presentationMode: presentationMode)
    )
    let visibleIDs = ModelVisibility.visiblePickerIDs(
      from: raw.map(\.modelID),
      hidden: hidden,
      currentModelID: currentModelID
    )
    let visibleIDsSet = Set(visibleIDs)
    let visible = raw.filter { visibleIDsSet.contains($0.modelID) }
    // The projection intersects against the VISIBLE inventory, so hidden
    // members leave the relation and a hidden representative substitutes
    // instead of silently dropping member rows.
    let projected = ModelFamilies.pickerModels(
      accepted: visible.map { (id: $0.modelID, label: $0.label) },
      capabilities: capability,
      acceptedIDs: visibleIDsSet
    )
    guard projected.map(\.id) != visible.map(\.modelID) else { return visible }
    let labels = Dictionary(uniqueKeysWithValues: raw.map { ($0.modelID, $0) })
    let familyRowIDs = Set(
      ModelFamilies.project(capability, accepted: visibleIDsSet).map(\.model))
    return projected.map { row in
      // A projected family row stands for all of its members: it never claims
      // the representative's cost as the family's price.
      if familyRowIDs.contains(row.id) {
        return HomeComposerModel(
          agentKind: agent.kind,
          modelID: row.id,
          label: row.label,
          subProviderLabel: labels[row.id]?.subProviderLabel,
          providerLabel: labels[row.id]?.providerLabel,
          modelDescription: nil
        )
      }
      if let exact = labels[row.id], exact.label == row.label {
        return exact
      }
      return HomeComposerModel(
        agentKind: agent.kind,
        modelID: row.id,
        label: row.label,
        subProviderLabel: labels[row.id]?.subProviderLabel,
        providerLabel: labels[row.id]?.providerLabel,
        modelDescription: labels[row.id]?.modelDescription
      )
    }
  }

  static func normalizedLabel(
    agentKind: String,
    modelID: String,
    advertisedLabel: String
  ) -> String {
    let baseID = modelID.replacingOccurrences(
      of: #"\[[^\]]*\]"#,
      with: "",
      options: .regularExpression
    )
    var label = advertisedLabel
    if advertisedLabel == modelID || advertisedLabel == baseID {
      label = familyLabel(baseID) ?? humanized(baseID)
    } else if agentKind == "codex", modelID.lowercased().hasPrefix("gpt-"),
      !advertisedLabel.localizedCaseInsensitiveContains("GPT"),
      advertisedLabel.first?.isNumber == true
    {
      label = "GPT-\(advertisedLabel)"
    }

    if modelID.contains("["), let hints = bracketHints(modelID), !label.contains(hints) {
      label += " · \(hints)"
    }
    return label
  }

  private static func subProviderLabel(
    modelID: String,
    capability: [String: JSONValue],
    providerLabel: String
  ) -> String? {
    let explicit = capability["modelSubProvider"]?.objectValue?[modelID]?.stringValue
    let derived =
      explicit
      ?? modelID.firstIndex(where: { $0 == "/" || $0 == ":" }).map {
        String(modelID[..<$0])
      }
    guard let id = derived, !id.isEmpty else { return nil }
    let label =
      capability["subProviders"]?.arrayValue?.compactMap(\.objectValue).first {
        $0["id"]?.stringValue == id
      }?["label"]?.stringValue ?? humanized(id)
    return label.localizedCaseInsensitiveCompare(providerLabel) == .orderedSame ? nil : label
  }

  private static func familyLabel(_ modelID: String) -> String? {
    let parts = modelID.split(separator: "-").map(String.init)
    guard !parts.isEmpty else { return nil }
    if parts.first?.lowercased() == "claude", parts.count >= 3 {
      let family = capitalized(parts[1])
      let version = parts.dropFirst(2).prefix(2).joined(separator: ".")
      return "\(family) \(version)"
    }
    if parts.first?.lowercased() == "gpt", parts.count >= 2 {
      return "GPT-" + parts.dropFirst().map(capitalized).joined(separator: " ")
    }
    if parts.first?.lowercased() == "gemini", parts.count >= 2 {
      return "Gemini " + parts.dropFirst().map(capitalized).joined(separator: " ")
    }
    if parts.first?.lowercased() == "composer", parts.count == 2 {
      return "Composer \(parts[1])"
    }
    if modelID == "default" || modelID == "auto" { return HomeStrings.auto }
    return nil
  }

  private static func bracketHints(_ modelID: String) -> String? {
    guard let open = modelID.firstIndex(of: "["), let close = modelID[open...].firstIndex(of: "]")
    else { return nil }
    let values = modelID[modelID.index(after: open)..<close].split(separator: ",")
    var hints: [String] = []
    for value in values {
      let pair = value.split(separator: "=", maxSplits: 1).map(String.init)
      guard pair.count == 2 else { continue }
      switch pair[0] {
      case "context": hints.append(pair[1].uppercased())
      case "reasoning", "effort":
        hints.append(pair[1].lowercased() == "xhigh" ? HomeStrings.extraHigh : capitalized(pair[1]))
      case "fast" where pair[1] == "true": hints.append(HomeStrings.fast)
      default: break
      }
    }
    return hints.isEmpty ? nil : hints.joined(separator: " · ")
  }

  private static func humanized(_ value: String) -> String {
    value.split(whereSeparator: { $0 == "-" || $0 == "_" || $0 == "/" })
      .map { capitalized(String($0)) }
      .joined(separator: " ")
  }

  private static func capitalized(_ value: String) -> String {
    guard let first = value.first else { return value }
    return String(first).uppercased() + value.dropFirst()
  }
}

enum HomeComposerSelector: String, Identifiable {
  case project, model, add, controls, crew
  var id: String { rawValue }
  var title: String {
    switch self {
    case .project: HomeStrings.project
    case .model: HomeStrings.model
    case .add: HomeStrings.context
    case .controls: RichChatStrings.composerControls
    case .crew: RichChatStrings.crew
    }
  }
}

enum HomeComposerWorktree: String, CaseIterable, Identifiable {
  case branch, worktree, worktreeWithChanges
  var id: String { rawValue }
  var label: String {
    switch self {
    case .branch: HomeStrings.branch
    case .worktree: HomeStrings.worktree
    case .worktreeWithChanges: HomeStrings.worktreeWithChanges
    }
  }
  var icon: String {
    switch self {
    case .branch: "point.3.connected.trianglepath.dotted"
    case .worktree: "arrow.triangle.branch"
    case .worktreeWithChanges: "arrow.triangle.merge"
    }
  }
}

enum HomeComposerMCP: String, CaseIterable, Identifiable {
  case browser, crossagents, chrome, computerUse

  var id: String { rawValue }

  var label: String {
    switch self {
    case .browser: HomeStrings.browser
    case .crossagents: HomeStrings.crossagents
    case .chrome: HomeStrings.chrome
    case .computerUse: HomeStrings.computerUse
    }
  }

  var icon: String {
    switch self {
    case .browser: "globe"
    case .crossagents: "person.2"
    case .chrome: "rectangle"
    case .computerUse: "desktopcomputer"
    }
  }
}

enum HomeComposerPhotoKind {
  case photo, screenshot

  var filenamePrefix: String {
    switch self {
    case .photo: "photo"
    case .screenshot: "screenshot"
    }
  }
}

extension String {
  fileprivate var nilIfBlank: String? {
    let value = trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }
}
