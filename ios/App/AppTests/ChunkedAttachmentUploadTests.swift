import XCTest

@testable import App

/// Scriptable raw transport for the chunked-upload protocol. Records every request, tracks how
/// many chunk requests overlap, and can inject host behavior per chunk offset.
private final class ChunkHostStub: RichChatRawHTTPExecuting, @unchecked Sendable {
  struct Behavior {
    /// Number of 429 `attachment_upload_busy` answers before the chunk is accepted.
    var busyAnswers = 0
    /// Fails this chunk with an HTTP error instead of accepting it.
    var failStatus: Int?
    /// Withholds the final `path` even when every chunk completed.
    var withholdPath = false
  }

  private let lock = NSLock()
  private let chunkBytes: Int
  private let totalBytes: Int
  private let delayNanoseconds: UInt64
  private var behaviors: [Int64: Behavior]
  private(set) var inFlight = 0
  private(set) var maxInFlight = 0
  private(set) var chunkOffsets: [Int64] = []
  private(set) var chunkBodies: [Int64: Data] = [:]
  private(set) var cancelCount = 0
  private(set) var createCount = 0
  private var completed = Set<Int64>()
  private var completedBytes: Int64 = 0

  init(
    chunkBytes: Int, totalBytes: Int, delayNanoseconds: UInt64 = 30_000_000,
    behaviors: [Int64: Behavior] = [:]
  ) {
    self.chunkBytes = chunkBytes
    self.totalBytes = totalBytes
    self.delayNanoseconds = delayNanoseconds
    self.behaviors = behaviors
  }

