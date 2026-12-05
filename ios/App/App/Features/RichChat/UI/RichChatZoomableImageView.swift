import SwiftUI
import UIKit

struct RichChatZoomableImageView: UIViewRepresentable {
  let image: UIImage
  /// The selected pager page exposes the canvas accessibility identifier; a page that is no longer
  /// selected returns to fit scale so it never re-enters the pager still zoomed.
  let isSelected: Bool
  /// The swipe-down-to-close drag, while a vertical one-finger pan at fit zoom is in progress: the
  /// raw downward translation in points, measured in window space so the zoom view's own movement
  /// and scale never feed back into it.
  let onDismissDrag: @MainActor (CGFloat) -> Void
  /// The drag ended: the raw translation and the downward velocity (points per second). A cancelled
  /// drag reports `(0, 0)`, which never closes and snaps back.
  let onDismissDragEnd: @MainActor (CGFloat, CGFloat) -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator()
  }

  /// Highest zoom that still lets a pixel-dense image be inspected: twice the scale at which one
  /// image pixel spans one point, kept within 5...32. Non-positive input yields the default cap.
  static func maximumZoomScale(imagePixelSize: CGSize, boundsSize: CGSize) -> CGFloat {
    let fallback: CGFloat = 5
    guard
      imagePixelSize.width > 0, imagePixelSize.height > 0,
      boundsSize.width > 0, boundsSize.height > 0
    else { return fallback }
    let fittedWidthPoints = min(
      boundsSize.width, boundsSize.height * imagePixelSize.width / imagePixelSize.height)
    let nativeScale = imagePixelSize.width / fittedWidthPoints
    guard nativeScale.isFinite else { return fallback }
    return min(32, max(5, nativeScale * 2))
  }

  /// Whether an image of `newSize` can replace one of `oldSize` without resetting zoom: a higher
  /// resolution version of the same picture has an aspect ratio within 1% of the one it replaces.
  static func preservesZoom(from oldSize: CGSize, to newSize: CGSize) -> Bool {
    guard
      oldSize.width > 0, oldSize.height > 0,
      newSize.width > 0, newSize.height > 0
    else { return false }
    let oldRatio = oldSize.width / oldSize.height
    let newRatio = newSize.width / newSize.height
    return abs(newRatio - oldRatio) / oldRatio <= 0.01
  }

  /// Whether a horizontal pan that is about to begin belongs to the surrounding pager rather than
  /// the zoomed image: the content already sits at the edge the finger is dragging towards. At fit
  /// scale the content has no horizontal range, so every horizontal pan is handed off.
  static func panHandsOffToPager(
    contentOffsetX: CGFloat,
    minimumOffsetX: CGFloat,
    maximumOffsetX: CGFloat,
    velocity: CGPoint,
    tolerance: CGFloat = 1
  ) -> Bool {
    guard abs(velocity.x) > abs(velocity.y) else { return false }
    if velocity.x > 0 { return contentOffsetX <= minimumOffsetX + tolerance }
    if velocity.x < 0 { return contentOffsetX >= maximumOffsetX - tolerance }
    return false
  }

  /// Whether an image sits at fit zoom (within `tolerance` of the minimum), the only zoom at which a
  /// vertical drag closes the lightbox instead of panning the image.
  static func isAtFitZoom(
    zoomScale: CGFloat, minimumZoomScale: CGFloat, tolerance: CGFloat = 0.01
  ) -> Bool {
    zoomScale <= minimumZoomScale + tolerance
  }

  /// Pixel dimensions of `image` as displayed, independent of its display scale.
  static func pixelSize(of image: UIImage) -> CGSize {
    guard let cgImage = image.cgImage else {
      return CGSize(
        width: image.size.width * image.scale, height: image.size.height * image.scale)
    }
    let size = CGSize(width: cgImage.width, height: cgImage.height)
    switch image.imageOrientation {
    case .left, .leftMirrored, .right, .rightMirrored:
      return CGSize(width: size.height, height: size.width)
    default:
      return size
    }
  }

  func makeUIView(context: Context) -> UIScrollView {
    let scrollView = RichChatZoomScrollView()
    scrollView.accessibilityIdentifier = Self.canvasIdentifier(isSelected: isSelected)
    // Clear, so the lightbox canvas behind it can fade while the preview is dragged down to close.
    scrollView.backgroundColor = .clear
    scrollView.delegate = context.coordinator
    scrollView.minimumZoomScale = 1
    scrollView.maximumZoomScale = 5
    scrollView.imagePixelSize = Self.pixelSize(of: image)
    scrollView.bouncesZoom = true
    scrollView.showsHorizontalScrollIndicator = false
    scrollView.showsVerticalScrollIndicator = false

    let imageView = context.coordinator.imageView
    imageView.image = image
    imageView.contentMode = .scaleAspectFit
    imageView.isUserInteractionEnabled = true
    imageView.translatesAutoresizingMaskIntoConstraints = false
    imageView.accessibilityLabel = RichChatStrings.conversationImage
    scrollView.addSubview(imageView)
    NSLayoutConstraint.activate([
      imageView.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
      imageView.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
      imageView.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
      imageView.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
      imageView.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),
      imageView.heightAnchor.constraint(equalTo: scrollView.frameLayoutGuide.heightAnchor),
    ])

    let doubleTap = UITapGestureRecognizer(
      target: context.coordinator,
      action: #selector(Coordinator.toggleZoom(_:))
    )
    doubleTap.numberOfTapsRequired = 2
    scrollView.addGestureRecognizer(doubleTap)

    context.coordinator.dismissPan.install(on: scrollView)
    context.coordinator.scrollView = scrollView
    context.coordinator.update(from: self)
    return scrollView
  }

  func updateUIView(_ scrollView: UIScrollView, context: Context) {
    scrollView.accessibilityIdentifier = Self.canvasIdentifier(isSelected: isSelected)
    context.coordinator.update(from: self)
    let zoomView = scrollView as? RichChatZoomScrollView
    if context.coordinator.imageView.image !== image {
      let newPixelSize = Self.pixelSize(of: image)
      let keepsZoom = Self.preservesZoom(from: zoomView?.imagePixelSize ?? .zero, to: newPixelSize)
      context.coordinator.imageView.image = image
      // The image view is pinned to the frame, so swapping in a sharper version of the same picture
      // keeps the zoom scale and offset; only the maximum zoom follows the new pixel density.
      if !keepsZoom {
        scrollView.setZoomScale(scrollView.minimumZoomScale, animated: false)
      }
      zoomView?.imagePixelSize = newPixelSize
    }
    if !isSelected, scrollView.zoomScale > scrollView.minimumZoomScale {
      scrollView.setZoomScale(scrollView.minimumZoomScale, animated: false)
    }
  }

  private static func canvasIdentifier(isSelected: Bool) -> String? {
    isSelected ? "native-e2e.transcript-image.canvas" : nil
  }

  @MainActor
  final class Coordinator: NSObject, UIScrollViewDelegate {
    let imageView = UIImageView()
    weak var scrollView: UIScrollView?
    /// The swipe-down-to-close pan, shared with every other lightbox page. It applies at fit zoom
    /// only; a zoomed image keeps its own pan and the edge handoff to the pager.
    private(set) lazy var dismissPan = RichChatLightboxDismissPan { [weak self] in
      guard let scrollView = self?.scrollView else { return false }
      return RichChatZoomableImageView.isAtFitZoom(
        zoomScale: scrollView.zoomScale, minimumZoomScale: scrollView.minimumZoomScale)
    }

    func update(from view: RichChatZoomableImageView) {
      dismissPan.update(
        isSelected: view.isSelected, onDrag: view.onDismissDrag, onDragEnd: view.onDismissDragEnd)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
      imageView
    }

    @objc func toggleZoom(_ recognizer: UITapGestureRecognizer) {
      guard let scrollView else { return }
      if scrollView.zoomScale > scrollView.minimumZoomScale {
        scrollView.setZoomScale(scrollView.minimumZoomScale, animated: true)
        return
      }
      let location = recognizer.location(in: imageView)
      let targetScale = min(2.5, scrollView.maximumZoomScale)
      let size = CGSize(
        width: scrollView.bounds.width / targetScale,
        height: scrollView.bounds.height / targetScale
      )
      scrollView.zoom(
        to: CGRect(
          x: location.x - size.width / 2,
          y: location.y - size.height / 2,
          width: size.width,
          height: size.height
        ),
        animated: true
      )
    }
  }
}

