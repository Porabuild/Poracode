import XCTest

@testable import App

private final class RichChatRawURLProtocol: URLProtocol {
  nonisolated(unsafe) static var status = 200
  nonisolated(unsafe) static var contentType = "image/png"
  nonisolated(unsafe) static var declaredLength: Int?
  nonisolated(unsafe) static var responseBody = Data([0x89, 0x50, 0x4E, 0x47])
  nonisolated(unsafe) static var requests: [URLRequest] = []
  nonisolated(unsafe) static var requestBodies: [Data?] = []
  nonisolated(unsafe) static var holdOpen = false
  /// Holds chunk POSTs open so a test can cancel the upload while one is in flight.
  nonisolated(unsafe) static var holdChunk = false
  nonisolated(unsafe) static var heldChunkExpectation: XCTestExpectation?
  nonisolated(unsafe) static var stopCount = 0
  nonisolated(unsafe) static var startExpectation: XCTestExpectation?
  nonisolated(unsafe) static var stopExpectation: XCTestExpectation?
  struct ScriptedResponse {
    var status: Int
    var contentType: String
    var body: Data
  }
  nonisolated(unsafe) static var script: [ScriptedResponse] = []

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Self.requests.append(request)
    Self.requestBodies.append(Self.body(from: request))
    let path = request.url?.path ?? ""
    if Self.holdChunk, path.hasSuffix("/chunk") {
      Self.heldChunkExpectation?.fulfill()
      return
    }
    Self.startExpectation?.fulfill()
    guard !Self.holdOpen else { return }
    let status: Int
    let contentType: String
    let body: Data
    if !Self.script.isEmpty {
      let next = Self.script.removeFirst()
      status = next.status
      contentType = next.contentType
      body = next.body
    } else {
      status = Self.status
      contentType = Self.contentType
      body = Self.responseBody
    }
    var headers = ["Content-Type": contentType]
    if let declaredLength = Self.declaredLength {
      headers["Content-Length"] = String(declaredLength)
    }
    let response = HTTPURLResponse(
      url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers
    )!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: body)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {
    Self.stopCount += 1
    Self.stopExpectation?.fulfill()
  }

  static func reset() {
    status = 200
    contentType = "image/png"
    declaredLength = nil
    responseBody = Data([0x89, 0x50, 0x4E, 0x47])
    requests = []
    requestBodies = []
    holdOpen = false
    holdChunk = false
    heldChunkExpectation = nil
    stopCount = 0
    startExpectation = nil
    stopExpectation = nil
    script = []
  }

  private static func body(from request: URLRequest) -> Data? {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return nil }
    stream.open()
    defer { stream.close() }
    var data = Data()
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: 4_096)
    defer { buffer.deallocate() }
    while true {
      let count = stream.read(buffer, maxLength: 4_096)
      if count <= 0 { return data.isEmpty ? nil : data }
      data.append(buffer, count: count)
    }
  }
}

final class RichChatRawHTTPClientTests: XCTestCase {
  private var sessions: [URLSession] = []

  override func tearDown() {
    // Cancel every session first so a held-open or reissued load cannot reach
    // the shared static stub state of a later test.
    sessions.forEach { $0.invalidateAndCancel() }
    sessions = []
    RichChatRawURLProtocol.reset()
    super.tearDown()
  }

