import Foundation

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
  let threadSlashCommands: [RemoteSlashCommand]?
  /// Negotiated live session controls. `nil` (absent, retired, or malformed
  /// inventory) leaves every control on the exact static capability path.
  let negotiated: RichChatNegotiatedControls?
  let modelPreferences: [String: ComposerModelPreference]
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
