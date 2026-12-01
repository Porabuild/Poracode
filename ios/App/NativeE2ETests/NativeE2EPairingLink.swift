import UIKit
import UniformTypeIdentifiers
import XCTest

@MainActor
enum NativeTextInput {
  /// An empty SwiftUI text field reports its placeholder as its value.
  static func valueExcludingPlaceholder(_ field: XCUIElement) -> String {
    let value = field.value as? String ?? ""
    return value == field.placeholderValue ? "" : value
  }

  /// Delete leftover text. A tap can drop the caret mid-text, and deleting
  /// backwards from there leaves the tail behind (a failed run held 138
  /// characters: the 81-character URL pasted in front of a 57-character
  /// remainder), so put the caret at the end and repeat until the field is
  /// empty. UTF-16 is conservative for the delete count; extra deletes in an
  /// empty field are no-ops.
  static func clearText(_ field: XCUIElement) {
    for _ in 0..<3 {
      let remaining = valueExcludingPlaceholder(field)
      if remaining.isEmpty { return }
      field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
      field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: remaining.utf16.count))
    }
  }
}

/// Enters a pairing URL into the onboarding "Other ways to connect" sheet.
///
/// Every native journey needs this, and the obvious flow is racy on a loaded
/// runner: a paste is four separate UI round-trips (tap the field, hold for the
/// edit menu, wait for `Paste`, tap it), and XCUITest measured ~54s between
/// publishing the pasteboard item and the synthesized tap on the CI runner that
/// failed dispatch 35863101272. A pasteboard item that expires sooner than that
/// turns the tap into a silent no-op: the field stays empty, `Connect` has
/// nothing to submit, the app makes no pairing request, and the journey only
/// surfaces the problem tens of seconds later as "never reached Home".
///
/// So the item outlives the slowest observed interaction, and the field's own
/// value is the gate — nothing is submitted until the URL is demonstrably in
/// the field.
@MainActor
enum PairingLinkEntry {
  enum Failure: Error, CustomStringConvertible {
    case fieldNeverAppeared
    case urlNotEntered(expected: String, actual: String, attempts: Int)

    var description: String {
      switch self {
      case .fieldNeverAppeared:
        return "The pairing-link field never appeared in the 'Other ways to connect' sheet."
      case let .urlNotEntered(expected, actual, attempts):
        return """
          The pairing link never landed in the field after \(attempts) paste attempt(s) \
          (\(actual.isEmpty ? "field is empty" : "field holds \(actual.count) characters"), \
          expected \(expected.count)).
          """
      }
    }
  }

  /// Comfortably longer than the slowest paste measured on a loaded runner (54s).
  /// The pasteboard is cleared when the entry attempt ends either way, so this
  /// only widens the window in which a one-time credential sits in the
  /// simulator's shared pasteboard — never the whole test run.
  private static let pasteboardLifetime: TimeInterval = 5 * 60
  private static let pasteAttempts = 3

