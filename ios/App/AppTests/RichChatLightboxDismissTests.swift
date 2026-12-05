import CoreGraphics
import XCTest

@testable import App

final class RichChatLightboxDismissTests: XCTestCase {
  private typealias Metrics = RichChatLightboxDismissMetrics
  private let height: CGFloat = 800

  // MARK: offset

  func testDownwardDragFollowsTheFingerOneToOne() {
    XCTAssertEqual(Metrics.offset(rawTranslation: 0), 0)
    XCTAssertEqual(Metrics.offset(rawTranslation: 1), 1)
    XCTAssertEqual(Metrics.offset(rawTranslation: 321), 321)
  }

  func testUpwardDragResistsToAQuarterAndStretchesNoFurtherThanFortyEight() {
    XCTAssertEqual(Metrics.offset(rawTranslation: -4), -1, accuracy: 1e-9)
    XCTAssertEqual(Metrics.offset(rawTranslation: -100), -25, accuracy: 1e-9)
    // The stretch cap is reached at a raw translation of -192 and holds beyond it.
    XCTAssertEqual(Metrics.offset(rawTranslation: -192), -48, accuracy: 1e-9)
    XCTAssertEqual(Metrics.offset(rawTranslation: -193), -48)
    XCTAssertEqual(Metrics.offset(rawTranslation: -1_000), -48)
  }

  // MARK: progress

  func testProgressIsZeroAtRestAndForAnyUpwardOffset() {
    XCTAssertEqual(Metrics.progress(offset: 0, height: height), 0)
    XCTAssertEqual(Metrics.progress(offset: -48, height: height), 0)
  }

  func testProgressReachesOneAtHalfTheHeightAndStaysThere() {
    XCTAssertEqual(Metrics.progress(offset: 100, height: height), 0.25, accuracy: 1e-9)
    XCTAssertEqual(Metrics.progress(offset: 200, height: height), 0.5, accuracy: 1e-9)
    XCTAssertEqual(Metrics.progress(offset: 400, height: height), 1, accuracy: 1e-9)
    XCTAssertEqual(Metrics.progress(offset: 4_000, height: height), 1)
  }

  func testProgressIsZeroUntilTheHeightIsMeasured() {
    XCTAssertEqual(Metrics.progress(offset: 300, height: 0), 0)
    XCTAssertEqual(Metrics.progress(offset: 300, height: -10), 0)
  }

  // MARK: visuals

  func testVisualsAtRestChangeNothing() {
    let visuals = Metrics.visuals(progress: 0)
    XCTAssertEqual(visuals.scale, 1)
    XCTAssertEqual(visuals.backdropOpacity, 1)
    XCTAssertEqual(visuals.chromeOpacity, 1)
  }

  func testVisualsHalfwayShrinkTheImageFadeTheBackdropAndHideTheChrome() {
    let visuals = Metrics.visuals(progress: 0.5)
    XCTAssertEqual(visuals.scale, 0.925, accuracy: 1e-9)
    XCTAssertEqual(visuals.backdropOpacity, 0.65, accuracy: 1e-9)
    XCTAssertEqual(visuals.chromeOpacity, 0, "The chrome is gone by a third of the way.")
  }

  func testVisualsAtFullProgressKeepAThirdOfTheBackdropAndShrinkTheImageByFifteenPercent() {
    let visuals = Metrics.visuals(progress: 1)
    XCTAssertEqual(visuals.scale, 0.85, accuracy: 1e-9)
    XCTAssertEqual(visuals.backdropOpacity, 0.3, accuracy: 1e-9)
    XCTAssertEqual(visuals.chromeOpacity, 0)
  }

  func testChromeFadesThreeTimesFasterThanProgressAndClamps() {
    XCTAssertEqual(Metrics.visuals(progress: 0.1).chromeOpacity, 0.7, accuracy: 1e-9)
    XCTAssertEqual(Metrics.visuals(progress: 1.0 / 3.0).chromeOpacity, 0, accuracy: 1e-9)
    XCTAssertEqual(Metrics.visuals(progress: 0.9).chromeOpacity, 0)
  }

  func testVisualsClampProgressOutsideZeroToOne() {
    let below = Metrics.visuals(progress: -0.5)
    XCTAssertEqual(below.scale, 1)
    XCTAssertEqual(below.backdropOpacity, 1)
    XCTAssertEqual(below.chromeOpacity, 1)
    let above = Metrics.visuals(progress: 2)
    XCTAssertEqual(above.scale, 0.85, accuracy: 1e-9)
    XCTAssertEqual(above.backdropOpacity, 0.3, accuracy: 1e-9)
    XCTAssertEqual(above.chromeOpacity, 0)
  }

  // MARK: shouldCommit

  func testReleaseCommitsAtExactlyFifteenPercentOfTheHeight() {
    let threshold = Metrics.commitHeightFraction * height
    XCTAssertTrue(Metrics.shouldCommit(offset: threshold, velocity: 0, height: height))
    XCTAssertTrue(Metrics.shouldCommit(offset: threshold + 0.5, velocity: 0, height: height))
    XCTAssertFalse(Metrics.shouldCommit(offset: threshold - 0.5, velocity: 0, height: height))
    XCTAssertTrue(Metrics.shouldCommit(offset: 150, velocity: 0, height: 1_000))
    XCTAssertFalse(Metrics.shouldCommit(offset: 149.9, velocity: 0, height: 1_000))
  }