  func testUploadIsBoundedAuthenticatedRawBodyAndCanonicalQuery() async throws {
    RichChatRawURLProtocol.contentType = "application/json"
    RichChatRawURLProtocol.responseBody = Data(#"{"path":"/tmp/uploaded.bin"}"#.utf8)
    let raw = makeRawClient()
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: raw)
    let uploaded = try await api.richUploadAttachment(
      threadID: "thread rich",
      attachment: RichChatAttachment(
        name: "a b.bin",
        contentType: "application/octet-stream",
        data: Data([1, 2, 3])
      ))

    XCTAssertEqual(uploaded, "/tmp/uploaded.bin")
    let request = try XCTUnwrap(RichChatRawURLProtocol.requests.first)
    XCTAssertEqual(request.url?.path, "/prefix/api/files/attachment")
    XCTAssertEqual(request.url?.query, "threadId=thread%20rich&name=a%20b.bin")
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-secret")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Length"), "3")
    XCTAssertEqual(RichChatRawURLProtocol.requestBodies.first ?? nil, Data([1, 2, 3]))
  }

  func testAttachmentFixtureLimitsRejectBeforeNetwork() async throws {
    let fixture = try loadRichChatFixture("attachment-boundaries.json")
    let maximum = Int(
      try XCTUnwrap(
        try richFixtureObject(try XCTUnwrap(fixture["limits"]))["maxBytes"]?.exactInt64Value)
    )
    XCTAssertEqual(maximum, RichChatRawHTTPClient.maximumAttachmentBytes)
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: makeRawClient())

    for attachment in [
      RichChatAttachment(name: "empty.bin", contentType: "application/octet-stream", data: Data()),
      RichChatAttachment(
        name: String(repeating: "a", count: 256),
        contentType: "application/octet-stream",
        data: Data([1])
      ),
    ] {
      do {
        _ = try await api.richUploadAttachment(threadID: "thread", attachment: attachment)
        XCTFail("Expected local attachment rejection")
      } catch let failure as RichChatTransportFailure {
        XCTAssertEqual(failure, .invalidRequest)
      }
    }
    XCTAssertTrue(RichChatRawURLProtocol.requests.isEmpty)
  }

  func testChunkedUploadStreamsATempFileInSlices() async throws {
    let payload = Data((0..<10).map(UInt8.init))
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("chunk-upload-\(UUID().uuidString).bin")
    try payload.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    RichChatRawURLProtocol.script = [
      scripted(#"{"uploadId":"up-1","chunkBytes":4}"#),
      scripted(#"{"received":4}"#),
      scripted(#"{"received":8}"#),
      scripted(#"{"received":10,"path":"/tmp/big.bin"}"#),
    ]
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: makeRawClient())
    let uploaded = try await api.richUploadAttachmentFile(
      threadID: "thread rich", fileURL: url, name: "big.bin", byteCount: Int64(payload.count))

    XCTAssertEqual(uploaded, "/tmp/big.bin")
    let requests = RichChatRawURLProtocol.requests
    XCTAssertEqual(requests.count, 4)
    XCTAssertEqual(requests[0].url?.path, "/prefix/api/files/attachment-uploads")
    XCTAssertEqual(requests[0].httpMethod, "POST")
    XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Content-Type"), "application/json")
    XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer access-secret")
    XCTAssertEqual(
      requests[0].value(forHTTPHeaderField: ProtocolConstants.protocolVersionHeader),
      String(ProtocolConstants.remoteProtocolVersion))
    let create = try RichJSON.decode(XCTUnwrap(RichChatRawURLProtocol.requestBodies[0]))
    XCTAssertEqual(create.objectValue?["threadId"], .string("thread rich"))
    XCTAssertEqual(create.objectValue?["name"], .string("big.bin"))
    XCTAssertEqual(create.objectValue?["size"]?.exactInt64Value, 10)

    let slices = [Data([0, 1, 2, 3]), Data([4, 5, 6, 7]), Data([8, 9])]
    for (index, offset) in [0, 4, 8].enumerated() {
      let request = requests[index + 1]
      XCTAssertEqual(request.url?.path, "/prefix/api/files/attachment-uploads/up-1/chunk")
      XCTAssertEqual(request.url?.query, "offset=\(offset)")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-secret")
      XCTAssertEqual(
        request.value(forHTTPHeaderField: ProtocolConstants.protocolVersionHeader),
        String(ProtocolConstants.remoteProtocolVersion))
      XCTAssertEqual(RichChatRawURLProtocol.requestBodies[index + 1], slices[index])
    }
    XCTAssertFalse(requests.contains { $0.url?.path.hasSuffix("/cancel") == true })
  }

  func testChunkedUploadCancelsWhenAChunkIsRejected() async throws {
    let payload = Data((0..<10).map(UInt8.init))
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("chunk-upload-\(UUID().uuidString).bin")
    try payload.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    RichChatRawURLProtocol.script = [
      scripted(#"{"uploadId":"up-1","chunkBytes":4}"#),
      scripted(#"{"received":4}"#),
      scripted(
        #"{"error":{"code":"attachment_upload_offset_mismatch","message":"offset"}}"#,
        status: 409),
      scripted(#"{"ok":true}"#),
    ]
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: makeRawClient())
    do {
      _ = try await api.richUploadAttachmentFile(
        threadID: "thread", fileURL: url, name: "big.bin", byteCount: Int64(payload.count))
      XCTFail("Expected the mismatched chunk to fail")
    } catch let error as RemoteClientError {
      XCTAssertEqual(error.status, 409)
      XCTAssertEqual(error.code, "attachment_upload_offset_mismatch")
    }
    XCTAssertEqual(
      RichChatRawURLProtocol.requests.last?.url?.path,
      "/prefix/api/files/attachment-uploads/up-1/cancel")
  }

  func testChunkedUploadCancelsWhenReceivedDoesNotMatchTheChunk() async throws {
    let payload = Data((0..<10).map(UInt8.init))
    let url = try writeTempPayload(payload)
    defer { try? FileManager.default.removeItem(at: url) }
    RichChatRawURLProtocol.script = [
      scripted(#"{"uploadId":"up-1","chunkBytes":4}"#),
      scripted(#"{"received":3}"#),
      scripted(#"{"ok":true}"#),
    ]
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: makeRawClient())
    do {
      _ = try await api.richUploadAttachmentFile(
        threadID: "thread", fileURL: url, name: "big.bin", byteCount: Int64(payload.count))
      XCTFail("Expected a receipt mismatch to fail")
    } catch let failure as RichChatTransportFailure {
      XCTAssertEqual(failure, .invalidResponse)
    }
    XCTAssertEqual(
      RichChatRawURLProtocol.requests.last?.url?.path,
      "/prefix/api/files/attachment-uploads/up-1/cancel")
  }

  func testChunkedUploadRejectsAPathBeforeTheFileIsComplete() async throws {
    let payload = Data((0..<10).map(UInt8.init))
    let url = try writeTempPayload(payload)
    defer { try? FileManager.default.removeItem(at: url) }
    RichChatRawURLProtocol.script = [
      scripted(#"{"uploadId":"up-1","chunkBytes":4}"#),
      scripted(#"{"received":4,"path":"/tmp/early.bin"}"#),
      scripted(#"{"ok":true}"#),
    ]
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: makeRawClient())
    do {
      _ = try await api.richUploadAttachmentFile(
        threadID: "thread", fileURL: url, name: "big.bin", byteCount: Int64(payload.count))
      XCTFail("Expected an early path to fail")
    } catch let failure as RichChatTransportFailure {
      XCTAssertEqual(failure, .invalidResponse)
    }
    XCTAssertEqual(
      RichChatRawURLProtocol.requests.last?.url?.path,
      "/prefix/api/files/attachment-uploads/up-1/cancel")
  }

  func testChunkedUploadSendsCancelAfterTheUploadTaskIsCancelled() async throws {
    let payload = Data((0..<10).map(UInt8.init))
    let url = try writeTempPayload(payload)
    defer { try? FileManager.default.removeItem(at: url) }
    RichChatRawURLProtocol.holdChunk = true
    RichChatRawURLProtocol.script = [
      scripted(#"{"uploadId":"up-1","chunkBytes":4}"#),
      scripted(#"{"ok":true}"#),
    ]
    let held = expectation(description: "chunk held open")
    held.assertForOverFulfill = false
    RichChatRawURLProtocol.heldChunkExpectation = held
    let api = GeneratedRichChatRemoteAPI(json: makeJSONClient(), raw: makeRawClient())
    let task = Task {
      try await api.richUploadAttachmentFile(
        threadID: "thread", fileURL: url, name: "big.bin", byteCount: Int64(payload.count))
    }
    await fulfillment(of: [held], timeout: 10)
    task.cancel()
    do {
      _ = try await task.value
      XCTFail("Expected cancellation")
    } catch is CancellationError {}
    XCTAssertTrue(
      RichChatRawURLProtocol.requests.contains {
        $0.httpMethod == "POST"
          && $0.url?.path == "/prefix/api/files/attachment-uploads/up-1/cancel"
      })
  }

  func testImageFetchEnforcesBinaryMimeAndDeclaredLengthCap() async throws {
    let raw = makeRawClient()
    let image = try await raw.fetchImage(
      path: "/api/files/image",
      queryItems: [URLQueryItem(name: "path", value: "/tmp/image.png")]
    )
    XCTAssertEqual(image.mimeType, "image/png")
    XCTAssertEqual(image.data, Data([0x89, 0x50, 0x4E, 0x47]))

    RichChatRawURLProtocol.reset()
    RichChatRawURLProtocol.contentType = "text/html"
    do {
      _ = try await raw.fetchImage(path: "/api/files/image", queryItems: [])
      XCTFail("Expected MIME rejection")
    } catch let failure as RichChatTransportFailure {
      XCTAssertEqual(failure, .invalidResponse)
    }

    RichChatRawURLProtocol.reset()
    RichChatRawURLProtocol.declaredLength = RichChatRawHTTPClient.maximumImageBytes + 1
    do {
      _ = try await raw.fetchImage(path: "/api/files/image", queryItems: [])
      XCTFail("Expected bounded response rejection")
    } catch let error as RemoteClientError {
      XCTAssertEqual(error.code, "response_too_large")
    }
  }

  func testRawRequestCancellationPropagatesAndCancelsUnderlyingTask() async throws {
    RichChatRawURLProtocol.holdOpen = true
    let started = expectation(description: "URL loading started")
    let stopped = expectation(description: "URL loading stopped")
    // URLSession may reissue a held-open load, so stopLoading can fire more
    // than once; the expectation only needs the first.
    started.assertForOverFulfill = false
    stopped.assertForOverFulfill = false
    RichChatRawURLProtocol.startExpectation = started
    RichChatRawURLProtocol.stopExpectation = stopped
    let raw = makeRawClient()
    let task = Task {
      try await raw.fetchImage(path: "/api/files/image", queryItems: [])
    }
    await fulfillment(of: [started], timeout: 10)
    XCTAssertTrue(RichChatRawURLProtocol.requests.count >= 1)
    task.cancel()
    do {
      _ = try await task.value
      XCTFail("Expected cancellation")
    } catch is CancellationError {}
    await fulfillment(of: [stopped], timeout: 10)
    // The client's no-retry guarantee is structural: StreamingHTTPBody
    // creates exactly one data task per perform and denies redirects. The
    // raw load counts are NOT asserted because URLSession itself can
    // reissue a held-open URLProtocol load once on slow runners (observed
    // as requests.count == 2 in hosted CI xcresults while the client path
    // provably never re-tasks); assert the cancellation contract instead.
    XCTAssertTrue(RichChatRawURLProtocol.stopCount >= 1, "Cancellation must stop the underlying load")
  }

  func testCancellationBeforeRawRequestDoesNotStartNetworkTask() async throws {
    let raw = makeRawClient()
    let task = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      return try await raw.fetchImage(path: "/api/files/image", queryItems: [])
    }

    do {
      _ = try await task.value
      XCTFail("Expected cancellation")
    } catch is CancellationError {}
    XCTAssertTrue(RichChatRawURLProtocol.requests.isEmpty)
    XCTAssertEqual(RichChatRawURLProtocol.stopCount, 0)
  }

  private func writeTempPayload(_ payload: Data) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("chunk-upload-\(UUID().uuidString).bin")
    try payload.write(to: url)
    return url
  }

  private func scripted(_ json: String, status: Int = 200) -> RichChatRawURLProtocol.ScriptedResponse {
    RichChatRawURLProtocol.ScriptedResponse(
      status: status, contentType: "application/json", body: Data(json.utf8))
  }

  private func makeRawClient() -> RichChatRawHTTPClient {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [RichChatRawURLProtocol.self]
    let session = URLSession(configuration: configuration)
    sessions.append(session)
    return RichChatRawHTTPClient(
      endpoint: "https://relay.test/prefix",
      accessToken: "access-secret",
      session: session
    )
  }

  private func makeJSONClient() -> RemoteAPIClient {
    RemoteAPIClient(endpoint: "https://relay.test/prefix", accessToken: "access-secret")
  }
}
