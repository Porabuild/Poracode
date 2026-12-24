import XCTest

extension NativeFamilyJourneyUITests {
  func testPairingValidationHasSpaceAfterInputsAndKeepsConnectReachable() throws {
    defer { XCUIDevice.shared.orientation = .portrait }
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let orientations = journeyOrientations
    app.terminate()
    for orientation in orientations {
      // Each size starts without keyboard focus inherited from the preceding size.
      XCUIDevice.shared.orientation = orientation
      app.launch()
      let token = app.secureTextFields["native-e2e.pair.token"]
      if !token.exists {
        let otherWays = app.buttons["native-e2e.pair.manual"]
        XCTAssertTrue(otherWays.waitForExistence(timeout: 10)); otherWays.tap()
      }
      XCTAssertTrue(token.waitForExistence(timeout: 5))
      let submit = app.buttons["native-e2e.pair.submit"]
      XCTAssertTrue(submit.waitForExistence(timeout: 5)); submit.tap()
      let error = app.staticTexts["native-e2e.pair.error"].firstMatch
      XCTAssertTrue(error.waitForExistence(timeout: 5))
      XCTAssertTrue(error.isHittable, "Validation must remain visible in the scrolling form")
      XCTAssertGreaterThanOrEqual(error.frame.minY - token.frame.maxY, 16,
        "The error needs clear separation from the last input")
      XCTAssertFalse(submit.frame.insetBy(dx: -16, dy: -16).intersects(error.frame),
        "Connect needs clear separation from validation text")
      let proof = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      proof.name = orientation == .portrait ? "pairing-error-portrait" : "pairing-error-landscape"
      proof.lifetime = .keepAlways; add(proof)

      XCTAssertTrue(token.isHittable)
      token.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)).tap()
      let fixtureToken = "fixture-token"
      token.typeText(fixtureToken)
      let maskedToken = try XCTUnwrap(token.value as? String)
      XCTAssertEqual(maskedToken.count, fixtureToken.count)
      XCTAssertNotEqual(maskedToken, fixtureToken)
      let keyboard = app.keyboards.firstMatch
      let clearOfKeyboard = NSPredicate { _, _ in
        self.pairingErrorIsClearOfKeyboard() && error.isHittable && submit.isHittable
      }
      let keyboardResult = XCTWaiter.wait(for: [XCTNSPredicateExpectation(
        predicate: clearOfKeyboard, object: app)], timeout: 5)
      let keyboardProof = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      keyboardProof.name = orientation == .portrait
        ? "pairing-error-keyboard-portrait" : "pairing-error-keyboard-landscape"
      keyboardProof.lifetime = .keepAlways; add(keyboardProof)
      let keyboardFrame = keyboard.exists ? keyboard.frame : .zero
      let geometry = XCTAttachment(string: "token: \(token.frame)\nerror: \(error.frame)\nPair: \(submit.frame)\nkeyboard: \(keyboardFrame)")
      geometry.name = "pairing-error-geometry"; geometry.lifetime = .keepAlways; add(geometry)
      XCTAssertEqual(keyboardResult, .completed)
      app.terminate()
    }
  }

  /// Validation and Connect are apart from each other, the input and the keyboard.
  /// One snapshot holds every frame: on a hosted simulator a query for each of them
  /// can take longer than the wait around this check.
  private func pairingErrorIsClearOfKeyboard() -> Bool {
    guard let screen = try? app.snapshot(),
      let token = firstFrame(.secureTextField, "native-e2e.pair.token", in: screen),
      let error = firstFrame(.staticText, "native-e2e.pair.error", in: screen),
      let submit = firstFrame(.button, "native-e2e.pair.submit", in: screen) else { return false }
    let keyboard = firstFrame(.keyboard, nil, in: screen)?.intersection(screen.frame) ?? .null
    return error.minY - token.maxY >= 16
      && !submit.insetBy(dx: -16, dy: -16).intersects(error)
      && !submit.intersects(keyboard)
      && !error.intersects(keyboard)
  }

  private func firstFrame(
    _ type: XCUIElement.ElementType, _ identifier: String?, in element: any XCUIElementSnapshot
  ) -> CGRect? {
    if element.elementType == type, identifier == nil || element.identifier == identifier {
      return element.frame
    }
    for child in element.children {
      if let frame = firstFrame(type, identifier, in: child) { return frame }
    }
    return nil
  }
}
