import UIKit
import XCTest

@testable import App

final class RichChatLightboxNavigationTests: XCTestCase {
  func testMovingStopsAtBothEndsInsteadOfWrapping() {
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 0, offset: -1, count: 3), 0)
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 2, offset: 1, count: 3), 2)
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 1, offset: 1, count: 3), 2)
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 1, offset: -1, count: 3), 0)
  }

  func testMovingFarPastAnEndClampsToThatEnd() {
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 1, offset: 99, count: 3), 2)
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 1, offset: -99, count: 3), 0)
  }

  func testEmptyAndSingleImageGalleriesStayPut() {
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 0, offset: 1, count: 0), 0)
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 0, offset: 1, count: 1), 0)
    XCTAssertEqual(RichChatLightboxNavigation.target(from: 0, offset: -1, count: 1), 0)
  }

  func testPagesRunFromTheEarliestImageOnTheLeftToTheLatestOnTheRight() throws {
    // The thread gallery is collected newest first.
    let pages = RichChatLightboxNavigation.chronologicalPages(
      newestFirst: ["third", "second", "first"], extras: [String]())
    XCTAssertEqual(pages, ["first", "second", "third"])
    // Opening the latest image lands on the last page, so Previous steps back to earlier images.
    let latest = try XCTUnwrap(pages.firstIndex(of: "third"))
    XCTAssertFalse(RichChatLightboxNavigation.canMove(from: latest, offset: 1, count: pages.count))
    let previous = RichChatLightboxNavigation.target(from: latest, offset: -1, count: pages.count)
    XCTAssertEqual(pages[previous], "second")
    // An opened image missing from the gallery leads the pages.
    XCTAssertEqual(
      RichChatLightboxNavigation.chronologicalPages(newestFirst: ["second", "first"], extras: ["pending"]),
      ["pending", "first", "second"])
  }

  func testCanMoveIsFalseOnlyTowardsAnEnd() {
    XCTAssertFalse(RichChatLightboxNavigation.canMove(from: 0, offset: -1, count: 2))
    XCTAssertTrue(RichChatLightboxNavigation.canMove(from: 0, offset: 1, count: 2))
    XCTAssertTrue(RichChatLightboxNavigation.canMove(from: 1, offset: -1, count: 2))
    XCTAssertFalse(RichChatLightboxNavigation.canMove(from: 1, offset: 1, count: 2))
    XCTAssertFalse(RichChatLightboxNavigation.canMove(from: 0, offset: 1, count: 1))
  }

  func testOnlyTheSelectedPageLoadsItsOriginalAndEveryOtherPageLoadsItsCard() {
    let loads = (0..<6).map {
      RichChatLightboxNavigation.load(pageIndex: $0, selectedIndex: 3)
    }
    XCTAssertEqual(loads, [.card, .card, .card, .original, .card, .card])
    XCTAssertEqual(RichChatLightboxNavigation.load(pageIndex: 0, selectedIndex: 0), .original)
    XCTAssertEqual(RichChatLightboxNavigation.load(pageIndex: 1, selectedIndex: 0), .card)
  }

  func testTheSelectionMovingSwapsWhichPageLoadsTheOriginal() {
    XCTAssertEqual(RichChatLightboxNavigation.load(pageIndex: 2, selectedIndex: 2), .original)
    XCTAssertEqual(RichChatLightboxNavigation.load(pageIndex: 2, selectedIndex: 3), .card)
    XCTAssertEqual(RichChatLightboxNavigation.load(pageIndex: 3, selectedIndex: 3), .original)
  }

  func testPageLoadMapsToTheLoaderVariant() {
    XCTAssertNil(RichChatLightboxPageLoad.original.variant)
    XCTAssertEqual(RichChatLightboxPageLoad.card.variant, .card)
  }

  func testAfterASelectionChangeOnlyTheSelectedOriginalRemains() {
    let originals = ["a": "original-a", "b": "original-b", "c": "original-c"]
    XCTAssertEqual(
      RichChatLightboxNavigation.retainingSelected(originals, selectedID: "b"),
      ["b": "original-b"])
    XCTAssertEqual(
      RichChatLightboxNavigation.retainingSelected(originals, selectedID: "c"),
      ["c": "original-c"])
  }

  func testSelectingAPageWithoutAnOriginalYetDropsEveryStoredOriginal() {
    XCTAssertTrue(
      RichChatLightboxNavigation.retainingSelected(["a": "original-a"], selectedID: "b").isEmpty)
    XCTAssertTrue(
      RichChatLightboxNavigation.retainingSelected([String: String](), selectedID: "a").isEmpty)
  }

  // MARK: - Thumbnail strip metrics

  func testTheStripEndsPadByHalfTheViewportSoEveryTileCanReachTheCenter() {
    let metrics = RichChatLightboxThumbnailMetrics.self
    // Half the strip minus half a tile: the first and last tile can sit at the exact center.
    XCTAssertEqual(metrics.endInset(stripWidth: 390), 167)
    XCTAssertEqual(metrics.endInset(stripWidth: 768), 356)
    // A strip narrower than a tile plus the minimum insets never goes below the minimum.
    XCTAssertEqual(metrics.endInset(stripWidth: 60), metrics.minimumInset)
    XCTAssertEqual(metrics.endInset(stripWidth: 0), metrics.minimumInset)
  }

  func testEveryThumbnailIsASquareOfTheTileInPixelsWhateverTheCardShape() {
    let metrics = RichChatLightboxThumbnailMetrics.self
    XCTAssertEqual(metrics.thumbnailPixelSize(displayScale: 3), CGSize(width: 168, height: 168))
    XCTAssertEqual(metrics.thumbnailPixelSize(displayScale: 2), CGSize(width: 112, height: 112))
    // A scale below 1 is not a real display; the thumbnail never drops under one pixel per point.
    XCTAssertEqual(metrics.thumbnailPixelSize(displayScale: 0), CGSize(width: 56, height: 56))

    // Rendered, a 1280x80 panorama, a portrait and a square card all come out 168x168 pixels.
    for size in [CGSize(width: 1280, height: 80), CGSize(width: 80, height: 1280), CGSize(width: 500, height: 500)] {
      let thumbnail = metrics.renderThumbnail(solidImage(size: size), displayScale: 3)
      XCTAssertEqual(thumbnail.size, CGSize(width: 168, height: 168), "\(size)")
      XCTAssertEqual(thumbnail.scale, 1, "\(size)")
      XCTAssertEqual(thumbnail.cgImage?.width, 168, "\(size)")
      XCTAssertEqual(thumbnail.cgImage?.height, 168, "\(size)")
    }
  }

  func testThumbnailsAreDrawnAspectFillCenteredAndCropped() {
    let metrics = RichChatLightboxThumbnailMetrics.self
    // A 1280x80 panorama scales by 168/80 and loses the sides: 2688 wide, centered on 168.
    XCTAssertEqual(
      metrics.thumbnailDrawRect(imageSize: CGSize(width: 1280, height: 80), side: 168),
      CGRect(x: -1260, y: 0, width: 2688, height: 168))
    // A portrait loses the top and bottom.
    XCTAssertEqual(
      metrics.thumbnailDrawRect(imageSize: CGSize(width: 80, height: 1280), side: 168),
      CGRect(x: 0, y: -1260, width: 168, height: 2688))
    // A square fills the tile exactly, and a smaller card is enlarged to fill it.
    XCTAssertEqual(
      metrics.thumbnailDrawRect(imageSize: CGSize(width: 56, height: 56), side: 168),
      CGRect(x: 0, y: 0, width: 168, height: 168))
    // A degenerate size draws nothing worse than the tile square.
    XCTAssertEqual(
      metrics.thumbnailDrawRect(imageSize: .zero, side: 168), CGRect(x: 0, y: 0, width: 168, height: 168))
  }

  private func solidImage(size: CGSize) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
      UIColor.systemTeal.setFill()
      context.fill(CGRect(origin: .zero, size: size))
    }
  }

  // MARK: - Card and original merge

  func testTheCardShowsWhileTheOriginalLoadsAndTheOriginalThenReplacesIt() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    XCTAssertNil(images.shown)
    XCTAssertFalse(images.isUnavailable)

    images.cardResolved("card")
    XCTAssertEqual(images.shown, "card")
    XCTAssertFalse(images.hasOriginal)

    images.originalResolved("original")
    XCTAssertEqual(images.shown, "original")
    XCTAssertTrue(images.hasOriginal)
    XCTAssertFalse(images.showsFallbackNotice)
  }

  func testACardThatArrivesAfterTheOriginalIsIgnored() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.originalResolved("original")
    images.cardResolved("card")

    XCTAssertEqual(images.shown, "original")
    XCTAssertFalse(images.showsFallbackNotice)
    XCTAssertFalse(images.isUnavailable)
  }

  func testAFailedOriginalLeavesTheCardWithAFailureNotice() {
    var images = RichChatLightboxPageImages<String>(card: "card")
    images.beginSelectedLoad()
    images.originalResolved(nil)

    XCTAssertEqual(images.shown, "card")
    XCTAssertTrue(images.showsFallbackNotice)
    XCTAssertFalse(images.isUnavailable)
  }

  func testACardThatArrivesAfterTheOriginalFailedBecomesTheFallback() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.originalResolved(nil)
    // The card is still on its way: wait for it instead of giving up.
    XCTAssertNil(images.shown)
    XCTAssertFalse(images.isUnavailable)
    XCTAssertFalse(images.showsFallbackNotice)

    images.cardResolved("card")
    XCTAssertEqual(images.shown, "card")
    XCTAssertTrue(images.showsFallbackNotice)
    XCTAssertFalse(images.isUnavailable)
  }

  func testWhenBothFailThePageIsUnavailableInEitherOrder() {
    var originalFirst = RichChatLightboxPageImages<String>(card: nil)
    originalFirst.beginSelectedLoad()
    originalFirst.originalResolved(nil)
    originalFirst.cardResolved(nil)
    XCTAssertNil(originalFirst.shown)
    XCTAssertTrue(originalFirst.isUnavailable)
    XCTAssertFalse(originalFirst.showsFallbackNotice)

    var cardFirst = RichChatLightboxPageImages<String>(card: nil)
    cardFirst.beginSelectedLoad()
    cardFirst.cardResolved(nil)
    XCTAssertFalse(cardFirst.isUnavailable)
    cardFirst.originalResolved(nil)
    XCTAssertTrue(cardFirst.isUnavailable)
  }

  func testRetryClearsTheFailureAndAnOriginalThenWins() {
    var images = RichChatLightboxPageImages<String>(card: "card")
    images.beginSelectedLoad()
    images.originalResolved(nil)
    XCTAssertTrue(images.showsFallbackNotice)

    images.beginSelectedLoad()
    XCTAssertFalse(images.showsFallbackNotice)
    images.originalResolved("original")
    XCTAssertEqual(images.shown, "original")
  }

  func testAFailedCardIsLoadedAgainOnRetryAndTheSpinnerReturns() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.originalResolved(nil)
    images.cardResolved(nil)
    XCTAssertTrue(images.isUnavailable)

    images.beginSelectedLoad()
    XCTAssertFalse(images.isUnavailable)
    XCTAssertNil(images.shown)
  }

  func testLeavingTheSelectionReleasesTheOriginalAndDemotesToTheCard() {
    var images = RichChatLightboxPageImages<String>(card: "card")
    images.beginSelectedLoad()
    images.originalResolved("original")
    XCTAssertEqual(images.shown, "original")

    images.demote(cachedCard: nil)
    XCTAssertNil(images.original)
    XCTAssertEqual(images.shown, "card")
  }

  func testADemotedPageWithoutACardTakesTheCachedOneOrShowsNothing() {
    var withoutCard = RichChatLightboxPageImages<String>(card: nil)
    withoutCard.beginSelectedLoad()
    withoutCard.originalResolved("original")
    withoutCard.demote(cachedCard: "cached-card")
    XCTAssertNil(withoutCard.original)
    XCTAssertEqual(withoutCard.shown, "cached-card")

    var nothingCached = RichChatLightboxPageImages<String>(card: nil)
    nothingCached.beginSelectedLoad()
    nothingCached.originalResolved("original")
    nothingCached.demote(cachedCard: nil)
    XCTAssertNil(nothingCached.shown)
    XCTAssertFalse(nothingCached.isUnavailable)
  }

  func testAFailedCardOnANeighborPageIsUnavailableAndRetryReloadsOnlyTheCard() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    // A page that is not selected has no original load, so a card still on its way is not a failure.
    XCTAssertFalse(images.isUnavailable)
    images.beginCardLoad()
    XCTAssertFalse(images.isUnavailable)

    images.cardResolved(nil)
    XCTAssertNil(images.shown)
    XCTAssertTrue(images.isUnavailable)
    XCTAssertFalse(images.showsFallbackNotice)

    // Retry shows the spinner again, and a card that arrives clears the unavailable state.
    images.beginCardLoad()
    XCTAssertFalse(images.isUnavailable)
    images.cardResolved("card")
    XCTAssertEqual(images.shown, "card")
    XCTAssertFalse(images.isUnavailable)
  }

  func testASelectedPageWithAFailedCardKeepsWaitingForItsOriginal() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.cardResolved(nil)
    XCTAssertFalse(images.isUnavailable)

    images.originalResolved("original")
    XCTAssertEqual(images.shown, "original")
    XCTAssertFalse(images.isUnavailable)
  }

  func testRetryOnASelectedPageReloadsTheCardAndTheOriginal() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.cardResolved(nil)
    images.originalResolved(nil)
    XCTAssertTrue(images.isUnavailable)

    images.beginSelectedLoad()
    XCTAssertFalse(images.isUnavailable)
    XCTAssertNil(images.shown)
    images.cardResolved("card")
    images.originalResolved("original")
    XCTAssertEqual(images.shown, "original")
  }

  func testADemotedPageWhoseCardFailedEarlierIsNotLeftWaitingForAnOriginal() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.cardResolved(nil)
    // The selection moves on while the original is still loading.
    images.demote(cachedCard: nil)
    XCTAssertTrue(images.isUnavailable)
  }

  func testALateCardIsKeptSoALaterDemotionNeedsNoReload() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.originalResolved("original")
    images.cardResolved("card")
    images.demote(cachedCard: nil)
    XCTAssertEqual(images.shown, "card")
  }

  // MARK: - Demotion never keeps the original as the card

  func testACardThatFailedWhileTheOriginalLoadedLeavesADeselectedPageUnavailable() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginSelectedLoad()
    images.cardResolved(nil)
    images.originalResolved("original")
    XCTAssertEqual(images.shown, "original")

    // The selection moves on. The exact card lookup finds nothing (the card failed), so the page
    // keeps no image at all and offers Retry; it must not hold the original as its card.
    images.demote(cachedCard: nil)
    XCTAssertNil(images.original)
    XCTAssertNil(images.card)
    XCTAssertNil(images.shown)
    XCTAssertTrue(images.isUnavailable)
    XCTAssertFalse(images.showsFallbackNotice)

    // Retry loads only the card again, and a card that arrives shows in place of the failure.
    images.beginCardLoad()
    XCTAssertFalse(images.isUnavailable)
    images.cardResolved("card")
    XCTAssertEqual(images.shown, "card")
    XCTAssertNil(images.original)
  }

  @MainActor
  func testTheExactLookupNeverReturnsTheOriginalInPlaceOfAMissingCard() {
    let cache = RichChatDecodedImageCache.shared
    let source = RichImagePresentation.local(path: "/tmp/exact-lookup-\(UUID().uuidString).png")
    let original = UIImage()
    cache.store(original, for: source, variant: nil)

    // The tolerant lookup still lets the original stand in for a card (the transcript card uses it) ...
    XCTAssertTrue(cache.image(for: source, variant: .card) === original)
    // ... but the exact lookup used for card slots and demotion does not.
    XCTAssertNil(cache.exactImage(for: source, variant: .card))
    XCTAssertTrue(cache.exactImage(for: source, variant: nil) === original)

    let card = UIImage()
    cache.store(card, for: source, variant: .card)
    XCTAssertTrue(cache.exactImage(for: source, variant: .card) === card)
    XCTAssertTrue(cache.image(for: source, variant: .card) === card)
  }

  // MARK: - Strip refresh after a recovered card

  func testACardThatArrivesAfterAFailureReportsARecoveryOnlyOnce() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginCardLoad()
    XCTAssertFalse(images.cardResolved(nil))

    images.beginCardLoad()
    XCTAssertTrue(images.cardResolved("card"), "A retry that worked refreshes the strip.")
    XCTAssertFalse(images.cardResolved("card"), "Only the first card after a failure is a recovery.")
  }

  func testACardThatNeverFailedIsNotARecovery() {
    var images = RichChatLightboxPageImages<String>(card: nil)
    images.beginCardLoad()
    XCTAssertFalse(images.cardResolved("card"))
  }
}