  /// Wait for whichever comes first within one bound: on a loaded runner the
  /// confirmation can appear after a short fixed wait, and then nothing would
  /// ever confirm it.
  ///
  /// 20s is the measured bound, not a guess: on the loaded CI runner, Home
  /// appeared 2.6-12s after the Connect tap on every journey that actually
  /// entered a pairing link.
  @discardableResult
  static func waitForConfirmationOrHome(
    in app: XCUIApplication,
    confirm: XCUIElement,
    homeReady: XCUIElement,
    timeout: TimeInterval = 20,
    onConfirm: @MainActor () -> Void = {}
  ) -> Bool {
    func finishIfReady() -> Bool {
      if confirm.exists {
        onConfirm()
        confirm.tap()
        app.tap()
        return true
      }
      return homeReady.exists
    }
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if finishIfReady() { return true }
      _ = confirm.waitForExistence(timeout: 0.5)
    }
    // XCTest queries can outlast their requested timeout on a loaded runner.
    // Observe a state that appeared during the final query before failing.
    return finishIfReady()
  }

  /// Reveal the field, paste `pairingURL` into it, prove it landed, then submit.
  static func enter(
    _ pairingURL: URL,
    into app: XCUIApplication,
    revealTimeout: TimeInterval = 10
  ) throws {
    try populate(pairingURL, into: app, revealTimeout: revealTimeout)
    let submit = app.buttons["native-e2e.pair.submit"]
    XCTAssertTrue(submit.waitForExistence(timeout: 5))
    if !submit.isHittable {
      let form = app.scrollViews.containing(.button, identifier: "native-e2e.pair.submit").firstMatch
      for _ in 0..<3 where !submit.isHittable && form.exists { form.swipeUp() }
    }
    XCTAssertTrue(submit.isHittable, "Connect must remain visible after entering a pairing link")
    submit.tap()
  }

  static func populate(
    _ pairingURL: URL,
    into app: XCUIApplication,
    revealTimeout: TimeInterval = 10
  ) throws {
    let expected = pairingURL.absoluteString
    UIPasteboard.general.setItems(
      [[UTType.plainText.identifier: expected]],
      options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(pasteboardLifetime)],
    )
    defer { UIPasteboard.general.items = [] }

    let field = revealLinkField(in: app, timeout: revealTimeout)
    guard field.exists else { throw Failure.fieldNeverAppeared }

    var attempt = 0
    while fieldValue(field) != expected {
      guard attempt < pasteAttempts else { break }
      attempt += 1
      field.tap()
      // A late-landing earlier paste would otherwise be appended to, doubling
      // the URL; start every attempt from an empty field.
      NativeTextInput.clearText(field)
      field.press(forDuration: 1)
      let paste = app.menuItems["Paste"]
      if paste.waitForExistence(timeout: 5) {
        paste.tap()
      } else {
        field.tap()
      }
      // Paste dismisses its edit menu. Tapping an arbitrary navigation bar
      // here can hit the presenting Connections screen behind an add sheet.
    }
    let entered = fieldValue(field)
    guard entered == expected else {
      throw Failure.urlNotEntered(expected: expected, actual: entered, attempts: attempt)
    }
  }

  /// The pairing-link field lives inside the "Other ways to connect" sheet. It
  /// auto-expands when scanning is unavailable — always true on the Simulator —
  /// but expand explicitly so the journey never depends on that.
  @discardableResult
  static func revealLinkField(
    in app: XCUIApplication,
    timeout: TimeInterval = 10
  ) -> XCUIElement {
    let field = linkField(in: app)
    if field.waitForExistence(timeout: timeout) { return field }
    let expander = app.buttons["native-e2e.pair.manual"]
    if expander.waitForExistence(timeout: 5) {
      expander.tap()
      _ = field.waitForExistence(timeout: timeout)
    }
    return field
  }

  /// What the app is actually showing while a pairing is expected to complete,
  /// so a journey that stalls on this screen says why instead of guessing.
  static func pendingState(in app: XCUIApplication) -> String {
    let error = app.staticTexts.matching(
      NSPredicate(format: "label BEGINSWITH %@", "Error:")
    ).firstMatch
    if error.exists { return "pairing reported an error: \(error.label)" }
    let submit = app.buttons["native-e2e.pair.submit"]
    guard submit.exists else {
      return "the pairing screen is gone, but Home never appeared"
    }
    let characters = fieldValue(linkField(in: app)).count
    return """
      still on the pairing screen with \(characters) character(s) in the link field and \
      Connect \(submit.isEnabled ? "enabled, so no pairing request was made" : "disabled, so a pairing is in flight")
      """
  }

  private static func linkField(in app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(
      format: "identifier == %@ AND (elementType == %d OR elementType == %d)",
      "native-e2e.pairing-link", XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue
    )).firstMatch
  }

  private static func fieldValue(_ field: XCUIElement) -> String {
    NativeTextInput.valueExcludingPlaceholder(field).trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
