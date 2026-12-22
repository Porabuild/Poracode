import Foundation

extension RichChatComposerControlCatalog {
  func modelLabel(_ modelID: String) -> String {
    // A projected family member reads as its family row — the exact native
    // pair label stays reachable only through the raw inventory (desktop
    // parity: the trigger never shows the giant native pair label). The
    // member's exact identity stays visible through the family selectors.
    if let family = ModelFamilies.family(
      for: modelID, in: capabilities, accepted: familyAcceptedIDs)
    {
      return family.label
    }
    return rawModels.first { $0.id == modelID }?.label
      ?? models.first { $0.id == modelID }?.label
      ?? advertisedModels.first { $0.id == modelID }?.label
      ?? modelID
  }

  func selectedModelRow(for configuration: ThreadConfig) -> String {
    if models.contains(where: { $0.id == configuration.model }) {
      return configuration.model
    }
    guard let family = ModelFamilies.family(for: configuration.model, in: capabilities, accepted: familyAcceptedIDs) else {
      return configuration.model
    }
    return models.first { option in
      isProjectedFamilyRow(option.id) && family.members.contains { $0.model == option.id }
    }?.id ?? configuration.model
  }

  /// The accepted id authority for family projection: the live negotiated
  /// model values while a live menu is active, otherwise the raw models.
  var familyAcceptedIDs: Set<String>? {
    negotiated?.model.map { live in Set(live.values.map(\.value)) }
  }

  /// Chooser sections projected from the negotiated group fields — live
  /// `model`-role select values (per-value `group`) and declared `groups`
  /// while a live menu is active, otherwise the two static capability fields
  /// (`subProviders` for section order + labels, `modelSubProvider` for
  /// exact-model membership).
  func modelSections(matching search: String = "") -> [RichChatComposerModelSection] {
    let visible = models.filter { Self.matches($0, search: search) }
    guard !visible.isEmpty else { return [] }
    let membership: [String: JSONValue]?
    var headings: [String: String] = [:]
    var order: [String] = []
    if let live = negotiated?.model {
      membership = Dictionary(
        live.values.compactMap { value in
          value.group.map { (value.value, JSONValue.string($0)) }
        },
        uniquingKeysWith: { first, _ in first }
      )
      for group in live.groups where headings[group.id] == nil {
        headings[group.id] = group.name ?? group.id
        order.append(group.id)
      }
    } else {
      membership = capabilities["modelSubProvider"]?.objectValue
      for value in capabilities["subProviders"]?.arrayValue ?? [] {
        guard let object = value.objectValue,
          let id = object["id"]?.stringValue?.trimmedNonEmpty,
          headings[id] == nil
        else { continue }
        headings[id] = object["label"]?.stringValue?.trimmedNonEmpty ?? id
        order.append(id)
      }
    }
    for option in visible {
      guard let id = Self.groupID(of: option.id, membership: membership),
        headings[id] == nil
      else { continue }
      headings[id] = Self.humanized(id)
      order.append(id)
    }

    var ungrouped: [RichChatComposerOption] = []
    var grouped: [String: [RichChatComposerOption]] = [:]
    for option in visible {
      if let id = Self.groupID(of: option.id, membership: membership), headings[id] != nil {
        grouped[id, default: []].append(option)
      } else {
        ungrouped.append(option)
      }
    }

    var sections: [RichChatComposerModelSection] = []
    if !ungrouped.isEmpty {
      sections.append(RichChatComposerModelSection(groupID: nil, heading: nil, options: ungrouped))
    }
    for id in order {
      guard let options = grouped[id], !options.isEmpty else { continue }
      let heading = headings[id] ?? id
      let redundant =
        options.count == 1
        && options[0].label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
          == heading.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      sections.append(
        RichChatComposerModelSection(
          groupID: id,
          heading: redundant ? nil : heading,
          options: options
        )
      )
    }
    return sections
  }