/// Keeps `maximumZoomScale` matched to the displayed image's pixel density and the current bounds,
/// and hands horizontal pans that start at a content edge to the enclosing pager.
private final class RichChatZoomScrollView: UIScrollView {
  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if gestureRecognizer === panGestureRecognizer,
      RichChatZoomableImageView.panHandsOffToPager(
        contentOffsetX: contentOffset.x,
        minimumOffsetX: -adjustedContentInset.left,
        maximumOffsetX: contentSize.width - bounds.width + adjustedContentInset.right,
        velocity: panGestureRecognizer.velocity(in: self)
      )
    {
      return false
    }
    return super.gestureRecognizerShouldBegin(gestureRecognizer)
  }

  var imagePixelSize: CGSize = .zero {
    didSet {
      guard imagePixelSize != oldValue else { return }
      refreshMaximumZoomScale()
    }
  }
  private var lastBoundsSize: CGSize = .zero

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.size != lastBoundsSize else { return }
    lastBoundsSize = bounds.size
    refreshMaximumZoomScale()
  }

  private func refreshMaximumZoomScale() {
    let target = RichChatZoomableImageView.maximumZoomScale(
      imagePixelSize: imagePixelSize, boundsSize: bounds.size)
    guard maximumZoomScale != target else { return }
    maximumZoomScale = target
    if zoomScale > target {
      setZoomScale(target, animated: false)
    }
  }
}
