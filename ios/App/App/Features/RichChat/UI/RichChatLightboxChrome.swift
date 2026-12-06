import SwiftUI
import UIKit

/// How visible and touchable the lightbox chrome is while the preview is dragged down to close.
struct RichChatLightboxChrome: Equatable {
  var opacity: Double = 1
  var isInteractive = true
}

private struct RichChatLightboxChromeKey: EnvironmentKey {
  static let defaultValue = RichChatLightboxChrome()
}

extension EnvironmentValues {
  var richChatLightboxChrome: RichChatLightboxChrome {
    get { self[RichChatLightboxChromeKey.self] }
    set { self[RichChatLightboxChromeKey.self] = newValue }
  }
}

/// Fades the navigation bar and the bottom bar of the enclosing navigation controller with the
/// lightbox chrome. SwiftUI opacity does not reach system toolbar buttons or the title, so the
/// swipe-down-to-close drag fades the bars themselves. Alpha changes no layout, so the pager never
/// moves under the drag.
///
/// Only the preview's own bars are touched: the navigation bar, the toolbar when the navigation
/// controller shows one, and whatever the system stacks above the navigation bar (the bottom bar
/// lives in its own floating container on recent iOS). Each bar's alpha and interaction state are
/// recorded before the first change and restored exactly when the drag is over or the preview
/// disappears, so a bar that was not fully opaque or interactive before comes back as it was.
struct RichChatLightboxBarFader: UIViewControllerRepresentable {
  let chrome: RichChatLightboxChrome

  func makeUIViewController(context: Context) -> Controller {
    Controller()
  }

  func updateUIViewController(_ controller: Controller, context: Context) {
    controller.update(chrome, animated: context.transaction.animation != nil)
  }

  final class Controller: UIViewController {
    private struct Saved {
      weak var view: UIView?
      let alpha: CGFloat
      let isInteractive: Bool
    }

    private var chrome = RichChatLightboxChrome()
    private var saved: [Saved] = []
    private var animator: UIViewPropertyAnimator?

    override func viewDidLoad() {
      super.viewDidLoad()
      view.isUserInteractionEnabled = false
      view.backgroundColor = .clear
    }

    override func viewDidAppear(_ animated: Bool) {
      super.viewDidAppear(animated)
      apply(animated: false)
    }

    /// The preview is gone, however it closed: leave every bar as it was found.
    override func viewDidDisappear(_ animated: Bool) {
      super.viewDidDisappear(animated)
      chrome = RichChatLightboxChrome()
      animator?.stopAnimation(true)
      animator = nil
      restoreOriginals()
    }

    func update(_ chrome: RichChatLightboxChrome, animated: Bool) {
      guard chrome != self.chrome else { return }
      self.chrome = chrome
      apply(animated: animated)
    }

    /// The preview's own bars, found through the navigation controller's navigation bar and toolbar
    /// and their position in its view: never by the name of a system class.
    func bars() -> [UIView] {
      guard let navigationController else { return [] }
      let navigationBar = navigationController.navigationBar
      var bars: [UIView] = [navigationBar]
      if !navigationController.isToolbarHidden, navigationController.toolbar.superview === navigationController.view {
        bars.append(navigationController.toolbar)
      }
      let siblings = navigationController.view.subviews
      if let index = siblings.firstIndex(of: navigationBar) {
        for sibling in siblings[(index + 1)...]
        where !view.isDescendant(of: sibling) && !bars.contains(sibling) {
          bars.append(sibling)
        }
      }
      return bars
    }

    private func apply(animated: Bool) {
      let isResting = chrome == RichChatLightboxChrome()
      // Nothing to record or restore until the chrome has moved off its resting state.
      guard !(isResting && saved.isEmpty) else { return }
      for bar in bars() where !saved.contains(where: { $0.view === bar }) {
        saved.append(Saved(view: bar, alpha: bar.alpha, isInteractive: bar.isUserInteractionEnabled))
      }
      saved.removeAll { $0.view == nil }
      let opacity = CGFloat(chrome.opacity)
      let isInteractive = chrome.isInteractive
      let targets = saved.compactMap { saved -> (view: UIView, alpha: CGFloat, isInteractive: Bool)? in
        guard let view = saved.view else { return nil }
        return (view, saved.alpha * opacity, saved.isInteractive && isInteractive)
      }
      let change = {
        for target in targets {
          target.view.alpha = target.alpha
          target.view.isUserInteractionEnabled = target.isInteractive
        }
      }
      if let animator {
        if animator.state == .active {
          animator.stopAnimation(false)
          animator.finishAnimation(at: .current)
        }
        self.animator = nil
      }
      guard animated, let first = targets.first else {
        change()
        forgetSavedIfResting()
        return
      }
      // Coming back eases out like the snap back; going away follows the close animation.
      let curve =
        first.alpha > first.view.alpha
        ? RichChatLightboxDismissMetrics.snapBackCurve : RichChatLightboxDismissMetrics.closeCurve
      let duration =
        first.alpha > first.view.alpha
        ? RichChatLightboxDismissMetrics.snapBackDuration : RichChatLightboxDismissMetrics.closeDuration
      let animator = UIViewPropertyAnimator(
        duration: duration,
        controlPoint1: CGPoint(x: curve.c0x, y: curve.c0y),
        controlPoint2: CGPoint(x: curve.c1x, y: curve.c1y),
        animations: change)
      animator.addCompletion { [weak self] _ in self?.forgetSavedIfResting() }
      self.animator = animator
      animator.startAnimation()
    }

    /// Back at rest the bars hold their original state again, so nothing stays recorded.
    private func forgetSavedIfResting() {
      guard chrome == RichChatLightboxChrome() else { return }
      saved.removeAll()
    }

    private func restoreOriginals() {
      for saved in saved {
        saved.view?.alpha = saved.alpha
        saved.view?.isUserInteractionEnabled = saved.isInteractive
      }
      saved.removeAll()
    }
  }
}
