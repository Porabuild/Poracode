import UIKit
import XCTest

@testable import App

@MainActor
final class RichChatZoomableImageViewTests: XCTestCase {
  private let phoneBounds = CGSize(width: 390, height: 700)

  func testMaximumZoomScaleKeepsTheDefaultForImagesSmallerThanTheScreen() {
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(
        imagePixelSize: CGSize(width: 200, height: 100), boundsSize: phoneBounds),
      5
    )
  }

  func testMaximumZoomScaleReachesTheCeilingForHugeImages() {
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(
        imagePixelSize: CGSize(width: 8_192, height: 4_096), boundsSize: phoneBounds),
      32
    )
  }

  func testMaximumZoomScaleMatchesTheNativePixelFormulaForMidSizedImages() {
    let pixelSize = CGSize(width: 1_800, height: 1_200)
    let fittedWidth = min(phoneBounds.width, phoneBounds.height * pixelSize.width / pixelSize.height)
    let expected = pixelSize.width / fittedWidth * 2

    XCTAssertTrue((5...32).contains(expected))
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(
        imagePixelSize: pixelSize, boundsSize: phoneBounds),
      expected,
      accuracy: 1e-9
    )
  }

  func testMaximumZoomScaleFitsPortraitImagesByBoundsHeight() {
    let pixelSize = CGSize(width: 1_000, height: 4_000)
    let bounds = CGSize(width: 400, height: 400)
    // Height binds: the fitted width is 400 * 1000 / 4000 = 100 points.
    let expected = pixelSize.width / 100 * 2

    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(imagePixelSize: pixelSize, boundsSize: bounds),
      expected,
      accuracy: 1e-9
    )
  }

  func testMaximumZoomScaleFallsBackForNonPositiveInput() {
    let image = CGSize(width: 4_000, height: 3_000)
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(imagePixelSize: .zero, boundsSize: phoneBounds), 5)
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(
        imagePixelSize: CGSize(width: 100, height: 0), boundsSize: phoneBounds),
      5
    )
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(imagePixelSize: image, boundsSize: .zero), 5)
    XCTAssertEqual(
      RichChatZoomableImageView.maximumZoomScale(
        imagePixelSize: image, boundsSize: CGSize(width: -1, height: 700)),
      5
    )
  }

  func testPixelSizeIgnoresDisplayScaleAndAppliesOrientation() throws {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 3
    let image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 20), format: format).image {
      context in
      UIColor.red.setFill()
      context.fill(CGRect(x: 0, y: 0, width: 40, height: 20))
    }

    XCTAssertEqual(RichChatZoomableImageView.pixelSize(of: image), CGSize(width: 120, height: 60))

    let cgImage = try XCTUnwrap(image.cgImage)
    let rotated = UIImage(cgImage: cgImage, scale: 3, orientation: .right)
    XCTAssertEqual(RichChatZoomableImageView.pixelSize(of: rotated), CGSize(width: 60, height: 120))
  }

  func testZoomIsKeptWhenAHigherResolutionOfTheSamePictureArrives() {
    XCTAssertTrue(
      RichChatZoomableImageView.preservesZoom(
        from: CGSize(width: 1_600, height: 1_000), to: CGSize(width: 3_200, height: 2_000)))
    // Rounding while downsampling shifts the ratio by a fraction of a percent at most.
    XCTAssertTrue(
      RichChatZoomableImageView.preservesZoom(
        from: CGSize(width: 1_280, height: 800), to: CGSize(width: 4_031, height: 2_520)))
  }

  func testZoomResetsWhenTheReplacementHasADifferentAspectRatio() {
    XCTAssertFalse(
      RichChatZoomableImageView.preservesZoom(
        from: CGSize(width: 1_600, height: 1_000), to: CGSize(width: 1_000, height: 1_000)))
    XCTAssertFalse(
      RichChatZoomableImageView.preservesZoom(
        from: CGSize(width: 1_600, height: 1_000), to: CGSize(width: 1_600, height: 1_040)))
  }

  func testZoomResetsWhenEitherSizeIsUnknown() {
    XCTAssertFalse(
      RichChatZoomableImageView.preservesZoom(from: .zero, to: CGSize(width: 100, height: 100)))
    XCTAssertFalse(
      RichChatZoomableImageView.preservesZoom(from: CGSize(width: 100, height: 100), to: .zero))
  }

  func testHorizontalPansHandOffToThePagerOnlyAtTheEdgeTheyDragTowards() {
    // Zoomed content spans offsets 0...600 horizontally.
    func hands(offset: CGFloat, velocity: CGPoint) -> Bool {
      RichChatZoomableImageView.panHandsOffToPager(
        contentOffsetX: offset, minimumOffsetX: 0, maximumOffsetX: 600, velocity: velocity)
    }
    XCTAssertTrue(hands(offset: 0, velocity: CGPoint(x: 300, y: 10)), "left edge, dragging right")
    XCTAssertFalse(hands(offset: 0, velocity: CGPoint(x: -300, y: 10)), "left edge, dragging left")
    XCTAssertTrue(hands(offset: 600, velocity: CGPoint(x: -300, y: 10)), "right edge, dragging left")
    XCTAssertFalse(hands(offset: 600, velocity: CGPoint(x: 300, y: 10)), "right edge, dragging right")
    XCTAssertFalse(hands(offset: 250, velocity: CGPoint(x: 300, y: 10)), "mid-content pans the image")
    XCTAssertFalse(hands(offset: 0, velocity: CGPoint(x: 10, y: 300)), "vertical pans stay on the image")
  }

  func testEveryHorizontalPanHandsOffAtFitScale() {
    for velocityX: CGFloat in [-300, 300] {
      XCTAssertTrue(
        RichChatZoomableImageView.panHandsOffToPager(
          contentOffsetX: 0, minimumOffsetX: 0, maximumOffsetX: 0,
          velocity: CGPoint(x: velocityX, y: 5)))
    }
  }
}
