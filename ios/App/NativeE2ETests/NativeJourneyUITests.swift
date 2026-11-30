import XCTest

@MainActor
final class NativeJourneyUITests: XCTestCase {
  private let app = XCUIApplication()
  private var homeMoreButton: XCUIElement {
    app.buttons.matching(NSPredicate(format: "identifier IN %@", ["native-e2e.session-menu", "native-e2e.sidebar.more-tools"])).firstMatch
  }

  private var controlURL: URL!
  private var capability = ""

  override func setUp() async throws {
    continueAfterFailure = false
    let environment = ProcessInfo.processInfo.environment
    guard let rawURL = environment["NATIVE_E2E_CONTROL_URL"],
      let url = URL(string: rawURL),
      let controlCapability = environment["NATIVE_E2E_CONTROL_CAPABILITY"],
      !controlCapability.isEmpty
    else {
      throw XCTSkip("Native E2E harness is not configured.")
    }
    controlURL = url
    capability = controlCapability
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-native-e2e-fresh-state"]
    if let interfaceStyle = environment["NATIVE_E2E_INTERFACE_STYLE"],
      interfaceStyle == "Dark" || interfaceStyle == "Light"
    {
      app.launchArguments += [
        "-AppleInterfaceStyle", interfaceStyle,
        "-ios.appearance.mode", interfaceStyle.lowercased(),
      ]
    }
  }

