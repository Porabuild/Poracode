import Foundation
import SwiftUI

struct RichChatComposerOption: Identifiable, Equatable {
  let id: String
  let label: String
  /// Provider-content pricing text, surfaced verbatim as a muted row hint.
  /// Projected family rows never carry one — the representative's cost does
  /// not describe the whole family.
  var modelDescription: String?

  init(id: String, label: String, modelDescription: String? = nil) {
    self.id = id
    self.label = label
    self.modelDescription = modelDescription
  }
}

/// The composer permission control: a picker of the visible approval
/// policies, or (with "Show all permission modes" off and no Auto mode) a
/// single Trusted toggle that falls back to a restricted policy when off.
enum RichChatPermissionControl: Equatable {
  case picker
  case trustedToggle(trustedPolicy: String, fallbackPolicy: String)
}

/// One rendered run of the model chooser: an optional heading followed by its
/// options. Headings are provider content (advertised group labels), never app
/// strings; `heading == nil` renders a plain unheaded run.
struct RichChatComposerModelSection: Identifiable, Equatable {
  let groupID: String?
  let heading: String?
  let options: [RichChatComposerOption]

  var id: String { groupID ?? "" }
}

struct RichChatSlashCommandOption: Identifiable, Equatable {
  let id: String
  let displayID: String
  let label: String
  let description: String?
  let argumentHint: String?
  let skill: RichChatSelectedSkill?
}

struct RichChatComposerControlCatalog {
  let agentLabel: String?
  let selectionOwner: ModelSelectionOwner?
  let capabilities: [String: JSONValue]
  /// The visible advertised choices before family projection — the
  /// visibility-filtered inventory retained as the exact-choice authority and
  /// for native label resolution of family member UIDs. The unfiltered
  /// capability inventory stays the authority for edit resolution, so a
  /// hidden configured member keeps its controls.
  let rawModels: [RichChatComposerOption]
  let advertisedModels: [RichChatComposerOption]
  let rowAuthority: Set<String>
  /// The chooser rows: the visible inventory with every represented family
  /// member collapsed into one labeled family row (no descriptor → identical
  /// list).
  let models: [RichChatComposerOption]
  private let threadSlashCommands: [RemoteSlashCommand]?
  /// Negotiated live session controls. `nil` (absent, retired, or malformed
  /// inventory) leaves every control on the exact static capability path.
  private let negotiated: RichChatNegotiatedControls?
  private let modelPreferences: [String: ComposerModelPreference]
  /// The host's "Show all permission modes" setting; off limits the
  /// permission picker to Auto and Trusted (see `PermissionModes`).
  let showAllPermissionModes: Bool

  var contextSizeReloadStopsSubagents: Bool {
    capabilities["contextSizeReloadStopsSubagents"]?.boolValue == true
  }

  func confirmsContextChange(from previous: ThreadConfig, to next: ThreadConfig, hasStartedSession: Bool) -> Bool {
    guard hasStartedSession, capabilities["contextSizeChangeReloadsSession"]?.boolValue == true else { return false }
    return previous.contextSize != next.contextSize
  }