  /// The negotiated ladder of the session's current model — the authoritative
  /// projection for that model.
  func effortOptions(for modelID: String) -> [RichChatComposerOption] {
    guard negotiated?.isCurrentModel(modelID) == true else {
      return staticEffortOptions(for: modelID)
    }
    guard let live = negotiated?.effort else {
      if ModelFamilies.family(for: modelID, in: capabilities, accepted: familyAcceptedIDs)?.bindings.effort == .model {
        return staticEffortOptions(for: modelID)
      }
      return []
    }
    var seen = Set<String>()
    var sources: [String: RichChatNegotiatedSelectValue] = [:]
    var canonicalIDs: [String] = []
    for value in live.values {
      let canonical = RichChatEffortOrder.canonicalID(value.value)
      guard seen.insert(canonical).inserted else { continue }
      canonicalIDs.append(canonical)
      sources[canonical] = value
    }
    return RichChatEffortOrder.sorted(canonicalIDs).map { id in
      let source = sources[id]
      return RichChatComposerOption(
        id: id,
        label: source?.name ?? Self.effortLabel(id)
      )
    }
  }

  /// The negotiated current effort of the session's model, canonicalized onto
  /// the shared ladder — the truthful fallback selection while the composer
  /// holds no explicit effort. Display only: it never writes `ThreadConfig`.
  func effortDefault(for modelID: String) -> String? {
    guard let current = liveSelect(\.effort, forModel: modelID)?.currentValue else {
      return nil
    }
    return RichChatEffortOrder.canonicalID(current)
  }

  private func staticEffortOptions(for modelID: String) -> [RichChatComposerOption] {
    let values = ModelFamilies.efforts(
      capabilities,
      config: ThreadConfig(model: modelID),
      accepted: familyAcceptedIDs
    )
    return values.map { RichChatComposerOption(id: $0, label: Self.effortLabel($0)) }
  }

  func contextOptions(for modelID: String) -> [RichChatComposerOption] {
    if let live = liveSelect(\.context, forModel: modelID) {
      return live.values.map { value in
        RichChatComposerOption(id: value.value, label: value.name ?? Self.humanized(value.value))
      }
    }
    let all = Self.options(capabilities["contextSizes"])
    guard
      let allowed = capabilities["modelContextSizes"]?.objectValue?[modelID]?.arrayValue?
        .compactMap(\.stringValue)
    else { return all }
    // Per-model order declares the default; the global list only supplies labels.
    return allowed.compactMap { id in all.first { $0.id == id } }
  }

  /// Static app mode options only. Live `mode`-role selects never project here.
  func modeOptions(for modelID: String) -> [RichChatComposerOption] {
    Self.options(capabilities["modes"])
  }

  static func nonPlanMode(in options: [RichChatComposerOption]) -> String? {
    options.first { $0.id == "agent" }?.id ?? options.first { $0.id != "plan" }?.id
  }

  static func modeAfterToggling(
    _ id: String, current: String?, options: [RichChatComposerOption]
  ) -> String? {
    guard options.contains(where: { $0.id == id }) else { return current }
    return current == id ? nonPlanMode(in: options) ?? current : id
  }

  /// Older preferences remain readable, but Plan belongs to the current draft.
  /// Normalize only while restoring defaults, never while editing that draft.
  static func restoredDraftMode(_ preferred: String?, capabilities: [String: JSONValue]) -> String? {
    guard preferred == "plan" else { return preferred }
    let modes = Self.options(capabilities["modes"])
    return nonPlanMode(in: modes) ?? modes.first?.id ?? "agent"
  }

  private func liveSelect(
    _ keyPath: KeyPath<RichChatNegotiatedControls, RichChatNegotiatedSelect?>,
    forModel modelID: String
  ) -> RichChatNegotiatedSelect? {
    guard let negotiated, negotiated.isCurrentModel(modelID) else { return nil }
    return negotiated[keyPath: keyPath]
  }

  /// Every advertised approval policy: the authority for edits.
  var permissionOptions: [RichChatComposerOption] {
    Self.options(capabilities["approvalPolicies"])
  }

  /// The picker's options: Auto and Trusted plus the current policy unless the
  /// host shows all permission modes (`PermissionModes.visibleApprovalPolicies`).
  func visiblePermissionOptions(_ configuration: ThreadConfig) -> [RichChatComposerOption] {
    PermissionModes.visibleApprovalPolicies(capabilities, options: permissionOptions, id: \.id,
      currentPolicy: effectivePermissionPolicy(configuration), showAll: showAllPermissionModes)
  }

