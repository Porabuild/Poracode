import XCTest

extension NativeFamilyJourneyUITests {
  func assertCompactStatusGeometry() throws {
    let elapsed = app.descendants(matching: .any).matching(identifier: "native-e2e.turn-elapsed").firstMatch
    XCTAssertTrue(app.buttons["native-e2e.info-control.delegated-agents:workflow"].firstMatch.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["native-e2e.info-control.background-tasks"].firstMatch.waitForExistence(timeout: 5))
    XCTAssertTrue(elapsed.exists)
    // The timer changes width as it ticks and moves its neighbours. Read every
    // frame from one snapshot so all of them belong to the same moment.
    let measured = compactStatusFrames(in: try app.snapshot())
    XCTAssertEqual(measured.first?.identifier, "native-e2e.turn-elapsed")
    XCTAssertGreaterThanOrEqual(measured.count, 3)
    let frames = measured.map { element in
      ["id": element.identifier, "x": element.frame.minX, "y": element.frame.minY,
        "width": element.frame.width, "height": element.frame.height] as [String: Any]
    }
    if let data = try? JSONSerialization.data(withJSONObject: frames, options: [.prettyPrinted]) {
      let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
      attachment.name = "compact-status-scroll-control-frames"; attachment.lifetime = .keepAlways; add(attachment)
    }
    workflowProof("compact-status-long-content-accessibility")
    for (left, right) in overlappingStatusPairs(measured) {
      XCTFail("Status values must not overlap: \(left), \(right)")
    }
    for button in measured.dropFirst() {
      XCTAssertEqual(measured[0].frame.midY, button.frame.midY, accuracy: 4,
        "The live timer must align vertically with adjacent status controls.")
    }
  }

  private typealias StatusFrame = (identifier: String, frame: CGRect)

  /// The timer first, then the status buttons in tree order.
  private func compactStatusFrames(in root: any XCUIElementSnapshot) -> [StatusFrame] {
    var timer: [StatusFrame] = [], buttons: [StatusFrame] = []
    func visit(_ node: any XCUIElementSnapshot) {
      if node.identifier == "native-e2e.turn-elapsed", timer.isEmpty { timer.append((node.identifier, node.frame)) }
      if node.elementType == .button, node.identifier.hasPrefix("native-e2e.info-control.") { buttons.append((node.identifier, node.frame)) }
      node.children.forEach(visit)
    }
    visit(root)
    return timer + buttons
  }

  private func overlappingStatusPairs(_ measured: [StatusFrame]) -> [(String, String)] {
    var pairs: [(String, String)] = []
    for left in measured.indices {
      for right in measured.indices where right > left {
        let shared = measured[left].frame.intersection(measured[right].frame)
        if !shared.isNull, shared.width > 1, shared.height > 1 { pairs.append((measured[left].identifier, measured[right].identifier)) }
      }
    }
    return pairs
  }
}
