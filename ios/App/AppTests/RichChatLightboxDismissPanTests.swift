import SwiftUI
import UIKit
import XCTest

@testable import App

/// The swipe-down-to-close pan every lightbox page installs: which recognizers must wait for it, and
/// that the host of loading and unavailable pages is a plain, transparent container.
@MainActor
final class RichChatLightboxDismissPanTests: XCTestCase {
  private final class Flag {
    var value: Bool
    init(_ value: Bool) { self.value = value }
  }

  /// A pager scroll view holding a page view that carries the dismiss pan.
  private func makePage(isAtFit: Flag = Flag(true)) -> (pager: UIScrollView, page: UIView, pan: RichChatLightboxDismissPan) {
    let pager = UIScrollView()
    let page = UIView()
    pager.addSubview(page)
    let pan = RichChatLightboxDismissPan(isAtFit: { isAtFit.value })
    pan.install(on: page)
    pan.update(isSelected: true, onDrag: { _ in }, onDragEnd: { _, _ in })
    return (pager, page, pan)
  }

  func testThePagersPanWaitsForTheDismissPanWhileThePageIsAtRest() {
    let (pager, _, pan) = makePage()
    XCTAssertTrue(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: pager.panGestureRecognizer))
  }

  func testAZoomViewsOwnPanWaitsWhenThePanIsInstalledOnIt() {
    let pager = UIScrollView()
    let zoom = UIScrollView()
    pager.addSubview(zoom)
    let pan = RichChatLightboxDismissPan()
    pan.install(on: zoom)
    pan.update(isSelected: true, onDrag: { _ in }, onDragEnd: { _, _ in })
    XCTAssertTrue(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: zoom.panGestureRecognizer))
    XCTAssertTrue(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: pager.panGestureRecognizer))
  }

  func testNothingWaitsOnceThePageIsZoomedOrNotSelected() {
    let fit = Flag(true)
    let (pager, _, pan) = makePage(isAtFit: fit)
    fit.value = false
    XCTAssertFalse(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: pager.panGestureRecognizer),
      "A zoomed image keeps its own pan and the edge handoff to the pager.")
    fit.value = true
    pan.update(isSelected: false, onDrag: { _ in }, onDragEnd: { _, _ in })
    XCTAssertFalse(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: pager.panGestureRecognizer))
  }

  func testOnlyThePansOfScrollViewsAroundThePageWait() {
    let (pager, _, pan) = makePage()
    let unrelated = UIScrollView()
    XCTAssertFalse(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: unrelated.panGestureRecognizer),
      "A scroll view that does not contain the page, like the thumbnail strip, never waits.")
    let sibling = UIScrollView()
    pager.addSubview(sibling)
    XCTAssertFalse(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: sibling.panGestureRecognizer))
    XCTAssertFalse(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: UITapGestureRecognizer()),
      "A tap, like the double tap to zoom, is not held back.")
    let looseScrollPan = UIPanGestureRecognizer()
    pager.addGestureRecognizer(looseScrollPan)
    XCTAssertFalse(
      pan.gestureRecognizer(pan.recognizer, shouldBeRequiredToFailBy: looseScrollPan),
      "Only a scroll view's own pan waits, not any pan on it.")
    XCTAssertFalse(
      pan.gestureRecognizer(UITapGestureRecognizer(), shouldBeRequiredToFailBy: pager.panGestureRecognizer),
      "The rule belongs to the dismiss pan alone.")
  }

  func testTheDismissPanLeavesEveryOtherRecognizerAloneAndNeedsAFingerToBegin() {
    let (_, _, pan) = makePage()
    XCTAssertTrue(pan.gestureRecognizerShouldBegin(UITapGestureRecognizer()))
    XCTAssertFalse(
      pan.gestureRecognizerShouldBegin(pan.recognizer), "No finger is down, so it cannot begin.")
    XCTAssertEqual(pan.recognizer.maximumNumberOfTouches, 1)
    XCTAssertTrue(pan.recognizer.delegate === pan)
  }

  func testTheHostForLoadingAndUnavailablePagesIsATransparentContainerHostingItsContent() {
    let container = RichChatLightboxDismissHost<Text>.Container()
    container.frame = CGRect(x: 0, y: 0, width: 300, height: 500)
    container.setContent(Text("Retry"))
    XCTAssertEqual(container.subviews.count, 1)
    XCTAssertEqual(container.backgroundColor, .clear)
    XCTAssertFalse(container.isAccessibilityElement)
    container.setContent(Text("Loading"))
    XCTAssertEqual(container.subviews.count, 1, "New content replaces the old inside the same host.")
    container.layoutIfNeeded()
    XCTAssertEqual(container.subviews[0].frame.size, container.bounds.size, "The content fills the page.")
  }
}
