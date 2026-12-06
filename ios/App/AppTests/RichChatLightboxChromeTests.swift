import UIKit
import XCTest

@testable import App

/// `RichChatLightboxBarFader` fades only the preview's own bars and puts each back exactly as found.
@MainActor
final class RichChatLightboxChromeTests: XCTestCase {
  private struct Fixture {
    let navigation: UINavigationController
    let fader: RichChatLightboxBarFader.Controller
    /// Stacked above the navigation bar, like the system's floating bottom bar.
    let bottomBar: UIView
    /// Between the content and the navigation bar, never a bar.
    let unrelated: UIView
  }

  private func makeFixture() -> Fixture {
    let content = UIViewController()
    let navigation = UINavigationController(rootViewController: content)
    navigation.loadViewIfNeeded()
    let unrelated = UIView()
    unrelated.alpha = 0.5
    navigation.view.insertSubview(unrelated, belowSubview: navigation.navigationBar)
    let bottomBar = UIView()
    bottomBar.alpha = 0.75
    navigation.view.addSubview(bottomBar)
    let fader = RichChatLightboxBarFader.Controller()
    content.addChild(fader)
    content.view.addSubview(fader.view)
    fader.didMove(toParent: content)
    return Fixture(navigation: navigation, fader: fader, bottomBar: bottomBar, unrelated: unrelated)
  }

  private let hidden = RichChatLightboxChrome(opacity: 0, isInteractive: false)

  func testOnlyTheNavigationBarAndTheViewsStackedAboveItAreBars() {
    let fixture = makeFixture()
    let bars = fixture.fader.bars()
    XCTAssertTrue(bars.contains(fixture.navigation.navigationBar))
    XCTAssertTrue(bars.contains(fixture.bottomBar))
    XCTAssertFalse(bars.contains(fixture.unrelated))
    XCTAssertFalse(bars.contains { fixture.fader.view.isDescendant(of: $0) }, "The content is never a bar.")
  }

  func testFadingChangesOnlyTheBars() {
    let fixture = makeFixture()
    fixture.fader.update(hidden, animated: false)
    XCTAssertEqual(fixture.navigation.navigationBar.alpha, 0)
    XCTAssertFalse(fixture.navigation.navigationBar.isUserInteractionEnabled)
    XCTAssertEqual(fixture.bottomBar.alpha, 0)
    XCTAssertFalse(fixture.bottomBar.isUserInteractionEnabled)
    XCTAssertEqual(fixture.unrelated.alpha, 0.5)
    XCTAssertTrue(fixture.unrelated.isUserInteractionEnabled)
  }

  func testAPartialFadeScalesEachBarsOwnAlpha() {
    let fixture = makeFixture()
    fixture.fader.update(RichChatLightboxChrome(opacity: 0.5, isInteractive: false), animated: false)
    XCTAssertEqual(fixture.navigation.navigationBar.alpha, 0.5, accuracy: 1e-9)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.375, accuracy: 1e-9, "0.75 of the bar's own alpha, halved.")
  }

  func testBarsComeBackExactlyAsTheyWereFound() {
    let fixture = makeFixture()
    fixture.bottomBar.isUserInteractionEnabled = false
    fixture.fader.update(hidden, animated: false)
    fixture.fader.update(RichChatLightboxChrome(), animated: false)
    XCTAssertEqual(fixture.navigation.navigationBar.alpha, 1)
    XCTAssertTrue(fixture.navigation.navigationBar.isUserInteractionEnabled)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.75)
    XCTAssertFalse(
      fixture.bottomBar.isUserInteractionEnabled, "A bar that was not interactive stays that way.")
  }

  func testNothingIsRecordedAndNothingChangesAtRest() {
    let fixture = makeFixture()
    fixture.fader.update(RichChatLightboxChrome(), animated: false)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.75)
    // A bar changed by someone else while at rest is not clobbered by a later restore.
    fixture.bottomBar.alpha = 0.25
    fixture.fader.update(RichChatLightboxChrome(), animated: false)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.25)
  }

  func testTheOriginalsAreRecordedAgainForEachDrag() {
    let fixture = makeFixture()
    fixture.fader.update(hidden, animated: false)
    fixture.fader.update(RichChatLightboxChrome(), animated: false)
    fixture.bottomBar.alpha = 0.5
    fixture.fader.update(hidden, animated: false)
    fixture.fader.update(RichChatLightboxChrome(), animated: false)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.5, "The second drag restores what the second drag found.")
  }

  func testDisappearingRestoresTheBarsEvenFromAClosingDrag() {
    let fixture = makeFixture()
    fixture.fader.update(hidden, animated: false)
    fixture.fader.viewDidDisappear(false)
    XCTAssertEqual(fixture.navigation.navigationBar.alpha, 1)
    XCTAssertTrue(fixture.navigation.navigationBar.isUserInteractionEnabled)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.75)
    XCTAssertTrue(fixture.bottomBar.isUserInteractionEnabled)
  }

  func testAnAnimatedRestoreEndsOnTheOriginalState() {
    let fixture = makeFixture()
    fixture.fader.update(hidden, animated: false)
    fixture.fader.update(RichChatLightboxChrome(), animated: true)
    let done = expectation(description: "The restore animation finishes")
    DispatchQueue.main.asyncAfter(deadline: .now() + RichChatLightboxDismissMetrics.snapBackDuration + 0.3) {
      done.fulfill()
    }
    wait(for: [done], timeout: 3)
    XCTAssertEqual(fixture.navigation.navigationBar.alpha, 1, accuracy: 1e-6)
    XCTAssertEqual(fixture.bottomBar.alpha, 0.75, accuracy: 1e-6)
    XCTAssertTrue(fixture.bottomBar.isUserInteractionEnabled)
  }
}