  func testRealNativeRemoteJourney() async throws {
    addUIInterruptionMonitor(withDescription: "System network confirmation") { alert in
      let allowPaste = alert.buttons["Allow Paste"]
      if allowPaste.exists {
        allowPaste.tap()
        return true
      }
      let allow = alert.buttons["Allow"]
      if allow.exists {
        allow.tap()
        return true
      }
      return false
    }

    _ = try await scenarioAction(["type": "reset"])
    app.launch()

    _ = try await scenarioAction(["type": "seed-multihost-collision"])
    // Reset preserves the append-only audit across cases. Scope this journey's
    // waits and isolation assertions to the operations recorded after it starts.
    let baseline = try await scenarioState()
    let priorPrimary = try baseline.host("primary").operationJournal
    let priorCollision = try baseline.host("collision-b").operationJournal
    func primaryCount(_ operationID: String, adding count: Int = 1) -> Int {
      priorPrimary.filter { $0.operationId == operationID }.count + count
    }
    let primaryPairing = try await pairingURL(hostID: "primary")
    try PairingLinkEntry.enter(primaryPairing, into: app)
    confirmPairingIfNeeded()
    let thread = app.buttons["native-e2e.thread.thread-fixture-001"]
    XCTAssertTrue(thread.waitForExistence(timeout: 20))
    attachScreenshot("01-primary-ready")

    let projectFilter = app.buttons["native-e2e.project-filter"]
    XCTAssertTrue(projectFilter.waitForExistence(timeout: 5))
    let filterSheet = app.navigationBars.matching(NSPredicate(format: "identifier IN %@",
      ["Filter projects", "Filter threads"])).firstMatch
    // Probe the physical target: native toolbar AX frames can describe only chrome.
    var filterTargetResults: [Bool] = []
    for offset in [CGVector(dx: -21, dy: 0), CGVector(dx: 21, dy: 0),
                   CGVector(dx: 0, dy: -21), CGVector(dx: 0, dy: 21)] {
      projectFilter.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        .withOffset(offset).tap()
      let opened = filterSheet.waitForExistence(timeout: 3)
      filterTargetResults.append(opened)
      print("FILTER_TARGET_PROBE dx=\(offset.dx) dy=\(offset.dy) opened=\(opened)")
      if opened {
        app.buttons["native-e2e.project-filter.done"].tap()
        await fulfillment(of: [XCTNSPredicateExpectation(
          predicate: NSPredicate(format: "exists == false"), object: filterSheet)], timeout: 5)
      }
    }
    projectFilter.tap()
    XCTAssertTrue(filterSheet.waitForExistence(timeout: 5))
    let projectFilterDone = app.buttons["native-e2e.project-filter.done"]
    XCTAssertTrue(projectFilterDone.waitForExistence(timeout: 5))
    projectFilterDone.tap()

    _ = try await control(path: "/v1/frames/event-agent-status", method: "POST")
    let newThread = app.buttons["native-e2e.new-thread"]
    XCTAssertTrue(newThread.waitForExistence(timeout: 5))
    try await waitUntilEnabled(newThread)
    newThread.tap()
    XCTAssertTrue(app.textViews["native-e2e.new-thread-prompt"].waitForExistence(timeout: 5))
    attachScreenshot("01b-quick-compose")
    app.buttons["Cancel"].tap()
    // A thread tap issued while the sheet is still dismissing is swallowed.
    await fulfillment(of: [XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "exists == false"),
      object: app.textViews["native-e2e.new-thread-prompt"])], timeout: 5)

    thread.tap()
    XCTAssertTrue(app.staticTexts["Fixture response"].waitForExistence(timeout: 15))
    XCTAssertTrue(app.descendants(matching: .any)["native-e2e.timeline"].exists)
    attachScreenshot("02-authoritative-history")

    let message = "Native journey message"
    // The thread composer starts collapsed as a "Message" pill; expanding it
    // is what reveals the identified text field.
    let composerCollapsed = app.buttons["native-e2e.composer-collapsed"]
    XCTAssertTrue(composerCollapsed.waitForExistence(timeout: 10))
    composerCollapsed.tap()
    let composer = app.textViews["native-e2e.composer"]
    XCTAssertTrue(composer.waitForExistence(timeout: 10))
    composer.tap()
    composer.typeText(message)
    app.buttons["native-e2e.send"].tap()
    try await waitForJournal(hostID: "primary", operationID: "route:thread-send", count: primaryCount("route:thread-send"))

    for fixture in [
      "runtime-live-turn-started", "runtime-live-user-item-started",
      "runtime-live-item-started", "runtime-live-content-delta",
    ] {
      _ = try await control(path: "/v1/frames/\(fixture)", method: "POST")
    }
    XCTAssertTrue(app.staticTexts[message].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["Native live update"].waitForExistence(timeout: 10))
    try await waitForJournal(hostID: "primary", operationID: "runtime:content.delta", count: primaryCount("runtime:content.delta"))

    let interrupt = app.buttons["native-e2e.interrupt"]
    XCTAssertTrue(interrupt.waitForExistence(timeout: 10))
    interrupt.tap()
    try await waitForJournal(hostID: "primary", operationID: "route:thread-interrupt", count: primaryCount("route:thread-interrupt"))
    attachScreenshot("03-live-and-interrupted")

    XCUIDevice.shared.press(.home)
    await fulfillment(of: [XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "state IN %@", [
        XCUIApplication.State.runningBackground.rawValue,
        XCUIApplication.State.runningBackgroundSuspended.rawValue,
      ]), object: app)], timeout: 10)
    try await waitForConnectionCount(0)
    _ = try await scenarioAction(["type": "activate-fault", "fixtureId": "sequence-gap"])
    _ = try await control(path: "/v1/frames/event-thread-state", method: "POST")
    app.activate()

    try await waitForJournal(hostID: "primary", operationID: "ws-server:resync-required", count: primaryCount("ws-server:resync-required"))
    try await waitForJournal(hostID: "primary", operationID: "route:shell-snapshot", count: primaryCount("route:shell-snapshot", adding: 2))
    try await waitForJournal(hostID: "primary", operationID: "route:thread-history", count: primaryCount("route:thread-history", adding: 2))
    let primaryAfterRecovery = try await scenarioState().host("primary")
    let reconnects = primaryAfterRecovery.operationJournal.dropFirst(priorPrimary.count)
      .filter { $0.operationId == "ws:connect" }
    XCTAssertGreaterThanOrEqual(reconnects.count, 2)
    XCTAssertTrue(reconnects.dropFirst().contains { ($0.lastSeenSeq ?? 0) > 0 })
    XCTAssertTrue(app.staticTexts["Fixture response"].waitForExistence(timeout: 10))
    attachScreenshot("04-authoritative-resync")

    navigateHome()
    homeMoreButton.tap()
    let connections = app.buttons["native-e2e.more.connections"]
    XCTAssertTrue(connections.waitForExistence(timeout: 5))
    connections.tap()
    let connectionRow = app.buttons["native-e2e.connection-row"].firstMatch
    XCTAssertTrue(connectionRow.waitForExistence(timeout: 5))
    connectionRow.swipeLeft()
    // Launch arguments force English, so the localized action labels are fixed.
    let removeConnection = app.buttons["Remove connection"].firstMatch
    XCTAssertTrue(removeConnection.waitForExistence(timeout: 5))
    removeConnection.tap()
    let confirmRemove = app.buttons["Remove"].firstMatch
    XCTAssertTrue(confirmRemove.waitForExistence(timeout: 5))
    confirmRemove.tap()
    XCTAssertTrue(PairingLinkEntry.revealLinkField(in: app, timeout: 15).exists)

    let beforeSecondPair = try await scenarioState().host("primary").operationJournal.count
    let collisionPairing = try await pairingURL(hostID: "collision-b")
    app.terminate()
    app.launch()
    try PairingLinkEntry.enter(collisionPairing, into: app)
    confirmPairingIfNeeded()
    XCTAssertTrue(thread.waitForExistence(timeout: 20))

    let finalState = try await scenarioState()
    let primary = try finalState.host("primary")
    let collision = try finalState.host("collision-b")
    XCTAssertEqual(primary.operationJournal.count, beforeSecondPair)
    let primaryOperations = primary.operationJournal.dropFirst(priorPrimary.count)
    let collisionOperations = collision.operationJournal.dropFirst(priorCollision.count)
    XCTAssertEqual(primaryOperations.filter { $0.operationId == "route:thread-send" }.count, 1)
    XCTAssertEqual(primaryOperations.filter { $0.operationId == "route:thread-interrupt" }.count, 1)
    XCTAssertEqual(collisionOperations.filter { $0.operationId == "route:token-exchange" }.count, 1)
    XCTAssertEqual(collisionOperations.filter { $0.operationId == "route:shell-snapshot" }.count, 1)
    XCTAssertEqual(collisionOperations.filter { $0.operationId == "ws:connect" }.count, 1)
    XCTAssertFalse(collisionOperations.contains { $0.operationId == "route:thread-send" })
    attachScreenshot("05-second-host-isolated")
    XCTAssertTrue(filterTargetResults.allSatisfy { $0 },
                  "The filter target must accept taps 21 points from its center in every direction")
  }

  private func confirmPairingIfNeeded() {
    let confirm = app.buttons["native-e2e.pair.confirm"]
    let home = app.buttons["native-e2e.thread.thread-fixture-001"]
    // Whichever appears first within one bound: a loaded runner can present
    // the confirmation after a short fixed wait, leaving it unconfirmed.
    func finishIfReady() -> Bool {
      if confirm.exists {
        XCTAssertTrue(["Confirm", "Connect anyway"].contains(confirm.label))
        XCTAssertTrue(app.buttons["Cancel"].exists)
        confirm.tap()
        app.tap()
        return true
      }
      return home.exists
    }
    let deadline = Date().addingTimeInterval(20)
    while Date() < deadline {
      if finishIfReady() { return }
      _ = confirm.waitForExistence(timeout: 0.5)
    }
    // An XCTest query can outlast its requested timeout on a loaded runner.
    // Observe any confirmation or Home that appeared during the last query.
    if finishIfReady() { return }
    XCTFail(
      "Pairing neither asked for confirmation nor reached Home within 20s: "
        + PairingLinkEntry.pendingState(in: app)
    )
  }

  private func navigateHome() {
    let back = app.navigationBars.buttons.element(boundBy: 0)
    XCTAssertTrue(back.waitForExistence(timeout: 5))
    back.tap()
  }

  private func pairingURL(hostID: String) async throws -> URL {
    let body = try await scenarioAction(["type": "pairing-url", "hostId": hostID])
    guard let raw = body["pairingUrl"] as? String, let url = URL(string: raw) else {
      throw JourneyError.invalidHarnessResponse
    }
    return url
  }

  private func waitForConnectionCount(_ expected: Int) async throws {
    try await poll {
      let state = try await self.control(path: "/v1/state")
      return state["connectionCount"] as? Int == expected
    }
  }

  private func waitForJournal(hostID: String, operationID: String, count: Int) async throws {
    try await poll {
      let host = try await self.scenarioState().host(hostID)
      return host.operationJournal.filter { $0.operationId == operationID }.count >= count
    }
  }

  private func waitUntilEnabled(_ element: XCUIElement) async throws {
    try await poll {
      element.exists && element.isEnabled
    }
  }

  private func poll(
    timeout: Duration = .seconds(15),
    condition: @escaping () async throws -> Bool
  ) async throws {
    let clock = ContinuousClock()
    let deadline = clock.now.advanced(by: timeout)
    while clock.now < deadline {
      if try await condition() { return }
      try await Task.sleep(for: .milliseconds(100))
    }
    throw JourneyError.timedOut
  }

  private func scenarioState() async throws -> ScenarioState {
    let object = try await control(path: "/v1/scenario/state")
    let data = try JSONSerialization.data(withJSONObject: object)
    return try JSONDecoder().decode(ScenarioState.self, from: data)
  }

  private func scenarioAction(_ body: [String: Any]) async throws -> [String: Any] {
    try await control(path: "/v1/scenario/actions", method: "POST", body: body)
  }

  private func control(
    path: String,
    method: String = "GET",
    body: [String: Any]? = nil
  ) async throws -> [String: Any] {
    var request = URLRequest(url: URL(string: path, relativeTo: controlURL)!)
    request.httpMethod = method
    request.setValue("Harness \(capability)", forHTTPHeaderField: "Authorization")
    if let body {
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse, 200..<300 ~= http.statusCode,
      let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw JourneyError.invalidHarnessResponse }
    return object
  }

  private func attachScreenshot(_ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }
}

private enum JourneyError: Error { case invalidHarnessResponse, timedOut, missingHost }

private struct ScenarioState: Decodable {
  let hosts: [ScenarioHost]
  func host(_ id: String) throws -> ScenarioHost {
    guard let host = hosts.first(where: { $0.hostId == id }) else { throw JourneyError.missingHost }
    return host
  }
}

private struct ScenarioHost: Decodable {
  let hostId: String
  let operationJournal: [WireOperation]
}

private struct WireOperation: Decodable {
  let operationId: String
  let lastSeenSeq: Int?
}
