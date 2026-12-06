import SwiftUI

/// Left-to-right wrapping layout for chips and compact pairs. A subview that
/// does not fit moves to the next row, so no item disappears.
struct PoracodeWrappingLayout: Layout {
  let spacing: CGFloat
  let rowSpacing: CGFloat

  /// `rowSpacing` defaults to `spacing` so a uniform grid can omit it.
  init(spacing: CGFloat = 6, rowSpacing: CGFloat? = nil) {
    self.spacing = spacing
    self.rowSpacing = rowSpacing ?? spacing
  }

  func sizeThatFits(
    proposal: ProposedViewSize,
    subviews: Subviews,
    cache: inout ()
  ) -> CGSize {
    arranged(width: proposal.width ?? .infinity, subviews: subviews).size
  }

  func placeSubviews(
    in bounds: CGRect,
    proposal: ProposedViewSize,
    subviews: Subviews,
    cache: inout ()
  ) {
    let layout = arranged(width: bounds.width, subviews: subviews)
    for (index, origin) in layout.origins.enumerated() {
      subviews[index].place(
        at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y),
        proposal: .unspecified
      )
    }
  }

  private func arranged(width: CGFloat, subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
    var origins: [CGPoint] = []
    var x: CGFloat = 0
    var y: CGFloat = 0
    var rowHeight: CGFloat = 0
    var widest: CGFloat = 0
    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0, x + size.width > width {
        x = 0
        y += rowHeight + rowSpacing
        rowHeight = 0
      }
      origins.append(CGPoint(x: x, y: y))
      x += size.width
      widest = max(widest, x)
      x += spacing
      rowHeight = max(rowHeight, size.height)
    }
    return (CGSize(width: widest, height: y + rowHeight), origins)
  }
}
