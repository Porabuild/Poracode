import Foundation

extension RichChatRemoteAPI {
  func richHistoryChanges(
    threadID _: String,
    cursor _: String,
    afterSeq _: Int?,
    targetEntryCount _: Int?
  ) async throws -> RemoteHistoryResumeOutcome {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  func richLocalImage(path: String, variant _: RichImageVariant?) async throws -> RichChatBinaryPayload {
    try await richLocalImage(path: path)
  }
  func richRuntimeImage(
    _ reference: RichRemoteImageReference,
    variant _: RichImageVariant?
  ) async throws -> RichChatBinaryPayload {
    try await richRuntimeImage(reference)
  }
  func richHistoryItem(threadID _: String, itemID _: String) async throws -> PersistedRuntimeItem {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  func richRuntimeToolBodies(threadID _: String, requests _: [RichRuntimeItemHeadingRequest]) async throws -> [RichResolvedToolBodyRecord] {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  func richRuntimeItemHeadings(threadID _: String, requests _: [RichRuntimeItemHeadingRequest]) async throws -> [RichRuntimeItemHeadingRecord] {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  func richControlMcpApp(payload _: [String: RichJSON]) async throws -> RichJSON {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  /// Default for test fakes and older transports: fail closed, never fabricate.
  func richDownloadFile(
    request _: RichChatFileAccess,
    projectLocation _: ProjectLocation,
    suggestedName _: String
  ) async throws -> RichChatFileDownload {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  func richSubagentSubscribe(
    threadID _: String, parentItemID _: String, viewerID _: String
  ) async throws -> RichChatDelegatedWatchResult {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
  func richSubagentUnsubscribe(
    threadID _: String, parentItemID _: String, viewerID _: String
  ) async throws {
    throw RichChatTransportFailure.rawTransportUnavailable
  }

  func richCreateAttachmentUpload(
    threadID _: String, name _: String, size _: Int64
  ) async throws -> RichAttachmentUploadTicket {
    throw RichChatTransportFailure.rawTransportUnavailable
  }

  func richUploadAttachmentChunk(
    uploadID _: String, offset _: Int64, body _: Data
  ) async throws -> RichAttachmentChunkReceipt {
    throw RichChatTransportFailure.rawTransportUnavailable
  }

  func richCancelAttachmentUpload(uploadID _: String) async throws {
    throw RichChatTransportFailure.rawTransportUnavailable
  }

  func richUploadAttachmentFile(
    threadID _: String, fileURL _: URL, name _: String, byteCount _: Int64,
    parallelChunks _: Int
  ) async throws -> String {
    throw RichChatTransportFailure.rawTransportUnavailable
  }

  /// Sequential (v1) upload.
  func richUploadAttachmentFile(
    threadID: String, fileURL: URL, name: String, byteCount: Int64
  ) async throws -> String {
    try await richUploadAttachmentFile(
      threadID: threadID, fileURL: fileURL, name: name, byteCount: byteCount, parallelChunks: 1)
  }
}

protocol RichChatRemoteAPI: Sendable {
  func richHistoryChanges(
    threadID: String,
    cursor: String,
    afterSeq: Int?,
    targetEntryCount: Int?
  ) async throws -> RemoteHistoryResumeOutcome
  func richLocalImage(path: String, variant: RichImageVariant?) async throws -> RichChatBinaryPayload
  func richRuntimeImage(
    _ reference: RichRemoteImageReference,
    variant: RichImageVariant?
  ) async throws -> RichChatBinaryPayload
  func richHistoryItem(threadID: String, itemID: String) async throws -> PersistedRuntimeItem
  func richRuntimeToolBodies(threadID: String, requests: [RichRuntimeItemHeadingRequest]) async throws -> [RichResolvedToolBodyRecord]
  func richRuntimeItemHeadings(threadID: String, requests: [RichRuntimeItemHeadingRequest]) async throws -> [RichRuntimeItemHeadingRecord]
  func richControlMcpApp(payload: [String: RichJSON]) async throws -> RichJSON
  func richHistory(threadID: String, targetEntryCount: Int?) async throws -> RemoteThreadSnapshot
  func richHistoryPage(
    threadID: String,
    beforePosition: Int?,
    limit: Int,
    targetEntryCount: Int?
  ) async throws -> RemoteRuntimeItemsPage
  func richTurnsPage(
    threadID: String,
    cursor: String,
    limit: Int
  ) async throws -> RemoteBoundedTurnsPage

  /// B1: capability-gated current-gap descriptor read (declared-only route).
  func richRuntimeGap(threadID: String) async throws -> RemoteHistoryGapRead
  /// B1: explicit acknowledgement with the caller's idempotency command id.
  func richAcknowledgeRuntimeGap(
    threadID: String,
    episodeToken: String,
    commandID: String
  ) async throws -> RemoteHistoryGapAcknowledgeOutcome

  func richLocalImage(path: String) async throws -> RichChatBinaryPayload
  func richRuntimeImage(_ reference: RichRemoteImageReference) async throws -> RichChatBinaryPayload
  /// Mint → authenticated streamed GET → release for one chat file card on
  /// this same client. The response URL is never trusted; the media route is
  /// resolved through the endpoint resolver.
  func richDownloadFile(
    request: RichChatFileAccess,
    projectLocation: ProjectLocation,
    suggestedName: String
  ) async throws -> RichChatFileDownload
  func richListCheckpoints(
    threadID: String, projectLocation: ProjectLocation
  ) async throws -> RichChatCheckpointCollection

  func richSend(threadID: String, input: RichChatSendInput) async throws
  func richInterrupt(threadID: String) async throws
  func richCloseThread(threadID: String) async throws
  func richTruncate(threadID: String, after itemID: String) async throws
  func richCommand(threadID: String, command: RichChatThreadCommand) async throws
  func richGoal(threadID: String, update: RichChatGoalUpdate) async throws
  func richSetSteer(threadID: String, input: RichSetPendingSteerInput) async throws
  func richClearSteer(threadID: String) async throws
  func richQueueFollowUp(threadID: String, input: RichSetPendingSteerInput) async throws
  func richRemoveQueuedFollowUp(threadID: String, id: String) async throws
  func richReorderQueuedFollowUp(threadID: String, id: String, beforeID: String?) async throws
  func richEditQueuedFollowUp(threadID: String, edit: RichQueuedFollowUpEdit) async throws
  func richSteerQueuedFollowUp(threadID: String, id: String) async throws
  func richPauseThreadFollowUps(threadID: String, id: String) async throws
  func richResumeThreadFollowUps(threadID: String) async throws
  func richGetFollowUpQueue(threadID: String) async throws -> RichJSON
  func richResolveRequest(threadID: String, resolution: RichChatRequestResolution) async throws
  func richUploadAttachment(threadID: String, attachment: RichChatAttachment) async throws -> String
  func richCreateAttachmentUpload(
    threadID: String, name: String, size: Int64
  ) async throws -> RichAttachmentUploadTicket
  func richUploadAttachmentChunk(
    uploadID: String, offset: Int64, body: Data
  ) async throws -> RichAttachmentChunkReceipt
  func richCancelAttachmentUpload(uploadID: String) async throws
  /// Reads `fileURL` in `chunkBytes` slices and returns the completed remote path.
  /// `parallelChunks` > 1 (protocol v2 hosts only) keeps that many chunk requests in flight.
  func richUploadAttachmentFile(
    threadID: String, fileURL: URL, name: String, byteCount: Int64, parallelChunks: Int
  ) async throws -> String

  func richRollback(
    threadID: String, turnCount: Int, config: [String: RichJSON]?
  ) async throws
  func richCreateCheckpoint(
    threadID: String, itemID: String, projectLocation: ProjectLocation
  ) async throws -> RichCheckpoint
  func richFinalizeCheckpoint(
    threadID: String,
    itemID: String,
    baseItemID: String,
    projectLocation: ProjectLocation
  ) async throws -> RichCheckpoint
  func richRestoreCheckpoint(
    threadID: String, itemID: String, projectLocation: ProjectLocation
  ) async throws
  /// Sends the one-call compound revert and returns the host's explicit outcome.
  func richCheckpointRevert(
    threadID: String, checkpointItemID: String, operationKey: String
  ) async throws -> RichChatCheckpointRevertOutcome
  func richStageInput(
    threadID: String, prompt: String, segments: [RichPromptSegment]?
  ) async throws

  /// Neutral session-action inventory for one thread. A host without the verb
  /// fails closed; controls hide instead of advertising a dead capability.
  func richListSessionActions(threadID: String) async throws -> [String]
  /// Single-attempt neutral session-action mutation addressed by id only.
  func richInvokeSessionAction(
    threadID: String, actionID: String, payload: [String: RichJSON]
  ) async throws -> [String: RichJSON]

  /// Scoped viewer lease for an active delegated agent row. Current hosts
  /// return empty history and stream child events on the normal live channel;
  /// legacy hosts may return the drained buffer and omit `leaseMs`.
  func richSubagentSubscribe(
    threadID: String, parentItemID: String, viewerID: String
  ) async throws -> RichChatDelegatedWatchResult
  func richSubagentUnsubscribe(
    threadID: String, parentItemID: String, viewerID: String
  ) async throws

  func richStartTerminal(_ input: RichChatTerminalStartInput) async throws
  func richWriteTerminal(threadID: String, data: String) async throws
  func richResizeTerminal(threadID: String, size: RichChatTerminalSize) async throws
  func richCloseTerminal(threadID: String) async throws
}

/// Composes the existing bounded JSON client with the native bounded raw-body seam.
struct GeneratedRichChatRemoteAPI: RichChatRemoteAPI, Sendable {
  private let json: RemoteAPIClient
  private let raw: (any RichChatRawHTTPExecuting)?

  func richHistoryItem(threadID: String, itemID: String) async throws -> PersistedRuntimeItem {
    try await json.threadHistoryItem(threadID: threadID, itemID: itemID)
  }

  func richRuntimeItemHeadings(threadID: String, requests: [RichRuntimeItemHeadingRequest]) async throws -> [RichRuntimeItemHeadingRecord] {
    let data = try await runtimeItemPresentationData(threadID: threadID, requests: requests)
    return try GeneratedRemoteV3Contract.runtimeItemHeadingResponse(data, expectedVersion: requests.first?.version ?? 1)
  }

  func richRuntimeToolBodies(threadID: String, requests: [RichRuntimeItemHeadingRequest]) async throws -> [RichResolvedToolBodyRecord] {
    guard requests.allSatisfy({ $0.version == 5 }) else { throw RichChatTransportFailure.invalidResponse }
    let data = try await runtimeItemPresentationData(threadID: threadID, requests: requests)
    return try GeneratedRemoteV3Contract.runtimeToolBodyResponse(data)
  }

  private func runtimeItemPresentationData(threadID: String, requests: [RichRuntimeItemHeadingRequest]) async throws -> Data {
    let route = try prepare { try GeneratedRemoteV3Contract.runtimeItemHeadingRequest(threadID: threadID, requests: requests) }
    let query = try prepare { try GeneratedRemoteV3Contract.runtimeItemHeadingQuery() }
    let id = try Self.pathValue("threadId", in: route.pathValues)
    let data = try await json.requestData(path: "/api/threads/\(RemoteAPIClient.encodePathSegment(id))/item-presentations",
      method: "POST", queryItems: query, jsonBody: route.body)
    return data
  }

  func richControlMcpApp(payload: [String: RichJSON]) async throws -> RichJSON {
    let body = try prepare { try GeneratedRemoteV3Contract.mcpAppRequest(payload) }
    let data = try await mutationRequest(path: "/api/git/call", body: body)
    return try GeneratedRemoteV3Contract.mcpAppResult(data)
  }

  init(json: RemoteAPIClient, raw: (any RichChatRawHTTPExecuting)? = nil) {
    self.json = json
    self.raw = raw
  }

  /// B4: the authoritative transcript read is the negotiated bounded tail,
  /// with the complete legacy response only as the explicit absent-echo
  /// outcome of the same request (`boundedThreadHistory` never downgrades on a
  /// declared-host violation). This is the only production path that can carry
  /// a `ct1.` older-turn continuation, so the UI affordance is reachable.
  func richHistory(
    threadID: String,
    targetEntryCount: Int?
  ) async throws -> RemoteThreadSnapshot {
    let outcome = try await json.interactiveThreadHistory(
      threadId: threadID,
      targetTimelineEntryCount: targetEntryCount
    )
    switch outcome {
    case .bounded(let page): return page.snapshot
    case .legacy(let snapshot): return snapshot
    }
  }

  /// B4: older runtime items go through the bounded items route, with the
  /// legacy page only when that same response omitted the echo.
  func richHistoryPage(
    threadID: String,
    beforePosition: Int?,
    limit: Int,
    targetEntryCount: Int?
  ) async throws -> RemoteRuntimeItemsPage {
    let outcome = try await json.interactiveHistoryItems(
      threadId: threadID,
      beforePosition: beforePosition,
      limit: limit,
      targetTimelineEntryCount: targetEntryCount
    )
    switch outcome {
    case .bounded(let page): return page.page
    case .legacy(let page): return page
    }
  }

  func richTurnsPage(
    threadID: String,
    cursor: String,
    limit: Int
  ) async throws -> RemoteBoundedTurnsPage {
    try await json.boundedThreadTurns(threadId: threadID, cursor: cursor, limit: limit)
  }

  func richRuntimeGap(threadID: String) async throws -> RemoteHistoryGapRead {
    try await json.runtimeHistoryGap(threadId: threadID)
  }

  func richAcknowledgeRuntimeGap(
    threadID: String,
    episodeToken: String,
    commandID: String
  ) async throws -> RemoteHistoryGapAcknowledgeOutcome {
    try await json.acknowledgeRuntimeHistoryGap(
      threadId: threadID,
      episodeToken: episodeToken,
      commandID: commandID
    )
  }

  func richHistoryChanges(
    threadID: String,
    cursor: String,
    afterSeq: Int?,
    targetEntryCount: Int?
  ) async throws -> RemoteHistoryResumeOutcome {
    try await json.threadHistoryChanges(
      threadID: threadID,
      cursor: cursor,
      afterSeq: afterSeq,
      targetTimelineEntryCount: targetEntryCount
    )
  }

  func richLocalImage(path: String) async throws -> RichChatBinaryPayload {
    try await richLocalImage(path: path, variant: nil)
  }

  func richLocalImage(path: String, variant: RichImageVariant?) async throws -> RichChatBinaryPayload {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richLocalImage(path: path, variant: variant)
    }
    guard let raw else { throw RichChatTransportFailure.rawTransportUnavailable }
    return try await raw.fetchImage(path: "/api/files/image", queryItems: route.queryItems)
  }

  func richRuntimeImage(_ reference: RichRemoteImageReference) async throws
    -> RichChatBinaryPayload
  {
    try await richRuntimeImage(reference, variant: nil)
  }

  func richRuntimeImage(
    _ reference: RichRemoteImageReference,
    variant: RichImageVariant?
  ) async throws -> RichChatBinaryPayload {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richRuntimeImage(reference, variant: variant)
    }
    guard let raw else { throw RichChatTransportFailure.rawTransportUnavailable }
    let threadID = try Self.pathValue("threadId", in: route.pathValues)
    let itemID = try Self.pathValue("itemId", in: route.pathValues)
    let path =
      "/api/threads/\(RemoteAPIClient.encodePathSegment(threadID))/items/"
      + "\(RemoteAPIClient.encodePathSegment(itemID))/image"
    return try await raw.fetchImage(path: path, queryItems: route.queryItems)
  }

  func richDownloadFile(
    request: RichChatFileAccess,
    projectLocation: ProjectLocation,
    suggestedName: String
  ) async throws -> RichChatFileDownload {
    let location = try RichJSON.decode(JSONEncoder().encode(projectLocation))
    let requestObject: [String: RichJSON]
    switch request {
    case .project(let relative):
      requestObject = [
        "access": .string("project"),
        "disposition": .string("attachment"),
        "path": .string(relative),
        "projectLocation": location,
      ]
    case .external(let absolute):
      requestObject = [
        "access": .string("external"),
        "disposition": .string("attachment"),
        "path": .string(absolute),
        "projectLocation": location,
      ]
    }
    // Canonicalize the body through the generated root codec so a malformed
    // request fails before the wire, then validate the ticket reply the same
    // way. `response.url` is intentionally ignored — a host-supplied URL is
    // never navigated to.
    let body = try prepare {
      try GeneratedRemoteV3Contract.canonicalData(
        JSONEncoder().encode(RichJSON.object(requestObject)),
        codec: RemoteRootCodecs.routeU2EFileU2DMediaU2DTicketU2ERequest,
        boundary: "file media ticket request"
      )
    }
    let ticketData = try await mutationRequest(path: "/api/files/media-ticket", body: body)
    let ticket: String
    do {
      let canonical = try GeneratedRemoteV3Contract.canonicalData(
        ticketData,
        codec: RemoteRootCodecs.routeU2EFileU2DMediaU2DTicketU2EResponse,
        boundary: "file media ticket response"
      )
      guard
        let found = try RichJSON.decode(canonical).objectValue?["ticket"]?.stringValue,
        !found.isEmpty
      else { throw RichChatTransportFailure.invalidResponse }
      ticket = found
    }
    // The ticket is released only after the transfer settles; the detached
    // helper still frees it when the caller is cancelled.
    let download: RichChatFileDownload
    do {
      guard let raw else { throw RichChatTransportFailure.rawTransportUnavailable }
      download = try await raw.downloadFile(
        path: "/api/files/media",
        queryItems: [URLQueryItem(name: "ticket", value: ticket)],
        suggestedName: suggestedName
      )
    } catch {
      await releaseFileMediaTicketIgnoringCancellation(ticket)
      throw error
    }
    await releaseFileMediaTicketIgnoringCancellation(ticket)
    do {
      try Task.checkCancellation()
      return download
    } catch {
      try? FileManager.default.removeItem(at: download.directory)
      throw error
    }
  }

  /// Best-effort release that survives caller cancellation: the request runs
  /// in its own task so a cancelled caller still frees the ticket.
  private func releaseFileMediaTicketIgnoringCancellation(_ ticket: String) async {
    let task = Task { try? await self.releaseFileMediaTicket(ticket) }
    _ = await task.value
  }

  private func releaseFileMediaTicket(_ ticket: String) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.canonicalData(
        JSONEncoder().encode(RichJSON.object(["ticket": .string(ticket)])),
        codec: RemoteRootCodecs.routeU2EFileU2DMediaU2DReleaseU2ERequest,
        boundary: "file media release request"
      )
    }
    _ = try await mutationRequest(path: "/api/files/media-release", body: body)
  }

  func richListCheckpoints(
    threadID: String,
    projectLocation: ProjectLocation
  ) async throws -> RichChatCheckpointCollection {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richListCheckpointsRequest(
        threadID: threadID, projectLocation: projectLocation)
    }
    let result = try await procedureRead(.listFileCheckpoints, body: body)
    guard case .object(let object) = result,
      let checkpointValues = object["checkpoints"]?.arrayValue,
      let turnValues = object["turns"]?.arrayValue
    else { throw RichChatTransportFailure.invalidResponse }
    do {
      return RichChatCheckpointCollection(
        checkpoints: try checkpointValues.map(RichCheckpointDecoder.decode),
        turns: try turnValues.map(RichCheckpointDecoder.decode)
      )
    } catch {
      throw RichChatTransportFailure.invalidResponse
    }
  }

  func richSend(threadID: String, input: RichChatSendInput) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richSend(threadID: threadID, input: input)
    }
    let commandID = input.userMessageItemID ?? UUID().uuidString
    try await mutate(
      .send,
      route: route,
      suffix: "send",
      headers: [ProtocolConstants.commandIdHeader: commandID]
    )
  }