  /// The permission control's shape. With the setting off, a provider with a
  /// Trusted mode but no Auto mode collapses to a single Trusted toggle whose
  /// off state is a restricted fallback policy.
  var permissionControl: RichChatPermissionControl {
    guard !showAllPermissionModes, PermissionModes.autoApproval(capabilities) == nil,
      let trusted = PermissionModes.trustedApprovalPolicy(capabilities),
      let fallback = PermissionModes.restrictedFallback(capabilities, options: permissionOptions.map(\.id))
    else { return .picker }
    return .trustedToggle(trustedPolicy: trusted, fallbackPolicy: fallback)
  }

  /// Whether the composer offers any permission choice at all.
  func offersPermissionChoice(_ configuration: ThreadConfig) -> Bool {
    if case .trustedToggle = permissionControl { return true }
    return visiblePermissionOptions(configuration).count > 1
  }

  func isTrustedPermissionSelected(_ configuration: ThreadConfig) -> Bool {
    guard case .trustedToggle(let trusted, _) = permissionControl,
      let option = permissionOptions.first(where: { $0.id == trusted }) else { return false }
    return isPermissionOptionSelected(option, configuration: configuration)
  }

  /// Switch the Trusted toggle: on applies the Trusted posture, off the
  /// restricted fallback.
  func applyTrustedPermission(_ isOn: Bool, to configuration: inout ThreadConfig) {
    guard case .trustedToggle(let trusted, let fallback) = permissionControl else { return }
    applyPermissionPolicy(isOn ? trusted : fallback, to: &configuration)
  }

  func effectivePermissionPolicy(_ configuration: ThreadConfig) -> String? {
    configuration.approvalPolicy?.trimmedNonEmpty ?? capabilities["defaultApprovalPolicy"]?.stringValue
  }

  /// Auto and Trusted use the unified localized labels; restricted modes keep
  /// the provider's label.
  func permissionOptionLabel(_ option: RichChatComposerOption) -> String {
    switch PermissionModes.classify(capabilities, policy: option.id) {
    case .trusted: RichChatStrings.trustedPermission
    case .auto: RichChatStrings.autoPermission
    case .restricted: RichChatStrings.permissionOption(option.label)
    }
  }

  /// An option is selected when the policy matches and its declared Auto or
  /// Trusted companions (reviewer, sandbox) match too.
  func isPermissionOptionSelected(_ option: RichChatComposerOption, configuration: ThreadConfig) -> Bool {
    guard effectivePermissionPolicy(configuration) == option.id else { return false }
    let kind = PermissionModes.classify(capabilities, policy: option.id)
    return kind == .restricted || permissionConfigurationKind(configuration) == kind
  }

  func permissionSelectionLabel(_ configuration: ThreadConfig) -> String {
    let policy = effectivePermissionPolicy(configuration)
    guard let option = permissionOptions.first(where: { $0.id == policy }) else { return policy ?? HomeStrings.permissions }
    if isPermissionOptionSelected(option, configuration: configuration),
      PermissionModes.classify(capabilities, policy: option.id) != .restricted {
      return permissionOptionLabel(option)
    }
    let label = RichChatStrings.permissionOption(option.label)
    if let reviewer = configuration.approvalsReviewer?.trimmedNonEmpty {
      return "\(label) · \(Self.humanized(reviewer))"
    }
    return label
  }