  func testFastDownwardFlickCommitsFromAShortDrag() {
    XCTAssertFalse(Metrics.shouldCommit(offset: 23, velocity: 500, height: height))
    XCTAssertFalse(Metrics.shouldCommit(offset: 23.9, velocity: 5_000, height: height))
    XCTAssertTrue(Metrics.shouldCommit(offset: 24, velocity: 500, height: height))
    XCTAssertTrue(Metrics.shouldCommit(offset: 24, velocity: 4_000, height: height))
  }

  func testASlowShortDragNeverCommits() {
    XCTAssertFalse(Metrics.shouldCommit(offset: 24, velocity: 499.9, height: height))
    XCTAssertFalse(Metrics.shouldCommit(offset: 100, velocity: 0, height: height))
  }

  func testAnUpwardFlickNeverCommits() {
    XCTAssertFalse(Metrics.shouldCommit(offset: -48, velocity: -2_000, height: height))
    XCTAssertFalse(Metrics.shouldCommit(offset: 30, velocity: -2_000, height: height))
    XCTAssertFalse(Metrics.shouldCommit(offset: 0, velocity: 0, height: height))
  }

  func testAnUnmeasuredHeightNeverCommitsOnDistanceAloneButStillOnAFlick() {
    XCTAssertFalse(Metrics.shouldCommit(offset: 0, velocity: 0, height: 0))
    XCTAssertFalse(Metrics.shouldCommit(offset: 10, velocity: 0, height: 0))
    XCTAssertTrue(Metrics.shouldCommit(offset: 30, velocity: 800, height: 0))
  }

  // MARK: which pan begins

  func testAVerticalOneFingerPanAtFitZoomBeginsTheDismissDrag() {
    XCTAssertTrue(begins(translation: CGPoint(x: 1, y: 30)))
    XCTAssertTrue(begins(translation: CGPoint(x: -1, y: -30)), "An upward drag stretches.")
    XCTAssertTrue(begins(zoomScale: 1.01, translation: CGPoint(x: 0, y: 20)), "Within the zoom tolerance.")
  }

  func testAHorizontalOrTiedPanLeavesPagingToThePager() {
    XCTAssertFalse(begins(translation: CGPoint(x: 30, y: 1)))
    XCTAssertFalse(begins(translation: CGPoint(x: -30, y: -1)))
    XCTAssertFalse(begins(translation: CGPoint(x: 12, y: 12)), "A tie is not vertical-dominant.")
  }

  func testTheAccumulatedTranslationDecidesTheAxisNotTheVelocityAtThatInstant() {
    // A finger that changes direction near the touch slop: velocity points the other way.
    XCTAssertTrue(begins(velocity: CGPoint(x: 900, y: 100), translation: CGPoint(x: 5, y: 12)))
    XCTAssertFalse(begins(velocity: CGPoint(x: 100, y: 900), translation: CGPoint(x: 12, y: 5)))
  }

  func testVelocityDecidesOnlyWhileTheTranslationIsStillZero() {
    XCTAssertTrue(begins(velocity: CGPoint(x: 10, y: 300), translation: .zero))
    XCTAssertFalse(begins(velocity: CGPoint(x: 300, y: 10), translation: .zero))
    XCTAssertFalse(begins(velocity: CGPoint(x: 100, y: 100), translation: .zero))
    XCTAssertFalse(begins(velocity: .zero, translation: .zero))
    XCTAssertTrue(
      Metrics.isVerticalDominant(velocity: CGPoint(x: 0, y: 1), translation: .zero))
    XCTAssertFalse(
      Metrics.isVerticalDominant(velocity: CGPoint(x: 1, y: 0), translation: CGPoint(x: 0.5, y: 0)))
  }

  func testAZoomedImageNeverBeginsTheDismissDrag() {
    XCTAssertFalse(begins(zoomScale: 1.02, translation: CGPoint(x: 0, y: 50)))
    XCTAssertFalse(begins(zoomScale: 2.5, translation: CGPoint(x: 0, y: 50)))
  }

  func testOnlyASingleFingerBeginsTheDismissDrag() {
    XCTAssertFalse(begins(touchCount: 0, translation: CGPoint(x: 0, y: 50)))
    XCTAssertFalse(begins(touchCount: 2, translation: CGPoint(x: 0, y: 50)))
  }

  func testFitZoomAllowsAHundredthOfSlackAboveTheMinimum() {
    XCTAssertTrue(RichChatZoomableImageView.isAtFitZoom(zoomScale: 1, minimumZoomScale: 1))
    XCTAssertTrue(RichChatZoomableImageView.isAtFitZoom(zoomScale: 1.01, minimumZoomScale: 1))
    XCTAssertFalse(RichChatZoomableImageView.isAtFitZoom(zoomScale: 1.011, minimumZoomScale: 1))
    XCTAssertTrue(RichChatZoomableImageView.isAtFitZoom(zoomScale: 0.5, minimumZoomScale: 1))
  }

  func testAPageWithNothingToZoomAlwaysCountsAsAtFit() {
    XCTAssertTrue(
      Metrics.panBegins(
        isAtFit: true, touchCount: 1, velocity: .zero, translation: CGPoint(x: 3, y: 14)))
    XCTAssertFalse(
      Metrics.panBegins(
        isAtFit: true, touchCount: 1, velocity: CGPoint(x: 0, y: 900), translation: CGPoint(x: 14, y: 3)))
  }

  private func begins(
    zoomScale: CGFloat = 1,
    touchCount: Int = 1,
    velocity: CGPoint = .zero,
    translation: CGPoint
  ) -> Bool {
    Metrics.panBegins(
      isAtFit: RichChatZoomableImageView.isAtFitZoom(zoomScale: zoomScale, minimumZoomScale: 1),
      touchCount: touchCount,
      velocity: velocity,
      translation: translation
    )
  }
}