  init(
    agentStatus: AgentStatusRecord?,
    presentationMode: ThreadPresentationMode,
    configuration: ThreadConfig,
    threadSlashCommands: [RemoteSlashCommand]? = nil,
    sessionConfigOptions: JSONValue? = nil,
    hiddenModels: [String: [String]]? = nil,
    agentInstanceID: String? = nil,
    modelPreferences: [String: ComposerModelPreference] = [:],
    showAllPermissionModes: Bool = false
  ) {
    self.showAllPermissionModes = showAllPermissionModes
    agentLabel = agentStatus?.label
    selectionOwner = agentStatus.map { ModelSelectionOwner(agentKind: $0.kind,
      agentInstanceID: agentInstanceID, presentationMode: presentationMode) }
    capabilities =
      agentStatus.map {
        HomeComposerCatalog.capabilities(for: $0, presentationMode: presentationMode, runtimeVariant: configuration.runtimeVariant)
      } ?? [:]
    self.threadSlashCommands = threadSlashCommands
    negotiated = RichChatNegotiatedControls(sessionConfigOptions)
    self.modelPreferences = modelPreferences
    // Catalog pricing by exact UID: static rows carry it natively; live rows
    // inherit it from the same static inventory their ids come from.
    let descriptionByModelID = Dictionary(
      capabilities["models"]?.arrayValue?.compactMap { value -> (String, String)? in
        guard let object = value.objectValue,
          let id = object["id"]?.stringValue,
          let description = object["description"]?.stringValue
        else { return nil }
        return (id, description)
      } ?? [],
      uniquingKeysWith: { first, _ in first }
    )
    let advertised: [RichChatComposerOption]
    if let live = negotiated?.model {
      // The live negotiated menu replaces the static GUI-accepted values:
      // exact opaque ids, native labels when named, advertised order,
      // duplicate values deduplicated on their first appearance. An
      // observed-empty value list is still the live menu — only the
      // currently configured model is inserted below for display.
      var seen = Set<String>()
      advertised = live.values.compactMap { value in
        guard seen.insert(value.value).inserted else { return nil }
        return RichChatComposerOption(
          id: value.value,
          label: Self.liveModelLabel(value, agentKind: agentStatus?.kind ?? ""),
          modelDescription: descriptionByModelID[value.value]
        )
      }
    } else {
      advertised =
        agentStatus.map {
          HomeComposerCatalog.models(for: $0, presentationMode: presentationMode, runtimeVariant: configuration.runtimeVariant)
        }?
        .map {
          RichChatComposerOption(
            id: $0.modelID, label: $0.label, modelDescription: $0.modelDescription)
        } ?? []
    }
    // Visibility is a menu preference, never a capability change: hidden rows
    // leave the chooser while the full inventory keeps resolving edits, and
    // the configured model is re-admitted so it stays labeled and resumable.
    let hidden = ModelVisibility.hiddenModelIDs(
      capabilities: capabilities,
      userHiddenModels: hiddenModels,
      agentKind: agentStatus?.kind ?? "",
      runtimeVariant: configuration.runtimeVariant ?? ModelVisibility.guiRuntimeVariant(
        for: agentStatus, presentationMode: presentationMode)
    )
    let visibleIDs = ModelVisibility.visiblePickerIDs(
      from: advertised.map(\.id),
      hidden: hidden,
      currentModelID: configuration.model
    )
    let visibleSet = Set(visibleIDs)
    let visibleAdvertised = advertised.filter { visibleSet.contains($0.id) }
    rawModels = visibleAdvertised
    // Family projection intersects members with the VISIBLE accepted
    // inventory (the live menu when negotiated is active, otherwise the
    // visible raw models), so a retired, unknown, or hidden member never
    // widens the visible rows and a hidden representative substitutes.
    let liveIDs = negotiated?.model.map { live in
      Set(live.values.map(\.value).filter { visibleSet.contains($0) })
    }
    let rowAuthority = liveIDs ?? visibleSet
    self.advertisedModels = advertised
    self.rowAuthority = rowAuthority
    let familyRowIDs = Set(
      ModelFamilies.project(capabilities, accepted: rowAuthority).map(\.model))
    let acceptedPairs = visibleAdvertised.map { (id: $0.id, label: $0.label) }
    let projected = ModelFamilies.pickerModels(
      accepted: acceptedPairs,
      capabilities: capabilities,
      acceptedIDs: rowAuthority
    ).map { row in
      // A projected family row stands for all of its members: it never claims
      // the representative's cost as the family's price.
      RichChatComposerOption(
        id: row.id,
        label: row.label,
        modelDescription: familyRowIDs.contains(row.id)
          ? nil : descriptionByModelID[row.id]
      )
    }
    var options = projected
    if !options.contains(where: { $0.id == configuration.model }),
      !ModelFamilies.pickerRepresents(
        configuration.model,
        capabilities: capabilities,
        acceptedIDs: rowAuthority
      )
    {
      options.insert(
        RichChatComposerOption(
          id: configuration.model,
          label: advertised.first(where: { $0.id == configuration.model })?.label
            ?? HomeComposerCatalog.normalizedLabel(
              agentKind: agentStatus?.kind ?? "",
              modelID: configuration.model,
              advertisedLabel: configuration.model
            )
        ),
        at: 0
      )
    }
    models = options
  }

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
  /// exact-model membership). Ungrouped models lead in advertised order, then
  /// sections in declared order with their members in advertised order;
  /// membership targets that never declared themselves keep their first-seen
  /// position under a humanized heading. Sections without visible models
  /// disappear, and a lone model whose label already says the heading renders
  /// without one — the projection only ever drops redundant headings, never
  /// choices. Capabilities without either field project one unheaded run, so
  /// an ungrouped menu renders exactly as before. `search` narrows the visible
  /// set first, mirroring the desktop menu whose headings re-evaluate against
  /// what remains visible.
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
  /// projection for that model: ids canonicalize onto the shared ladder
  /// (`extra-high` → `xhigh`, aliases deduplicated on first appearance) and
  /// sort weakest → strongest, while native labels win when named. A missing
  /// selector or an observed-empty value list is an authoritative empty ladder
  /// (`[]`), never a fallback to the static projection. Scoped strictly to the
  /// live model descriptor's `currentValue` — an optimistically picked model
  /// keeps the static projection until the host reports it as the negotiated
  /// model. The retained raw JSON keeps every native wire id exact.
  func effortOptions(for modelID: String) -> [RichChatComposerOption] {
    guard negotiated?.isCurrentModel(modelID) == true else {
      return staticEffortOptions(for: modelID)
    }
    guard let live = negotiated?.effort else { return [] }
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
  /// Anchored models with no advertised current value claim no default.
  func effortDefault(for modelID: String) -> String? {
    guard let current = liveSelect(\.effort, forModel: modelID)?.currentValue else {
      return nil
    }
    return RichChatEffortOrder.canonicalID(current)
  }

  private func staticEffortOptions(for modelID: String) -> [RichChatComposerOption] {
    // Inside a model-bound family this is the encoded ladder reachable from
    // the current member (weakest → strongest); otherwise the ordinary
    // advertised ladder, unsorted as before.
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

  /// Static app mode options only. Live `mode`-role selects never project
  /// here: native mode ids (`smart`, `bypass`, `ask`, …) are the agent's
  /// approval choices, not the `ThreadConfig.mode` enum (`agent`/`plan`) this
  /// picker dispatches — returning them would write invalid controls. The
  /// static controls stay until the host binds mode semantics.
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

  /// A live control is offered only while the picker's model is the one the
  /// session currently negotiated; every other model keeps the static
  /// capability projection. The observed select returns as-is — an empty
  /// value list is an authoritative empty control, not a fallback trigger.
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

  var slashCommands: [RichChatSlashCommandOption] {
    if let threadSlashCommands {
      return Self.deduplicated(threadSlashCommands.compactMap(Self.slashCommand))
    }
    var seen = Set<String>()
    return capabilities["slashCommands"]?.arrayValue?.compactMap { value in
      guard let object = value.objectValue,
        let id = object["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
        !id.isEmpty,
        let label = object["label"]?.stringValue?.trimmingCharacters(
          in: .whitespacesAndNewlines),
        !label.isEmpty
      else { return nil }
      let displayID =
        object["section"]?.stringValue == "skills"
        ? object["skillName"]?.stringValue ?? id
        : id
      guard seen.insert(displayID.lowercased()).inserted else { return nil }
      return RichChatSlashCommandOption(
        id: id,
        displayID: displayID,
        label: label,
        description: object["description"]?.stringValue,
        argumentHint: object["argumentHint"]?.stringValue,
        skill: Self.skill(from: object)
      )
    } ?? []
  }

  func slashSuggestions(for draft: String, selection: NSRange? = nil) -> [RichChatSlashCommandOption] {
    if let reference = RichChatSkillReference.atCaret(in: draft, selection: selection) {
      return slashCommands.filter {
        $0.skill != nil && (reference.query.isEmpty || $0.displayID.localizedCaseInsensitiveContains(reference.query))
      }
    }
    guard draft.hasPrefix("/"), !draft.contains(where: { $0.isWhitespace }) else { return [] }
    let query = String(draft.dropFirst()).lowercased()
    return slashCommands.filter {
      $0.displayID.lowercased().hasPrefix(query) || $0.id.lowercased().hasPrefix(query)
    }

  }

  /// The existing first-class toggles, gated on the negotiated model by the
  /// presence of a nonempty live `fast`/`thinking` select — mirroring the
  /// shared capability projection. The gate is authoritative for the anchored
  /// model: a missing role clears it, and boolean or `unsupported` role shapes
  /// never grant it (the host tags observation-only booleans). The toggle's
  /// state itself is the `ThreadConfig` boolean, never inferred from native
  /// ids. Every other model keeps the static capability list.
  func supportsFast(_ modelID: String) -> Bool {
    if let negotiated, negotiated.isCurrentModel(modelID) {
      return negotiated.hasFastSelect
    }
    // Inside a model-bound family an opposite-Fast sibling must exist for the
    // current tuple; otherwise the static fastModels capability applies.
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
    // A family target resolves through the relation: the row click adopts (or
    // retains) an exact member atomically, and the encoded carriers stay
    // inert. An unavailable resolution — meaningful thinking/context that
    // cannot ride beneath the patch, or a retired member — leaves the
    // configuration unchanged instead of half-applying.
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
    // The negotiated model's live current effort is the authoritative default
    // (canonicalized onto the shared ladder); the projected capability carries
    // no static default for it, so neither the per-model nor the global static
    // fallback applies while the inventory is anchored to this model.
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

  /// Group membership is the negotiated exact-model map; unmapped ids fall
  /// back to the shape-based `vendor/model` split the shared catalog also uses
  /// for sub-provider hints. Anything without a group stays ungrouped.
  private static func groupID(
    of modelID: String,
    membership: [String: JSONValue]?
  ) -> String? {
    if let mapped = membership?[modelID]?.stringValue?.trimmedNonEmpty { return mapped }
    guard let split = modelID.firstIndex(where: { $0 == "/" || $0 == ":" }) else { return nil }
    return String(modelID[..<split]).trimmedNonEmpty
  }

  private static func matches(_ option: RichChatComposerOption, search: String) -> Bool {
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return true }
    return [option.label, option.id].contains { $0.localizedCaseInsensitiveContains(query) }
  }

  private static func options(_ value: JSONValue?) -> [RichChatComposerOption] {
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

  private static func skill(from object: [String: JSONValue]) -> RichChatSelectedSkill? {
    guard let name = object["skillName"]?.stringValue,
      let invocation = object["skillInvocation"]?.stringValue,
      let provider = object["skillProvider"]?.stringValue,
      let scopeValue = object["skillScope"]?.stringValue,
      let scope = ThreadPromptSegment.Scope(rawValue: scopeValue)
    else { return nil }
    return RichChatSelectedSkill(
      name: name,
      path: object["skillPath"]?.stringValue,
      invocation: invocation,
      provider: provider,
      scope: scope,
      pluginID: object["pluginId"]?.stringValue,
      pluginName: object["pluginName"]?.stringValue
    )
  }

  private static func slashCommand(_ command: RemoteSlashCommand) -> RichChatSlashCommandOption? {
    let id = command.id.trimmingCharacters(in: .whitespacesAndNewlines)
    let label = command.label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !id.isEmpty, !label.isEmpty else { return nil }
    let displayID = command.section == "skills" ? command.skillName ?? id : id
    let skill: RichChatSelectedSkill?
    if let name = command.skillName,
      let invocation = command.skillInvocation,
      let provider = command.skillProvider,
      let scopeValue = command.skillScope,
      let scope = ThreadPromptSegment.Scope(rawValue: scopeValue)
    {
      skill = RichChatSelectedSkill(
        name: name,
        path: command.skillPath,
        invocation: invocation,
        provider: provider,
        scope: scope,
        pluginID: command.pluginId,
        pluginName: command.pluginName
      )
    } else {
      skill = nil
    }
    return RichChatSlashCommandOption(
      id: id,
      displayID: displayID,
      label: label,
      description: command.description,
      argumentHint: command.argumentHint,
      skill: skill
    )
  }

  private static func deduplicated(
    _ commands: [RichChatSlashCommandOption]
  ) -> [RichChatSlashCommandOption] {
    var seen = Set<String>()
    return commands.filter { seen.insert($0.displayID.lowercased()).inserted }
  }

  static func effortLabel(_ value: String) -> String {
    value.lowercased() == "xhigh" ? HomeStrings.extraHigh : humanized(value)
  }

  private static func humanized(_ value: String) -> String {
    value.split(whereSeparator: { $0 == "-" || $0 == "_" })
      .map { part in
        guard let first = part.first else { return "" }
        return String(first).uppercased() + part.dropFirst()
      }
      .joined(separator: " ")
  }

  /// Live menu labels are provider content: the native name verbatim when the
  /// descriptor names the value, otherwise the same normalized fallback the
  /// static menu uses for an id-only advertisement.
  private static func liveModelLabel(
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

struct RichChatComposerControlsSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.composerPreferences) private var preferences
  @Binding private var configuration: ThreadConfig
  let agentStatus: AgentStatusRecord?
  let presentationMode: ThreadPresentationMode
  /// Live negotiated session controls for the open thread; nil keeps the
  /// static capability projection.
  private let sessionConfigOptions: JSONValue?
  /// User-saved visibility lists; nil leaves the provider defaults in charge.
  private let hiddenModels: [String: [String]]?
  private let showAllPermissionModes: Bool
  @State private var draft: ThreadConfig
  @State private var showsContextReloadConfirmation = false
  private let hasStartedSession: Bool
  private let bindingsReadOnly: Bool
  private let agentInstanceID: String?

  init(
    configuration: Binding<ThreadConfig>,
    agentStatus: AgentStatusRecord?,
    presentationMode: ThreadPresentationMode,
    sessionConfigOptions: JSONValue? = nil,
    hiddenModels: [String: [String]]? = nil,
    showAllPermissionModes: Bool = false,
    hasStartedSession: Bool = false,
    bindingsReadOnly: Bool = false,
    agentInstanceID: String? = nil
  ) {
    self.showAllPermissionModes = showAllPermissionModes
    self.hasStartedSession = hasStartedSession
    self.bindingsReadOnly = bindingsReadOnly
    self.agentInstanceID = agentInstanceID
    _configuration = configuration
    self.agentStatus = agentStatus
    self.presentationMode = presentationMode
    self.sessionConfigOptions = sessionConfigOptions
    self.hiddenModels = hiddenModels
    _draft = State(initialValue: configuration.wrappedValue)
  }

  private var catalog: RichChatComposerControlCatalog {
    RichChatComposerControlCatalog(
      agentStatus: agentStatus,
      presentationMode: presentationMode,
      configuration: draft,
      sessionConfigOptions: sessionConfigOptions,
      hiddenModels: hiddenModels,
      agentInstanceID: agentInstanceID,
      modelPreferences: agentStatus.map { preferences?.modelPreferences(for: .init(agentKind: $0.kind,
        agentInstanceID: agentInstanceID, presentationMode: presentationMode), runtimeVariant: draft.runtimeVariant) ?? [:] } ?? [:],
      showAllPermissionModes: showAllPermissionModes
    )
  }

  var body: some View {
    NavigationStack {
      Form {
        RichChatComposerConfigurationFields(
          draft: $draft, catalog: catalog, bindingsReadOnly: bindingsReadOnly
        )
      }
      .navigationTitle(RichChatStrings.composerControls)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(RichChatStrings.cancel) { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(RichChatStrings.save) {
            if catalog.confirmsContextChange(from: configuration, to: draft, hasStartedSession: hasStartedSession) {
              showsContextReloadConfirmation = true
            } else {
              configuration = ModelSelectionBindings.validated(draft, owner: catalog.selectionOwner)
              dismiss()
            }
          }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .alert(RichChatStrings.contextWindow, isPresented: $showsContextReloadConfirmation) {
      Button(RichChatStrings.cancel, role: .cancel) {}
      Button(RichChatStrings.save) {
        configuration = ModelSelectionBindings.validated(draft, owner: catalog.selectionOwner)
        dismiss()
      }
    } message: {
      Text(catalog.contextSizeReloadStopsSubagents
        ? RichChatStrings.contextReloadBody + "\n\n" + RichChatStrings.contextReloadStopsSubagents
        : RichChatStrings.contextReloadBody)
    }
  }


}

private extension String {
  var trimmedNonEmpty: String? {
    let value = trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }
}

extension ThreadConfig {
  var richChatObject: [String: RichJSON] {
    guard let data = try? JSONEncoder().encode(self),
      let value = try? RichJSON.decode(data),
      let object = value.objectValue
    else { return ["model": .string(model)] }
    return object
  }
}