  /// Auto and Trusted apply their declared reviewer and sandbox together with
  /// the policy; a policy-only change must never be presented as unrestricted
  /// file access. Restricted modes restore the provider defaults.
  func applyPermissionPolicy(_ policy: String, to configuration: inout ThreadConfig) {
    guard permissionOptions.contains(where: { $0.id == policy }) else { return }
    configuration.approvalPolicy = policy
    let defaultSandbox = capabilities["defaultSandboxMode"]?.stringValue
    let defaultReviewer = capabilities["defaultApprovalsReviewer"]?.stringValue
    let auto = PermissionModes.autoApproval(capabilities)
    let trustedSandbox = PermissionModes.trustedSandboxMode(capabilities)
    switch PermissionModes.classify(capabilities, policy: policy) {
    case .trusted:
      if let sandbox = trustedSandbox, PermissionModes.supportsSandboxMode(capabilities, sandbox) {
        configuration.sandboxMode = sandbox
      }
      if defaultReviewer != nil || auto?.approvalsReviewer != nil { configuration.approvalsReviewer = "" }
    case .auto:
      if let sandbox = auto?.sandboxMode ?? defaultSandbox,
        PermissionModes.supportsSandboxMode(capabilities, sandbox)
      {
        configuration.sandboxMode = sandbox
      }
      if let reviewer = auto?.approvalsReviewer ?? defaultReviewer { configuration.approvalsReviewer = reviewer }
    case .restricted:
      let restrictedSandbox = (defaultSandbox != trustedSandbox ? defaultSandbox : nil)
        ?? (auto?.sandboxMode != trustedSandbox ? auto?.sandboxMode : nil)
        ?? PermissionModes.optionIDs(capabilities["sandboxModes"]).first(where: { $0 != trustedSandbox })
      if let restrictedSandbox, PermissionModes.supportsSandboxMode(capabilities, restrictedSandbox) {
        configuration.sandboxMode = restrictedSandbox
      }
      if let defaultReviewer {
        configuration.approvalsReviewer = defaultReviewer
      } else if auto?.approvalsReviewer != nil {
        configuration.approvalsReviewer = ""
      }
    }
  }

  private func permissionConfigurationKind(_ configuration: ThreadConfig) -> PermissionModeKind {
    PermissionModes.classify(capabilities, approvalPolicy: effectivePermissionPolicy(configuration),
      approvalsReviewer: configuration.approvalsReviewer,
      sandboxMode: configuration.sandboxMode?.trimmedNonEmpty ?? capabilities["defaultSandboxMode"]?.stringValue)
  }

  func supportsFast(_ modelID: String) -> Bool {
    if ModelFamilies.family(for: modelID, in: capabilities, accepted: familyAcceptedIDs)?.bindings.fast == .model {
      return ModelFamilies.fastAvailable(
        capabilities,
        config: ThreadConfig(model: modelID),
        accepted: familyAcceptedIDs
      )
    }
    if let negotiated, negotiated.isCurrentModel(modelID) {
      return negotiated.hasFastSelect
    }
    return ModelFamilies.fastAvailable(
      capabilities,
      config: ThreadConfig(model: modelID),
      accepted: familyAcceptedIDs
    )
  }

  func supportsThinking(_ modelID: String) -> Bool {
    if let negotiated, negotiated.isCurrentModel(modelID) {
      return negotiated.hasThinkingSelect
    }
    return capabilities["thinkingModels"]?.arrayValue?.compactMap(\.stringValue).contains(modelID)
      == true
  }

  /// Workflow mode is a static per-model capability (`workflowModels`); unlike
  /// Fast/Thinking it has no live negotiated variant.
  func supportsWorkflows(_ modelID: String) -> Bool {
    HomeComposerCatalog.supportsWorkflows(capabilities: capabilities, modelID: modelID)
  }

  /// The provider's own name for the mode, or the localized generic fallback.
  var workflowsLabel: String {
    HomeComposerCatalog.workflowLabel(capabilities: capabilities) ?? RichChatStrings.workflows
  }

  /// A model change must not carry workflow mode onto a model that does not
  /// offer it. Absent stays absent: the default is off, never defaulted on.
  func clearUnsupportedWorkflows(in configuration: inout ThreadConfig) {
    if configuration.workflows == true, !supportsWorkflows(configuration.model) {
      configuration.workflows = false
    }
  }

