import Foundation

struct RemoteIntegrationsSchedulePickerOption: Identifiable, Equatable {
  let id: String
  let label: String
}

enum RemoteIntegrationsScheduleAgentCatalog {
  static func available(_ agents: [AgentStatusRecord]) -> [AgentStatusRecord] {
    var kinds = Set<String>()
    return agents.filter { kinds.insert($0.kind).inserted }
  }

  static func selectDefault<Draft: RemoteIntegrationsAgentSelectionDraft>(
    in draft: inout Draft,
    agents: [AgentStatusRecord]
  ) {
    guard let agent = agents.first else { return }
    selectAgent(agent.kind, in: &draft, agents: agents)
  }

  static func defaultConfiguration(
    for agent: AgentStatusRecord
  ) -> RemoteIntegrationsAgentConfig? {
    guard let model = models(agent).first?.modelID else { return nil }
    return RemoteIntegrationsAgentConfig(
      model: model,
      effort: defaultEffort(agent, model: model)
    )
  }

  static func selectAgent<Draft: RemoteIntegrationsAgentSelectionDraft>(
    _ agentKind: String,
    in draft: inout Draft,
    agents: [AgentStatusRecord]
  ) {
    guard let agent = agents.first(where: { $0.kind == agentKind }) else { return }
    draft.agentKind = agent.kind
    draft.model = models(agent).first?.modelID ?? ""
    draft.effort = defaultEffort(agent, model: draft.model) ?? ""
    draft.fast = false
  }

  static func selectModel<Draft: RemoteIntegrationsAgentSelectionDraft>(
    _ model: String,
    in draft: inout Draft,
    agents: [AgentStatusRecord]
  ) {
    guard let agent = agents.first(where: { $0.kind == draft.agentKind }) else { return }
    draft.model = model
    let valid = Set(efforts(agent, model: model))
    if !draft.effort.isEmpty, !valid.contains(draft.effort) {
      draft.effort = defaultEffort(agent, model: model) ?? ""
    }
    let fastModels =
      HomeComposerCatalog.capabilities(for: agent, presentationMode: .gui)[
        "fastModels"
      ]?.arrayValue?.compactMap(\.stringValue) ?? []
    if !fastModels.contains(model) { draft.fast = false }
  }

  static func agentOptions(
    _ agents: [AgentStatusRecord],
    selectedKind: String
  ) -> [RemoteIntegrationsSchedulePickerOption] {
    var values = agents.map { RemoteIntegrationsSchedulePickerOption(id: $0.kind, label: $0.label) }
    if !selectedKind.isEmpty, !values.contains(where: { $0.id == selectedKind }) {
      values.insert(.init(id: selectedKind, label: selectedKind), at: 0)
    }
    return values
  }

  static func modelOptions(
    _ agents: [AgentStatusRecord],
    agentKind: String,
    selectedModel: String
  ) -> [RemoteIntegrationsSchedulePickerOption] {
    var values =
      agents.first(where: { $0.kind == agentKind }).map(models)?.map {
        RemoteIntegrationsSchedulePickerOption(id: $0.modelID, label: $0.label)
      } ?? []
    if !selectedModel.isEmpty, !values.contains(where: { $0.id == selectedModel }) {
      values.insert(.init(id: selectedModel, label: selectedModel), at: 0)
    }
    return values
  }

  static func effortOptions(
    _ agents: [AgentStatusRecord],
    agentKind: String,
    model: String,
    selectedEffort: String
  ) -> [RemoteIntegrationsSchedulePickerOption] {
    var values =
      agents.first(where: { $0.kind == agentKind }).map {
        efforts($0, model: model).map {
          RemoteIntegrationsSchedulePickerOption(id: $0, label: $0.capitalized)
        }
      } ?? []
    if !selectedEffort.isEmpty, !values.contains(where: { $0.id == selectedEffort }) {
      values.insert(.init(id: selectedEffort, label: selectedEffort.capitalized), at: 0)
    }
    return values
  }

  private static func models(_ agent: AgentStatusRecord) -> [HomeComposerModel] {
    HomeComposerCatalog.models(for: agent, presentationMode: .gui)
  }

  private static func efforts(_ agent: AgentStatusRecord, model: String) -> [String] {
    let capabilities = HomeComposerCatalog.capabilities(for: agent, presentationMode: .gui)
    if let scoped = capabilities["modelEfforts"]?.objectValue?[model]?.arrayValue {
      return scoped.compactMap(\.stringValue)
    }
    return capabilities["efforts"]?.arrayValue?.compactMap(\.stringValue) ?? []
  }

  private static func defaultEffort(_ agent: AgentStatusRecord, model: String) -> String? {
    let capabilities = HomeComposerCatalog.capabilities(for: agent, presentationMode: .gui)
    return capabilities["modelDefaultEfforts"]?.objectValue?[model]?.stringValue
      ?? capabilities["defaultEffort"]?.stringValue
  }
}
