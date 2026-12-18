import Foundation

enum RemoteIntegrationsScheduleListFilter {
  static func matches(
    _ schedule: RemoteIntegrationsScheduledTask,
    status: RemoteIntegrationsSchedulesView.StatusFilter,
    query: String
  ) -> Bool {
    guard status.matches(schedule) else { return false }
    let normalized = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return normalized.isEmpty
      || schedule.name.localizedCaseInsensitiveContains(normalized)
      || schedule.prompt.localizedCaseInsensitiveContains(normalized)
  }
}

struct RemoteIntegrationsSchedulePollingIdentity: Hashable {
  let lease: RemoteIntegrationsHostLease?
  let isPresentationActive: Bool
  let hasRunningSchedule: Bool
  let isMutating: Bool

  var shouldPoll: Bool {
    lease != nil && isPresentationActive && !isMutating
  }

  var intervalSeconds: Int { hasRunningSchedule ? 2 : 15 }
}

struct RemoteIntegrationsSchedulePreset: Identifiable, Equatable {
  let id: String
  let title: String
  let prompt: String
  let recurrence: RemoteIntegrationsScheduleRecurrence
  var agentKind: String? = nil
  var configuration: RemoteIntegrationsAgentConfig? = nil

  func with(
    agentKind: String,
    configuration: RemoteIntegrationsAgentConfig
  ) -> RemoteIntegrationsSchedulePreset {
    var value = self
    value.agentKind = agentKind
    value.configuration = configuration
    return value
  }

  var task: RemoteIntegrationsScheduledTaskInput? {
    guard let agentKind, let configuration else { return nil }
    return RemoteIntegrationsScheduledTaskInput(
      name: title,
      prompt: prompt,
      agentKind: agentKind,
      config: configuration,
      recurrence: recurrence,
      enabled: true,
      projectId: nil
    )
  }
}

enum RemoteIntegrationsScheduleEditorTarget: Identifiable {
  case create
  case edit(RemoteIntegrationsScheduledTask)

  var id: String {
    switch self {
    case .create: "create"
    case .edit(let task): task.id
    }
  }
}

enum RemoteIntegrationsScheduleConfirmation: Identifiable {
  case run(RemoteIntegrationsScheduledTask)
  case delete(RemoteIntegrationsScheduledTask)

  var id: String {
    switch self {
    case .run(let task): "run:\(task.id)"
    case .delete(let task): "delete:\(task.id)"
    }
  }
}