  func richInterrupt(threadID: String) async throws {
    let route = try prepare { try GeneratedRemoteV3Contract.richInterrupt(threadID: threadID) }
    try await mutate(.interrupt, route: route, suffix: "interrupt")
  }

  func richCloseThread(threadID: String) async throws {
    let route = try prepare { try GeneratedRemoteV3Contract.richCloseThread(threadID: threadID) }
    try await mutate(.closeThread, route: route, suffix: "close")
  }

  func richTruncate(threadID: String, after itemID: String) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richTruncate(threadID: threadID, after: itemID)
    }
    try await mutate(.truncate, route: route, suffix: "runtime/truncate")
  }

  func richCheckpointRevert(
    threadID: String, checkpointItemID: String, operationKey: String
  ) async throws -> RichChatCheckpointRevertOutcome {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richCheckpointRevert(
        threadID: threadID,
        checkpointItemID: checkpointItemID,
        operationKey: operationKey
      )
    }
    let headers = [ProtocolConstants.commandIdHeader: "checkpoint-revert:\(operationKey)"]
    let data = try await mutationRequest(
      path: "/api/threads/\(RemoteAPIClient.encodePathSegment(threadID))/checkpoint-revert",
      body: route.body, headers: headers
    )
    try GeneratedRemoteV3Contract.validateRichMutationResponse(.checkpointRevert, data: data)
    let json = try RichJSON.decode(data)
    guard let value = json.objectValue?["outcome"]?.stringValue,
      let outcome = RichChatCheckpointRevertOutcome(rawValue: value)
    else { throw RichChatTransportFailure.invalidResponse }
    return outcome
  }

  func richCommand(threadID: String, command: RichChatThreadCommand) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richThreadCommand(threadID: threadID, command: command)
    }
    let body = try RichJSON.decode(route.body).objectValue
    let isStart = ["start", "fork"].contains(body?["kind"]?.stringValue ?? "")
    let headers =
      isStart
      ? [ProtocolConstants.commandIdHeader: command.commandID ?? "thread-start:\(threadID)"]
      : [:]
    try await mutate(.threadCommand, route: route, suffix: "command", headers: headers)
  }

  func richGoal(threadID: String, update: RichChatGoalUpdate) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richGoal(threadID: threadID, update: update)
    }
    try await mutate(.goal, route: route, suffix: "goal")
  }

  func richSetSteer(threadID: String, input: RichSetPendingSteerInput) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richSetSteer(threadID: threadID, input: input)
    }
    try await mutate(.steerSet, route: route, suffix: "steer/set")
  }

  func richClearSteer(threadID: String) async throws {
    let route = try prepare { try GeneratedRemoteV3Contract.richClearSteer(threadID: threadID) }
    try await mutate(.steerClear, route: route, suffix: "steer/clear")
  }

  func richQueueFollowUp(threadID: String, input: RichSetPendingSteerInput) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richQueueFollowUpRequest(threadID: threadID, input: input)
    }
    try await procedureMutation(.queueThreadFollowUp, body: body)
  }

  func richRemoveQueuedFollowUp(threadID: String, id: String) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richQueuedFollowUpItemRequest(
        .removeQueuedThreadFollowUp, threadID: threadID, itemID: id)
    }
    try await procedureMutation(.removeQueuedThreadFollowUp, body: body)
  }

  func richReorderQueuedFollowUp(
    threadID: String,
    id: String,
    beforeID: String?
  ) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richReorderQueuedFollowUpRequest(
        threadID: threadID, itemID: id, beforeID: beforeID)
    }
    try await procedureMutation(.reorderQueuedThreadFollowUp, body: body)
  }

  func richEditQueuedFollowUp(threadID: String, edit: RichQueuedFollowUpEdit) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richEditQueuedFollowUpRequest(threadID: threadID, edit: edit)
    }
    try await procedureMutation(.editQueuedThreadFollowUp, body: body)
  }

  func richSteerQueuedFollowUp(threadID: String, id: String) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richQueuedFollowUpItemRequest(
        .steerQueuedThreadFollowUp, threadID: threadID, itemID: id)
    }
    try await procedureMutation(.steerQueuedThreadFollowUp, body: body)
  }

  func richPauseThreadFollowUps(threadID: String, id: String) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richQueuedFollowUpItemRequest(
        .pauseThreadFollowUps, threadID: threadID, itemID: id)
    }
    try await procedureMutation(.pauseThreadFollowUps, body: body)
  }

  func richResumeThreadFollowUps(threadID: String) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richThreadFollowUpsRequest(
        .resumeThreadFollowUps, threadID: threadID)
    }
    try await procedureMutation(.resumeThreadFollowUps, body: body)
  }

  func richGetFollowUpQueue(threadID: String) async throws -> RichJSON {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richThreadFollowUpsRequest(
        .getThreadFollowUpQueue, threadID: threadID)
    }
    return try await procedureRead(.getThreadFollowUpQueue, body: body)
  }

  func richResolveRequest(
    threadID: String,
    resolution: RichChatRequestResolution
  ) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richResolveRequest(
        threadID: threadID, resolution: resolution)
    }
    try await mutate(.requestResolve, route: route, suffix: "requests/resolve")
  }

  func richUploadAttachment(
    threadID: String,
    attachment: RichChatAttachment
  ) async throws -> String {
    let decision = RichAttachmentPolicy.evaluate(
      name: attachment.name,
      byteCount: Int64(attachment.data.count)
    )
    guard decision.accepted else { throw RichChatTransportFailure.invalidRequest }
    let route = try prepare {
      try GeneratedRemoteV3Contract.richAttachmentUpload(
        threadID: threadID, name: attachment.name)
    }
    guard let raw else { throw RichChatTransportFailure.rawTransportUnavailable }
    let response: Data
    do {
      response = try await raw.uploadAttachment(
        path: "/api/files/attachment",
        queryItems: route.queryItems,
        contentType: attachment.contentType,
        body: attachment.data
      )
    } catch is CancellationError {
      throw CancellationError()
    } catch let failure as RichChatTransportFailure where failure == .invalidRequest {
      throw failure
    } catch let error as RemoteClientError
      where RemoteMutationClassification.classify(statusCode: error.status, code: error.code) == .definiteFailure
    {
      throw error
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
    do {
      return try GeneratedRemoteV3Contract.richAttachmentUploadResponse(response)
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  func richCreateAttachmentUpload(
    threadID: String, name: String, size: Int64
  ) async throws -> RichAttachmentUploadTicket {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richAttachmentUploadCreateRequest(
        threadID: threadID, name: name, size: size)
    }
    let data = try await postAttachmentWriter(
      path: GeneratedRemoteV3Contract.richAttachmentUploadCreatePath,
      queryItems: [],
      contentType: "application/json",
      body: body
    )
    do {
      return try GeneratedRemoteV3Contract.richAttachmentUploadCreateResponse(data)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  func richUploadAttachmentChunk(
    uploadID: String, offset: Int64, body: Data
  ) async throws -> RichAttachmentChunkReceipt {
    let request = try prepare {
      try GeneratedRemoteV3Contract.richAttachmentChunkRequest(uploadID: uploadID, offset: offset)
    }
    let data = try await postAttachmentWriter(
      path: request.path,
      queryItems: request.queryItems,
      contentType: request.contentType,
      body: body
    )
    do {
      return try GeneratedRemoteV3Contract.richAttachmentChunkResponse(data)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  func richCancelAttachmentUpload(uploadID: String) async throws {
    let path = try prepare {
      try GeneratedRemoteV3Contract.richAttachmentUploadCancelPath(uploadID: uploadID)
    }
    let data = try await postAttachmentWriter(
      path: path,
      queryItems: [],
      contentType: "application/json",
      body: Data("{}".utf8)
    )
    do {
      try GeneratedRemoteV3Contract.richAttachmentUploadCancelResponse(data)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  func richUploadAttachmentFile(
    threadID: String, fileURL: URL, name: String, byteCount: Int64, parallelChunks: Int
  ) async throws -> String {
    guard byteCount > 0 else { throw RichChatTransportFailure.invalidRequest }
    let actual = try Self.fileByteCount(fileURL)
    guard actual == byteCount else { throw RichChatTransportFailure.invalidRequest }
    let ticket = try await richCreateAttachmentUpload(
      threadID: threadID, name: name, size: byteCount)
    let parallelism = min(
      max(parallelChunks, 1), ChunkedAttachmentUploadCapability.maximumClientParallelChunks)
    do {
      guard ticket.chunkBytes > 0, ticket.chunkBytes <= RichChatRawHTTPClient.maximumAttachmentBytes else {
        throw RichChatTransportFailure.invalidResponse
      }
      let chunkCount = Int((byteCount + Int64(ticket.chunkBytes) - 1) / Int64(ticket.chunkBytes))
      if parallelism > 1, chunkCount > 1 {
        return try await transmitAttachmentChunksInParallel(
          uploadID: ticket.uploadID, fileURL: fileURL, byteCount: byteCount,
          chunkBytes: ticket.chunkBytes, chunkCount: chunkCount, parallelism: parallelism)
      }
      return try await transmitAttachmentChunks(
        uploadID: ticket.uploadID, fileURL: fileURL, byteCount: byteCount, chunkBytes: ticket.chunkBytes)
    } catch is CancellationError {
      await cancelAttachmentUploadBestEffort(ticket.uploadID)
      throw CancellationError()
    } catch {
      await cancelAttachmentUploadBestEffort(ticket.uploadID)
      throw error
    }
  }

  func richRollback(
    threadID: String,
    turnCount: Int,
    config: [String: RichJSON]?
  ) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richRollbackRequest(
        threadID: threadID, turnCount: turnCount, config: config)
    }
    try await procedureMutation(.rollbackThreadConversation, body: body)
  }

  func richCreateCheckpoint(
    threadID: String,
    itemID: String,
    projectLocation: ProjectLocation
  ) async throws -> RichCheckpoint {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richCreateCheckpointRequest(
        threadID: threadID, checkpointItemID: itemID, projectLocation: projectLocation)
    }
    return try await checkpointMutation(.createFileCheckpoint, body: body)
  }

  func richFinalizeCheckpoint(
    threadID: String,
    itemID: String,
    baseItemID: String,
    projectLocation: ProjectLocation
  ) async throws -> RichCheckpoint {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richFinalizeCheckpointRequest(
        threadID: threadID,
        checkpointItemID: itemID,
        baseCheckpointItemID: baseItemID,
        projectLocation: projectLocation
      )
    }
    return try await checkpointMutation(.finalizeFileCheckpoint, body: body)
  }

  func richRestoreCheckpoint(
    threadID: String,
    itemID: String,
    projectLocation: ProjectLocation
  ) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richRestoreCheckpointRequest(
        threadID: threadID, checkpointItemID: itemID, projectLocation: projectLocation)
    }
    try await procedureMutation(.restoreFileCheckpoint, body: body)
  }

  func richStageInput(
    threadID: String,
    prompt: String,
    segments: [RichPromptSegment]?
  ) async throws {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richStageThreadInputRequest(
        threadID: threadID, prompt: prompt, segments: segments)
    }
    try await procedureMutation(.stageThreadInput, body: body)
  }

  func richListSessionActions(threadID: String) async throws -> [String] {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richListSessionActionsRequest(threadID: threadID)
    }
    let result = try await procedureRead(.listThreadSessionActions, body: body)
    guard let actions = result.objectValue?["actions"]?.arrayValue else {
      throw RichChatTransportFailure.invalidResponse
    }
    return try actions.map { action in
      guard let id = action.objectValue?["id"]?.stringValue, !id.isEmpty else {
        throw RichChatTransportFailure.invalidResponse
      }
      return id
    }
  }

  func richInvokeSessionAction(
    threadID: String,
    actionID: String,
    payload: [String: RichJSON]
  ) async throws -> [String: RichJSON] {
    let body = try prepare {
      try GeneratedRemoteV3Contract.richInvokeSessionActionRequest(
        threadID: threadID, actionID: actionID, payload: payload)
    }
    // One POST, never retried. The 2xx answer means the action ran; an
    // unusable body is an invalid response — never a fabricated result.
    let data = try await mutationRequest(path: "/api/git/call", body: body)
    do {
      guard
        let result = try GeneratedRemoteV3Contract.richProcedureResult(
          .invokeThreadSessionAction, envelope: data),
        let object = result.objectValue
      else { throw RichChatTransportFailure.invalidResponse }
      return object
    } catch let failure as RichChatTransportFailure {
      throw failure
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw RichChatTransportFailure.invalidResponse
    }
  }

  func richSubagentSubscribe(
    threadID: String,
    parentItemID: String,
    viewerID: String
  ) async throws -> RichChatDelegatedWatchResult {
    let request = AdvancedOperationRequest.subagentSubscribe(
      AdvancedSubagentSubscriptionRequest(
        threadId: threadID, parentItemId: parentItemID, viewerId: viewerID)
    )
    let body = try prepare { try AdvancedOperationsRemoteV3Contract.requestEnvelope(request) }
    let data = try await json.requestData(
      path: AdvancedOperationsRemoteV3Contract.procedurePath, method: "POST", jsonBody: body)
    do {
      guard
        case .subagentSubscribe(let result) = try AdvancedOperationsRemoteV3Contract.result(
          for: .subagentSubscribe, envelope: data)
      else { throw RichChatTransportFailure.invalidResponse }
      let history = try result.history.map {
        try RichRuntimeEventDecoder.decode(GeneratedRemoteV3Contract.richJSON($0))
      }
      return RichChatDelegatedWatchResult(history: history, leaseMs: result.leaseMs)
    } catch is CancellationError {
      throw CancellationError()
    } catch let failure as RichChatTransportFailure {
      throw failure
    } catch {
      throw RichChatTransportFailure.invalidResponse
    }
  }

  func richSubagentUnsubscribe(
    threadID: String,
    parentItemID: String,
    viewerID: String
  ) async throws {
    let request = AdvancedOperationRequest.subagentUnsubscribe(
      AdvancedSubagentSubscriptionRequest(
        threadId: threadID, parentItemId: parentItemID, viewerId: viewerID)
    )
    let body = try prepare { try AdvancedOperationsRemoteV3Contract.requestEnvelope(request) }
    let data = try await mutationRequest(
      path: AdvancedOperationsRemoteV3Contract.procedurePath, body: body)
    do {
      guard
        case .omitted = try AdvancedOperationsRemoteV3Contract.result(
          for: .subagentUnsubscribe, envelope: data)
      else { throw RichChatTransportFailure.invalidResponse }
    } catch is CancellationError {
      throw CancellationError()
    } catch let failure as RichChatTransportFailure {
      throw failure
    } catch {
      throw RichChatTransportFailure.invalidResponse
    }
  }

  func richStartTerminal(_ input: RichChatTerminalStartInput) async throws {
    let route = try prepare { try GeneratedRemoteV3Contract.richTerminalStart(input) }
    try await mutate(.terminalStart, route: route, absolutePath: "/api/terminal/start")
  }

  func richWriteTerminal(threadID: String, data: String) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richTerminalWrite(threadID: threadID, data: data)
    }
    try await mutate(.terminalWrite, route: route, suffix: "terminal/write")
  }

  func richResizeTerminal(threadID: String, size: RichChatTerminalSize) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richTerminalResize(threadID: threadID, size: size)
    }
    try await mutate(.terminalResize, route: route, suffix: "terminal/resize")
  }

  func richCloseTerminal(threadID: String) async throws {
    let route = try prepare {
      try GeneratedRemoteV3Contract.richTerminalClose(threadID: threadID)
    }
    try await mutate(.terminalClose, route: route, suffix: "terminal/close")
  }

  private func mutate(
    _ operation: RichChatMutationOperation,
    route: RichChatPreparedJSONRoute,
    suffix: String? = nil,
    absolutePath: String? = nil,
    headers: [String: String] = [:]
  ) async throws {
    let path: String
    if let absolutePath {
      path = absolutePath
    } else {
      guard let suffix else { preconditionFailure("A rich-chat mutation path is required.") }
      let threadID = try Self.pathValue("threadId", in: route.pathValues)
      path = "/api/threads/\(RemoteAPIClient.encodePathSegment(threadID))/\(suffix)"
    }
    let response = try await mutationRequest(
      path: path, body: route.body, headers: headers
    )
    do {
      try GeneratedRemoteV3Contract.validateRichMutationResponse(operation, data: response)
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  private func mutationRequest(
    path: String,
    body: Data,
    headers: [String: String] = [:]
  ) async throws -> Data {
    do {
      return try await json.requestData(
        path: path, method: "POST", jsonBody: body, extraHeaders: headers)
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as RemoteClientError
      where RemoteMutationClassification.classify(statusCode: error.status, code: error.code) == .requestMayHaveCommitted
    {
      throw RichChatTransportFailure.ambiguousOutcome
    } catch {
      throw error
    }
  }

  private func procedureMutation(_ procedure: RichChatProcedure, body: Data) async throws {
    let data = try await mutationRequest(path: "/api/git/call", body: body)
    do {
      let result = try GeneratedRemoteV3Contract.richProcedureResult(procedure, envelope: data)
      guard result == nil else { throw RichChatTransportFailure.invalidResponse }
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  private func checkpointMutation(_ procedure: RichChatProcedure, body: Data) async throws
    -> RichCheckpoint
  {
    let data = try await mutationRequest(path: "/api/git/call", body: body)
    do {
      guard
        let result = try GeneratedRemoteV3Contract.richProcedureResult(
          procedure, envelope: data),
        let checkpoint = result.objectValue?["checkpoint"]
      else { throw RichChatTransportFailure.invalidResponse }
      return try RichCheckpointDecoder.decode(checkpoint)
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  private func procedureRead(_ procedure: RichChatProcedure, body: Data) async throws -> RichJSON {
    let data = try await json.requestData(
      path: "/api/git/call", method: "POST", jsonBody: body)
    do {
      guard
        let result = try GeneratedRemoteV3Contract.richProcedureResult(
          procedure, envelope: data)
      else { throw RichChatTransportFailure.invalidResponse }
      return result
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as RemoteClientError {
      throw error
    } catch {
      throw RichChatTransportFailure.invalidResponse
    }
  }

  private static func readExactFileSlice(
    at fileURL: URL, offset: Int64, count: Int
  ) throws -> Data {
    let slice: Data
    do {
      slice = try readFileSlice(at: fileURL, offset: offset, count: count)
    } catch is CancellationError {
      throw CancellationError()
    } catch let failure as RichChatTransportFailure {
      throw failure
    } catch {
      throw RichChatTransportFailure.invalidRequest
    }
    guard slice.count == count else { throw RichChatTransportFailure.invalidResponse }
    return slice
  }

  private func transmitAttachmentChunks(
    uploadID: String, fileURL: URL, byteCount: Int64, chunkBytes: Int
  ) async throws -> String {
    var offset: Int64 = 0
    while offset < byteCount {
      try Task.checkCancellation()
      let count = Int(min(Int64(chunkBytes), byteCount - offset))
      let slice = try Self.readExactFileSlice(at: fileURL, offset: offset, count: count)
      let receipt = try await richUploadAttachmentChunk(
        uploadID: uploadID, offset: offset, body: slice)
      guard receipt.received == offset + Int64(slice.count) else {
        throw RichChatTransportFailure.invalidResponse
      }
      if let path = receipt.path {
        guard receipt.received == byteCount else {
          throw RichChatTransportFailure.invalidResponse
        }
        return path
      }
      offset = receipt.received
    }
    throw RichChatTransportFailure.invalidResponse
  }

  /// Protocol v2: up to `parallelism` chunk requests in flight, issued in index order. Each
  /// slice is read from the file just before it is sent, so memory stays at
  /// `parallelism * chunkBytes`. The first failure cancels the siblings (the group awaits
  /// them) and rethrows; the caller then sends the cancel route.
  private func transmitAttachmentChunksInParallel(
    uploadID: String, fileURL: URL, byteCount: Int64, chunkBytes: Int, chunkCount: Int,
    parallelism: Int
  ) async throws -> String {
    return try await withThrowingTaskGroup(of: String?.self) { group in
      var nextIndex = 0
      var completedPath: String?
      func launchNext() {
        let index = nextIndex
        nextIndex += 1
        group.addTask {
          try Task.checkCancellation()
          let offset = Int64(index) * Int64(chunkBytes)
          let count = Int(min(Int64(chunkBytes), byteCount - offset))
          let slice = try Self.readExactFileSlice(at: fileURL, offset: offset, count: count)
          let receipt = try await self.sendChunkRetryingBusy(
            uploadID: uploadID, offset: offset, body: slice)
          // `received` is the total of completed chunks, so only bounds can be checked.
          guard receipt.received >= Int64(count), receipt.received <= byteCount else {
            throw RichChatTransportFailure.invalidResponse
          }
          if let path = receipt.path {
            guard receipt.received == byteCount else { throw RichChatTransportFailure.invalidResponse }
            return path
          }
          return nil
        }
      }
      for _ in 0..<min(parallelism, chunkCount) { launchNext() }
      while let result = try await group.next() {
        if let path = result, completedPath == nil { completedPath = path }
        if nextIndex < chunkCount { launchNext() }
      }
      guard let completedPath else { throw RichChatTransportFailure.invalidResponse }
      return completedPath
    }
  }

  static let attachmentBusyCode = "attachment_upload_busy"
  static let attachmentBusyRetryLimit = 16

  /// Retries a chunk the host refused with 429 `attachment_upload_busy` after a short backoff.
  private func sendChunkRetryingBusy(
    uploadID: String, offset: Int64, body: Data
  ) async throws -> RichAttachmentChunkReceipt {
    var attempt = 0
    while true {
      do {
        return try await richUploadAttachmentChunk(uploadID: uploadID, offset: offset, body: body)
      } catch let error as RemoteClientError
        where error.status == 429 && error.code == Self.attachmentBusyCode
        && attempt < Self.attachmentBusyRetryLimit
      {
        attempt += 1
        let backoffMs = min(50 << min(attempt - 1, 5), 1_000)
        let delayMs = min(max(error.retryAfterMs ?? 0, backoffMs), 2_000)
        try await Task.sleep(nanoseconds: UInt64(delayMs) * 1_000_000)
      }
    }
  }

  /// Best-effort cancel that survives caller cancellation. An unstructured task
  /// does not inherit cancellation, so the request still reaches the host when
  /// the upload task has already been cancelled.
  private func cancelAttachmentUploadBestEffort(_ uploadID: String) async {
    let task = Task { try? await self.richCancelAttachmentUpload(uploadID: uploadID) }
    _ = await task.value
  }

  private func postAttachmentWriter(
    path: String, queryItems: [URLQueryItem], contentType: String, body: Data
  ) async throws -> Data {
    guard let raw else { throw RichChatTransportFailure.rawTransportUnavailable }
    do {
      return try await raw.uploadAttachment(
        path: path, queryItems: queryItems, contentType: contentType, body: body)
    } catch is CancellationError {
      throw CancellationError()
    } catch let failure as RichChatTransportFailure where failure == .invalidRequest {
      throw failure
    } catch let error as RemoteClientError
      where RemoteMutationClassification.classify(statusCode: error.status, code: error.code) == .definiteFailure
    {
      throw error
    } catch {
      throw RichChatTransportFailure.ambiguousOutcome
    }
  }

  private static func fileByteCount(_ url: URL) throws -> Int64 {
    let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
    guard values.isRegularFile != false, let size = values.fileSize, size > 0 else {
      throw RichChatTransportFailure.invalidRequest
    }
    return Int64(size)
  }

  /// One slice only. The handle is opened, read, and closed before the caller awaits.
  private static func readFileSlice(at fileURL: URL, offset: Int64, count: Int) throws -> Data {
    guard offset >= 0, count > 0 else { throw RichChatTransportFailure.invalidRequest }
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(offset))
    var slice = Data()
    slice.reserveCapacity(count)
    while slice.count < count {
      guard let next = try handle.read(upToCount: count - slice.count), !next.isEmpty else { break }
      slice.append(next)
    }
    return slice
  }

  private func prepare<Value>(_ operation: () throws -> Value) throws -> Value {
    do {
      return try operation()
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw RichChatTransportFailure.invalidRequest
    }
  }

  private static func pathValue(_ key: String, in values: [String: String]) throws -> String {
    guard let value = values[key] else { throw RichChatTransportFailure.invalidRequest }
    return value
  }
}
