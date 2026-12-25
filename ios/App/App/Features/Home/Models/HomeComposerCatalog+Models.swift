import Foundation

extension HomeComposerCatalog {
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
    let familyRowIDs = Set(
      ModelFamilies.project(capability, accepted: visibleIDsSet).map(\.model))
    guard !familyRowIDs.isEmpty
      || projected.map(\.id) != visible.map(\.modelID)
      || projected.map(\.label) != visible.map(\.label)
    else { return visible }
    let labels = Dictionary(uniqueKeysWithValues: raw.map { ($0.modelID, $0) })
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

  static func subProviderLabel(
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
  case project, model, add, controls, crew, repositories
  var id: String { rawValue }
  var title: String {
    switch self {
    case .project: HomeStrings.project
    case .model: HomeStrings.model
    case .add: HomeStrings.context
    case .controls: RichChatStrings.composerControls
    case .crew: RichChatStrings.crew
    case .repositories: RepositoriesStrings.repositories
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
