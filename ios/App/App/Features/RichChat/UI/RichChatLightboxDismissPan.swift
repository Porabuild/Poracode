import SwiftUI
import UIKit

/// The one-finger swipe-down-to-close pan every lightbox page installs, so a vertical drag closes the
/// preview from any page: an image at fit zoom, a spinner or the unavailable state.
///
/// The pan reports the raw translation in window space, so the page's own movement and scale never
/// feed back into it. While the page is at rest it makes the surrounding pager's pan (and a zoom
/// view's own pan) wait for it to fail; a horizontal pan fails it as soon as it begins, so paging is
/// unchanged.
@MainActor
final class RichChatLightboxDismissPan: NSObject, UIGestureRecognizerDelegate {
  /// Whether the page is at rest. A zoomed image is not, and keeps its own pan.
  private let isAtFit: () -> Bool
  private weak var hostView: UIView?
  private var isSelected = true
  private var onDrag: @MainActor (CGFloat) -> Void = { _ in }
  private var onDragEnd: @MainActor (CGFloat, CGFloat) -> Void = { _, _ in }

  private(set) lazy var recognizer: UIPanGestureRecognizer = {
    let pan = UIPanGestureRecognizer(target: self, action: #selector(handle(_:)))
    pan.maximumNumberOfTouches = 1
    pan.delegate = self
    return pan
  }()

  init(isAtFit: @escaping () -> Bool = { true }) {
    self.isAtFit = isAtFit
  }

  func install(on view: UIView) {
    hostView = view
    view.addGestureRecognizer(recognizer)
  }

  /// Only the selected page can be dragged down to close.
  func update(
    isSelected: Bool,
    onDrag: @escaping @MainActor (CGFloat) -> Void,
    onDragEnd: @escaping @MainActor (CGFloat, CGFloat) -> Void
  ) {
    self.isSelected = isSelected
    self.onDrag = onDrag
    self.onDragEnd = onDragEnd
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === recognizer else { return true }
    return isSelected
      && RichChatLightboxDismissMetrics.panBegins(
        isAtFit: isAtFit(),
        touchCount: recognizer.numberOfTouches,
        velocity: recognizer.velocity(in: nil),
        translation: recognizer.translation(in: nil)
      )
  }

  /// At rest, the pans of the scroll views around this page wait for the close drag to fail: the
  /// pager's, and a zoom view's own when this pan is installed on it.
  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    guard gestureRecognizer === recognizer, isSelected, isAtFit(), let hostView,
      let scrollView = otherGestureRecognizer.view as? UIScrollView,
      otherGestureRecognizer === scrollView.panGestureRecognizer
    else { return false }
    return hostView.isDescendant(of: scrollView)
  }

  @objc private func handle(_ recognizer: UIPanGestureRecognizer) {
    switch recognizer.state {
    case .began, .changed:
      onDrag(recognizer.translation(in: nil).y)
    case .ended:
      onDragEnd(recognizer.translation(in: nil).y, recognizer.velocity(in: nil).y)
    case .cancelled:
      // A cancelled drag never closes: it reports no movement, which settles back.
      onDragEnd(0, 0)
    default:
      break
    }
  }
}

/// Hosts the loading and unavailable states of a lightbox page, which have no zoom view, so the same
/// swipe-down-to-close pan works on them. The content stays interactive: a tap on Retry reaches its
/// button, and only a vertical drag starts the close.
struct RichChatLightboxDismissHost<Content: View>: UIViewRepresentable {
  let isSelected: Bool
  let onDismissDrag: @MainActor (CGFloat) -> Void
  let onDismissDragEnd: @MainActor (CGFloat, CGFloat) -> Void
  let content: Content

  init(
    isSelected: Bool,
    onDismissDrag: @escaping @MainActor (CGFloat) -> Void,
    onDismissDragEnd: @escaping @MainActor (CGFloat, CGFloat) -> Void,
    @ViewBuilder content: () -> Content
  ) {
    self.isSelected = isSelected
    self.onDismissDrag = onDismissDrag
    self.onDismissDragEnd = onDismissDragEnd
    self.content = content()
  }

  func makeCoordinator() -> RichChatLightboxDismissPan {
    RichChatLightboxDismissPan()
  }

  func makeUIView(context: Context) -> Container {
    let container = Container()
    container.setContent(content)
    context.coordinator.install(on: container)
    context.coordinator.update(
      isSelected: isSelected, onDrag: onDismissDrag, onDragEnd: onDismissDragEnd)
    return container
  }

  func updateUIView(_ container: Container, context: Context) {
    container.setContent(content)
    context.coordinator.update(
      isSelected: isSelected, onDrag: onDismissDrag, onDragEnd: onDismissDragEnd)
  }

  /// A transparent view that fills the page and hosts the SwiftUI content. The lightbox is an
  /// always-dark surface, so the content resolves in dark appearance whatever the system setting.
  final class Container: UIView {
    private var hosted: (UIView & UIContentView)?

    override init(frame: CGRect) {
      super.init(frame: frame)
      backgroundColor = .clear
      isAccessibilityElement = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func setContent<Body: View>(_ content: Body) {
      let configuration = UIHostingConfiguration {
        content.environment(\.colorScheme, .dark)
      }
      .margins(.all, 0)
      if let hosted {
        hosted.configuration = configuration
        return
      }
      let hosted = configuration.makeContentView()
      hosted.translatesAutoresizingMaskIntoConstraints = false
      hosted.backgroundColor = .clear
      addSubview(hosted)
      NSLayoutConstraint.activate([
        hosted.leadingAnchor.constraint(equalTo: leadingAnchor),
        hosted.trailingAnchor.constraint(equalTo: trailingAnchor),
        hosted.topAnchor.constraint(equalTo: topAnchor),
        hosted.bottomAnchor.constraint(equalTo: bottomAnchor),
      ])
      self.hosted = hosted
    }
  }
}
