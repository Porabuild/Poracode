import Foundation

extension SelectedRichChatSessionGateway: RichChatConversationGateway {
  func controlRichMcpApp(target: RichChatThreadTarget, payload: [String: RichJSON]) async throws -> RichJSON {
    var bound = payload
    bound["threadId"] = .string(target.threadID)
    let request = bound
    return try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richControlMcpApp(payload: request)
    }
  }

  func sendRichInput(target: RichChatThreadTarget, input: RichChatSendInput) async throws {
    var prepared = input
    if prepared.clientContext == nil { prepared.clientContext = try await prepareTurnContext(target: target) }
    let input = prepared
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richSend(threadID: target.threadID, input: input)
    }
  }

  func interruptRichThread(target: RichChatThreadTarget) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richInterrupt(threadID: target.threadID)
    }
  }

  func closeRichThread(target: RichChatThreadTarget) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richCloseThread(threadID: target.threadID)
    }
  }

  func truncateRichRuntime(target: RichChatThreadTarget, after itemID: String) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richTruncate(threadID: target.threadID, after: itemID)
    }
  }

  func runRichThreadCommand(
    target: RichChatThreadTarget,
    command: RichChatThreadCommand
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richCommand(threadID: command.destinationThreadID ?? target.threadID, command: command)
    }
  }

  func updateRichGoal(
    target: RichChatThreadTarget,
    update: RichChatGoalUpdate
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richGoal(threadID: target.threadID, update: update)
    }
  }

  func setRichSteer(
    target: RichChatThreadTarget,
    input: RichSetPendingSteerInput
  ) async throws {
    var prepared = input
    if prepared.clientContext == nil { prepared.clientContext = try await prepareTurnContext(target: target) }
    let input = prepared
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richSetSteer(threadID: target.threadID, input: input)
    }
  }

  func clearRichSteer(target: RichChatThreadTarget) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richClearSteer(threadID: target.threadID)
    }
  }

  func queueRichFollowUp(
    target: RichChatThreadTarget,
    input: RichSetPendingSteerInput
  ) async throws {
    var prepared = input
    if prepared.clientContext == nil { prepared.clientContext = try await prepareTurnContext(target: target) }
    let input = prepared
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richQueueFollowUp(threadID: target.threadID, input: input)
    }
  }

  func removeRichQueuedFollowUp(target: RichChatThreadTarget, id: String) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richRemoveQueuedFollowUp(threadID: target.threadID, id: id)
    }
  }

  func reorderRichQueuedFollowUp(
    target: RichChatThreadTarget,
    id: String,
    beforeID: String?
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richReorderQueuedFollowUp(
        threadID: target.threadID, id: id, beforeID: beforeID)
    }
  }

  func editRichQueuedFollowUp(
    target: RichChatThreadTarget,
    edit: RichQueuedFollowUpEdit
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richEditQueuedFollowUp(threadID: target.threadID, edit: edit)
    }
  }

  func steerRichQueuedFollowUp(target: RichChatThreadTarget, id: String) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richSteerQueuedFollowUp(threadID: target.threadID, id: id)
    }
  }

  func pauseRichFollowUps(target: RichChatThreadTarget, id: String) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richPauseThreadFollowUps(threadID: target.threadID, id: id)
    }
  }

  func resumeRichFollowUps(target: RichChatThreadTarget) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richResumeThreadFollowUps(threadID: target.threadID)
    }
  }

  func uploadRichAttachment(
    target: RichChatThreadTarget,
    attachment: RichChatAttachment
  ) async throws -> String {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richUploadAttachment(
        threadID: target.threadID,
        attachment: attachment
      )
    }
  }

  func uploadRichAttachmentFile(
    target: RichChatThreadTarget,
    fileURL: URL,
    name: String,
    byteCount: Int64,
    parallelChunks: Int
  ) async throws -> String {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richUploadAttachmentFile(
        threadID: target.threadID, fileURL: fileURL, name: name, byteCount: byteCount,
        parallelChunks: parallelChunks)
    }
  }

  func stageRichInput(
    target: RichChatThreadTarget,
    prompt: String,
    segments: [RichPromptSegment]?
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richStageInput(
        threadID: target.threadID,
        prompt: prompt,
        segments: segments
      )
    }
  }

  func rollbackRichConversation(
    target: RichChatThreadTarget,
    turnCount: Int,
    config: [String: RichJSON]?
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richRollback(
        threadID: target.threadID,
        turnCount: turnCount,
        config: config
      )
    }
  }

  func createRichCheckpoint(
    target: RichChatThreadTarget,
    itemID: String,
    projectLocation: ProjectLocation
  ) async throws -> RichCheckpoint {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richCreateCheckpoint(
        threadID: target.threadID,
        itemID: itemID,
        projectLocation: projectLocation
      )
    }
  }

  func finalizeRichCheckpoint(
    target: RichChatThreadTarget,
    itemID: String,
    baseItemID: String,
    projectLocation: ProjectLocation
  ) async throws -> RichCheckpoint {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richFinalizeCheckpoint(
        threadID: target.threadID,
        itemID: itemID,
        baseItemID: baseItemID,
        projectLocation: projectLocation
      )
    }
  }

  func restoreRichCheckpoint(
    target: RichChatThreadTarget,
    itemID: String,
    projectLocation: ProjectLocation
  ) async throws {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richRestoreCheckpoint(
        threadID: target.threadID,
        itemID: itemID,
        projectLocation: projectLocation
      )
    }
  }

  func checkpointRevert(
    target: RichChatThreadTarget, itemID: String, operationKey: String
  ) async throws -> RichChatCheckpointRevertOutcome {
    try await executeMutation(target: target, capability: .sessionOperate) { api in
      try await api.richCheckpointRevert(
        threadID: target.threadID,
        checkpointItemID: itemID,
        operationKey: operationKey
      )
    }
  }
}
