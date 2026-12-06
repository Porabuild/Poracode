import CoreGraphics

/// Pure rules for the swipe-down-to-close gesture of the image lightbox. The numbers are shared
/// with the web and Android lightboxes so the three clients feel the same.
enum RichChatLightboxDismissMetrics {
  /// An upward drag moves the image a quarter as far, and never more than `maximumUpwardStretch`.
  static let upwardResistance: CGFloat = 0.25
  static let maximumUpwardStretch: CGFloat = 48
  /// Progress reaches 1 when the image has moved half the preview height.
  static let fullProgressHeightFraction: CGFloat = 0.5
  /// Releasing at or past this share of the preview height closes the lightbox.
  static let commitHeightFraction: CGFloat = 0.15
  /// A fast downward flick closes it from a shorter drag: at least this speed (points per second)...
  static let flickVelocity: CGFloat = 500
  /// ...once the image has moved at least this far (points).
  static let flickMinimumOffset: CGFloat = 24
  /// At full progress the image has shrunk by this share.
  static let maximumScaleReduction: CGFloat = 0.15
  /// At full progress the black backdrop has faded by this share.
  static let maximumBackdropFade = 0.7
  /// The chrome fades `chromeFadeRate` times faster than progress and is gone at a third of it.
  static let chromeFadeRate = 3.0
  /// Closing slides the image off the bottom and fades the backdrop over this long (seconds).
  static let closeDuration = 0.2
  /// Control points of the closing animation's timing curve.
  static let closeCurve = (c0x: 0.22, c0y: 0.61, c1x: 0.36, c1y: 1.0)
  /// Letting go short of closing snaps the image back over this long (seconds).
  static let snapBackDuration = 0.22
  /// Control points of the snap-back animation's timing curve.
  static let snapBackCurve = (c0x: 0.25, c0y: 1.0, c1x: 0.5, c1y: 1.0)

  /// Where the image sits for a drag of `rawTranslation` points: it follows a downward drag one to
  /// one and resists an upward one with a small stretch.
  static func offset(rawTranslation: CGFloat) -> CGFloat {
    rawTranslation >= 0
      ? rawTranslation
      : max(rawTranslation * upwardResistance, -maximumUpwardStretch)
  }

  /// How far the close has progressed, from 0 (at rest) to 1 (half the preview height down). Only a
  /// downward offset counts, and an unmeasured height reads as no progress.
  static func progress(offset: CGFloat, height: CGFloat) -> CGFloat {
    guard height > 0 else { return 0 }
    return min(max(offset / (fullProgressHeightFraction * height), 0), 1)
  }

  /// Scale of the image and opacity of the backdrop and of the chrome at `progress`.
  static func visuals(progress: CGFloat) -> (scale: CGFloat, backdropOpacity: Double, chromeOpacity: Double) {
    let p = Double(min(max(progress, 0), 1))
    return (
      scale: 1 - maximumScaleReduction * CGFloat(p),
      backdropOpacity: 1 - maximumBackdropFade * p,
      chromeOpacity: min(max(1 - chromeFadeRate * p, 0), 1)
    )
  }

  /// Whether letting go at `offset` closes the lightbox: far enough, or a fast downward flick from
  /// a shorter drag. `velocity` is the downward speed in points per second.
  static func shouldCommit(offset: CGFloat, velocity: CGFloat, height: CGFloat) -> Bool {
    if height > 0, offset >= commitHeightFraction * height { return true }
    return velocity >= flickVelocity && offset >= flickMinimumOffset
  }

  /// Whether a pan is vertical-dominant. The translation accumulated by the time the pan begins
  /// decides, because it reflects where the finger actually went; velocity at that instant can still
  /// point the other way after a change of direction near the touch slop, so it only decides while
  /// the translation is still zero in both axes.
  static func isVerticalDominant(velocity: CGPoint, translation: CGPoint) -> Bool {
    if translation != .zero { return abs(translation.y) > abs(translation.x) }
    return abs(velocity.y) > abs(velocity.x)
  }

  /// Whether a pan that is about to begin is the swipe-down-to-close drag: the page is at rest (an
  /// image at fit zoom, or a page with nothing to zoom), exactly one finger is down, and the pan is
  /// vertical-dominant. A horizontal pan is left to the pager.
  static func panBegins(
    isAtFit: Bool, touchCount: Int, velocity: CGPoint, translation: CGPoint
  ) -> Bool {
    isAtFit && touchCount == 1 && isVerticalDominant(velocity: velocity, translation: translation)
  }
}