  func uploadAttachment(
    path: String, queryItems: [URLQueryItem], contentType: String, body: Data
  ) async throws -> Data {
    if path.hasSuffix("/cancel") {
      lock.withLock { cancelCount += 1 }
      return Data(#"{"ok":true}"#.utf8)
    }
    if path == "/api/files/attachment-uploads" {
      lock.withLock { createCount += 1 }
      return Data(#"{"uploadId":"up-1","chunkBytes":\#(chunkBytes)}"#.utf8)
    }
    let offset = Int64(queryItems.first { $0.name == "offset" }?.value ?? "") ?? -1
    let behavior: Behavior = lock.withLock {
      chunkOffsets.append(offset)
      inFlight += 1
      maxInFlight = max(maxInFlight, inFlight)
      var current = behaviors[offset] ?? Behavior()
      if current.busyAnswers > 0 {
        current.busyAnswers -= 1
        behaviors[offset] = current
        return Behavior(busyAnswers: 1)
      }
      return current
    }
    defer { lock.withLock { inFlight -= 1 } }
    try await Task.sleep(nanoseconds: delayNanoseconds)
    if behavior.busyAnswers > 0 {
      throw RemoteClientError(
        message: "busy", status: 429, code: "attachment_upload_busy")
    }
    if let status = behavior.failStatus {
      throw RemoteClientError(message: "rejected", status: status, code: "attachment_upload_failed")
    }
    let expected = min(chunkBytes, totalBytes - Int(offset))
    guard offset >= 0, Int(offset) % chunkBytes == 0, body.count == expected else {
      throw RemoteClientError(message: "bad chunk", status: 400, code: "attachment_upload_bad_chunk")
    }
    let response: String = lock.withLock {
      chunkBodies[offset] = body
      if completed.insert(offset).inserted { completedBytes += Int64(body.count) }
      let done = completedBytes == Int64(totalBytes)
      let withhold = behaviors.values.contains { $0.withholdPath }
      return done && !withhold
        ? #"{"received":\#(completedBytes),"path":"/tmp/big.bin"}"#
        : #"{"received":\#(completedBytes)}"#
    }
    return Data(response.utf8)
  }

  func fetchImage(path _: String, queryItems _: [URLQueryItem]) async throws -> RichChatBinaryPayload {
    throw RichChatTransportFailure.rawTransportUnavailable
  }
}

final class ChunkedAttachmentUploadTests: XCTestCase {
  private let chunkBytes = 4
  private let payload = Data((0..<40).map(UInt8.init))  // 10 chunks

  private func writePayload() throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("chunk-v2-\(UUID().uuidString).bin")
    try payload.write(to: url)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  private func makeAPI(_ host: ChunkHostStub) -> GeneratedRichChatRemoteAPI {
    GeneratedRichChatRemoteAPI(
      json: RemoteAPIClient(endpoint: "https://relay.test", accessToken: "token"), raw: host)
  }

  private func upload(
    _ host: ChunkHostStub, parallel: Int
  ) async throws -> String {
    try await makeAPI(host).richUploadAttachmentFile(
      threadID: "thread", fileURL: try writePayload(), name: "big.bin",
      byteCount: Int64(payload.count), parallelChunks: parallel)
  }

  // MARK: Capability

  func testCapabilityParallelismIsBoundedAndDecodesWithoutTheNewField() throws {
    func decode(_ json: String) throws -> ChunkedAttachmentUploadCapability {
      try JSONDecoding.decode(ChunkedAttachmentUploadCapability.self, from: Data(json.utf8))
    }
    let v1 = try decode(#"{"versions":[1],"maxBytes":100,"chunkBytes":4}"#)
    XCTAssertNil(v1.maxParallelChunks)
    XCTAssertTrue(v1.isSupported)
    XCTAssertFalse(v1.isV2)
    XCTAssertEqual(v1.uploadParallelism, 1)

    let v2Absent = try decode(#"{"versions":[1,2],"maxBytes":100,"chunkBytes":4}"#)
    XCTAssertTrue(v2Absent.isV2)
    XCTAssertEqual(v2Absent.uploadParallelism, 1)
    XCTAssertEqual(
      try decode(#"{"versions":[1,2],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":3}"#)
        .uploadParallelism, 3)
    XCTAssertEqual(
      try decode(#"{"versions":[2],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":16}"#)
        .uploadParallelism, 4)
    XCTAssertEqual(
      try decode(#"{"versions":[2],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":0}"#)
        .uploadParallelism, 1)
    // A v1-only host never gets concurrency, whatever else it advertises.
    XCTAssertEqual(
      try decode(#"{"versions":[1],"maxBytes":100,"chunkBytes":4,"maxParallelChunks":3}"#)
        .uploadParallelism, 1)
    XCTAssertFalse(try decode(#"{"versions":[3],"maxBytes":100,"chunkBytes":4}"#).isSupported)
  }

  // MARK: Upload protocol

  func testV2KeepsTheAdvertisedNumberOfChunksInFlightAndStreamsEveryChunkOnce() async throws {
    let host = ChunkHostStub(chunkBytes: chunkBytes, totalBytes: payload.count)
    let path = try await upload(host, parallel: 3)
    XCTAssertEqual(path, "/tmp/big.bin")
    XCTAssertEqual(host.maxInFlight, 3)
    XCTAssertEqual(host.chunkOffsets.sorted(), (0..<10).map { Int64($0 * 4) })
    // The first window is the first three indices; arrival order within it is scheduler-defined.
    XCTAssertEqual(Set(host.chunkOffsets.prefix(3)), [0, 4, 8])
    for (offset, body) in host.chunkBodies {
      XCTAssertEqual(body, payload.subdata(in: Int(offset)..<Int(offset) + 4))
    }
    XCTAssertEqual(host.cancelCount, 0)
  }

  func testClientNeverExceedsFourConcurrentChunks() async throws {
    let host = ChunkHostStub(chunkBytes: chunkBytes, totalBytes: payload.count)
    _ = try await upload(host, parallel: 9)
    XCTAssertEqual(host.maxInFlight, 4)
  }

  func testV1HostsKeepTheSequentialInOrderPath() async throws {
    let host = ChunkHostStub(chunkBytes: chunkBytes, totalBytes: payload.count)
    let path = try await upload(host, parallel: 1)
    XCTAssertEqual(path, "/tmp/big.bin")
    XCTAssertEqual(host.maxInFlight, 1)
    XCTAssertEqual(host.chunkOffsets, (0..<10).map { Int64($0 * 4) })
  }

  func testBusyAnswersAreRetriedAfterABackoffAndTheUploadCompletes() async throws {
    let host = ChunkHostStub(
      chunkBytes: chunkBytes, totalBytes: payload.count, delayNanoseconds: 5_000_000,
      behaviors: [4: .init(busyAnswers: 2), 20: .init(busyAnswers: 1)])
    let path = try await upload(host, parallel: 3)
    XCTAssertEqual(path, "/tmp/big.bin")
    XCTAssertEqual(host.chunkOffsets.filter { $0 == 4 }.count, 3)
    XCTAssertEqual(host.chunkOffsets.filter { $0 == 20 }.count, 2)
    XCTAssertEqual(host.cancelCount, 0)
  }

  func testFailedChunkCancelsTheSiblingsCallsCancelAndRethrows() async throws {
    let host = ChunkHostStub(
      chunkBytes: chunkBytes, totalBytes: payload.count,
      behaviors: [8: .init(failStatus: 409)])
    do {
      _ = try await upload(host, parallel: 3)
      XCTFail("Expected the rejected chunk to fail the upload")
    } catch let error as RemoteClientError {
      XCTAssertEqual(error.status, 409)
    }
    XCTAssertEqual(host.cancelCount, 1)
    XCTAssertLessThan(host.chunkOffsets.count, 10, "remaining chunks must not all be sent")
  }

  func testUploadFailsWhenEveryChunkIsAcknowledgedButNoPathArrives() async throws {
    let host = ChunkHostStub(
      chunkBytes: chunkBytes, totalBytes: payload.count,
      behaviors: [0: .init(withholdPath: true)])
    do {
      _ = try await upload(host, parallel: 3)
      XCTFail("Expected a missing path to fail")
    } catch let failure as RichChatTransportFailure {
      XCTAssertEqual(failure, .invalidResponse)
    }
    XCTAssertEqual(host.cancelCount, 1)
  }

  func testCallerCancellationStopsTheUploadAndSendsCancel() async throws {
    let host = ChunkHostStub(
      chunkBytes: chunkBytes, totalBytes: payload.count, delayNanoseconds: 400_000_000)
    let api = makeAPI(host)
    let url = try writePayload()
    let task = Task {
      try await api.richUploadAttachmentFile(
        threadID: "thread", fileURL: url, name: "big.bin", byteCount: 40, parallelChunks: 3)
    }
    try await Task.sleep(nanoseconds: 100_000_000)
    task.cancel()
    do {
      _ = try await task.value
      XCTFail("Expected cancellation")
    } catch is CancellationError {}
    XCTAssertEqual(host.cancelCount, 1)
  }

  // MARK: Multiple attachments

  @MainActor
  func testSeveralAttachmentsUploadWithBoundedParallelismAndKeepSelectionOrder() async throws {
    let suite = "chunk-multi-\(UUID().uuidString)"
    addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
    let (session, _, _) = try await makeSession(
      suite: suite, apiFactory: { endpoint, _ in FakeRemoteAPI(endpoint: endpoint) })
    let draft = HomeQuickComposeState(session: session)
    let selection = (0..<7).map {
      HomeComposerAttachment(name: "f\($0).bin", mimeType: "application/octet-stream", data: Data([UInt8($0)]))
    }
    draft.attachments = selection
    let probe = ConcurrencyProbe()
    let segments = try await draft.materializeAttachments(selection, for: "thread") { item in
      await probe.enter()
      // Later items finish first, so completion order differs from selection order.
      let index = Int(item.name.dropFirst().prefix(1)) ?? 0
      try await Task.sleep(nanoseconds: UInt64(8 - index) * 15_000_000)
      await probe.leave()
      return "/up/\(item.name)"
    }
    XCTAssertEqual(
      segments,
      selection.map { .attachment(path: "/up/\($0.name)", mimeType: "application/octet-stream") })
    let peak = await probe.peak
    XCTAssertEqual(peak, 3)
    XCTAssertEqual(draft.attachments.compactMap { $0.path(for: "thread") }.count, 7)
  }

  @MainActor
  func testMultiAttachmentFailureCancelsTheRestAndKeepsEarlierResults() async throws {
    let suite = "chunk-multi-\(UUID().uuidString)"
    addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
    let (session, _, _) = try await makeSession(
      suite: suite, apiFactory: { endpoint, _ in FakeRemoteAPI(endpoint: endpoint) })
    let draft = HomeQuickComposeState(session: session)
    let selection = (0..<5).map {
      HomeComposerAttachment(name: "f\($0).bin", mimeType: "application/octet-stream", data: Data([UInt8($0)]))
    }
    draft.attachments = selection
    do {
      _ = try await draft.materializeAttachments(selection, for: "thread") { item in
        if item.name == "f1.bin" { throw RichChatControllerFailure.transport }
        try await Task.sleep(nanoseconds: 200_000_000)
        return "/up/\(item.name)"
      }
      XCTFail("Expected the failure to propagate")
    } catch let failure as RichChatControllerFailure {
      XCTAssertEqual(failure, .transport)
    }
  }
}

private actor ConcurrencyProbe {
  private var active = 0
  private(set) var peak = 0
  func enter() { active += 1; peak = max(peak, active) }
  func leave() { active -= 1 }
}