  func applyModel(_ modelID: String, to configuration: inout ThreadConfig) {
    if ModelFamilies.family(for: modelID, in: capabilities, accepted: familyAcceptedIDs) != nil {
      if let patch = ModelFamilies.apply(
        .model(modelID), to: configuration, capabilities: capabilities,
        accepted: familyAcceptedIDs)
      {
        applySelectionPatch(patch, exactPick: true, to: &configuration)
      }
      return
    }

    let previous = configuration
    if modelID == configuration.model {
      configuration = ModelSelectionBindings.applying(.exactModel, previous: previous, next: previous,
        owner: selectionOwner) ?? previous
      return
    }
    let efforts = effortOptions(for: modelID)
    let effortIDs = Set(efforts.map(\.id))
    configuration.effort = modelPreferences[modelID]?.effort.flatMap { effortIDs.contains($0) ? $0 : nil }
      ?? defaultEffort(for: modelID, available: effortIDs)

    let contexts = contextOptions(for: modelID)
    let contextIDs = Set(contexts.map(\.id))
    if let context = configuration.contextSize, !contextIDs.contains(context) {
      configuration.contextSize =
        contexts.first?.id
        ?? capabilities["defaultContextSize"]?.stringValue
    }

    configuration.model = modelID
    let usableFast = supportsFast(modelID) && capabilities["fastDisabledReason"]?.stringValue?.isEmpty != false
    configuration.fast = usableFast ? (modelPreferences[modelID]?.fast
      ?? selectionOwner.flatMap { ProviderUIRegistry.bundled?.fast(for: $0.agentKind) } ?? false) : false
    configuration.thinking = supportsThinking(modelID)
    clearUnsupportedWorkflows(in: &configuration)
    configuration = ModelSelectionBindings.applying(.exactModel, previous: previous, next: configuration,
      owner: selectionOwner) ?? previous
  }

  private func defaultEffort(for modelID: String, available: Set<String>) -> String? {
    if let negotiated, negotiated.isCurrentModel(modelID) {
      guard let candidate = effortDefault(for: modelID) else { return nil }
      return available.contains(candidate) ? candidate : nil
    }
    let candidate =
      capabilities["modelDefaultEfforts"]?.objectValue?[modelID]?.stringValue
      ?? capabilities["defaultEffort"]?.stringValue
    guard let candidate, available.contains(candidate) else { return nil }
    return candidate
  }

  static func groupID(
    of modelID: String,
    membership: [String: JSONValue]?
  ) -> String? {
    if let mapped = membership?[modelID]?.stringValue?.trimmedNonEmpty { return mapped }
    guard let split = modelID.firstIndex(where: { $0 == "/" || $0 == ":" }) else { return nil }
    return String(modelID[..<split]).trimmedNonEmpty
  }

  static func matches(_ option: RichChatComposerOption, search: String) -> Bool {
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return true }
    return [option.label, option.id].contains { $0.localizedCaseInsensitiveContains(query) }
  }

  static func options(_ value: JSONValue?) -> [RichChatComposerOption] {
    value?.arrayValue?.compactMap { value in
      if let id = value.stringValue, !id.isEmpty {
        return RichChatComposerOption(id: id, label: humanized(id))
      }
      guard let object = value.objectValue,
        let id = object["id"]?.stringValue,
        !id.isEmpty
      else { return nil }
      let advertised = object["label"]?.stringValue?
        .trimmingCharacters(in: .whitespacesAndNewlines)
      return RichChatComposerOption(
        id: id,
        label: advertised.flatMap { $0.isEmpty ? nil : $0 } ?? humanized(id)
      )
    } ?? []
  }

  static func effortLabel(_ value: String) -> String {
    value.lowercased() == "xhigh" ? HomeStrings.extraHigh : humanized(value)
  }

  static func humanized(_ value: String) -> String {
    value.split(whereSeparator: { $0 == "-" || $0 == "_" })
      .map { part in
        guard let first = part.first else { return "" }
        return String(first).uppercased() + part.dropFirst()
      }
      .joined(separator: " ")
  }

  static func liveModelLabel(
    _ value: RichChatNegotiatedSelectValue,
    agentKind: String
  ) -> String {
    if let name = value.name { return name }
    return HomeComposerCatalog.normalizedLabel(
      agentKind: agentKind,
      modelID: value.value,
      advertisedLabel: value.value
    )
  }
}

private extension String {
  var trimmedNonEmpty: String? {
    let value = trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }
}
