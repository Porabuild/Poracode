import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Interactive horizontal resize grip positioned on the boundary between
/// split-view columns (sidebar / conversation / inspector). Tracks horizontal
/// drags smoothly, ticks light haptics as the width crosses the default
/// detent, and resets to the default width on double-tap.
struct PoracodePanelResizeHandle: View {
  enum Side {
    /// Handle at the trailing edge of a leading column (dragging right widens it).
    case trailingOfLeadingPanel
    /// Handle at the leading edge of a trailing column (dragging left widens it).
    case leadingOfTrailingPanel

    fileprivate var dragMultiplier: CGFloat {
      switch self {
      case .trailingOfLeadingPanel: 1
      case .leadingOfTrailingPanel: -1
      }
    }
  }

  let side: Side
  let label: String
  let currentWidth: CGFloat
  let defaultWidth: CGFloat
  let allowedRange: ClosedRange<CGFloat>
  var showsGuideWhileDragging = false
  let onLiveResize: (CGFloat) -> Void
  let onCommit: (CGFloat) -> Void
  let onReset: () -> Void

  @State private var dragStartWidth: CGFloat?
  @State private var previousLiveWidth: CGFloat?
  @State private var isHovering = false

  private var isDragging: Bool { dragStartWidth != nil }
  private var isActive: Bool { isDragging || isHovering }

  var body: some View {
    ZStack {
      if showsGuideWhileDragging && isDragging {
        Rectangle()
          .fill(Color.primary.opacity(0.10))
          .frame(width: 1)
          .frame(maxHeight: .infinity)
      }

      Group {
        if isActive {
          Capsule(style: .continuous)
            .fill(Color.primary.opacity(0.62))
            .frame(width: 3.5, height: 26)
            .padding(.horizontal, 3)
            .padding(.vertical, 6)
            .poracodeGlassBackground(in: Capsule(), interactive: true)
        } else {
          Capsule(style: .continuous)
            .fill(Color.secondary.opacity(0.28))
            .frame(width: 3.5, height: 22)
        }
      }
      .animation(.snappy(duration: 0.16), value: isActive)
    }
    .frame(width: 16)
    .frame(maxHeight: .infinity)
    .padding(.vertical, 56)
    .contentShape(Rectangle())
    .onHover { hovering in
      isHovering = hovering
    }
    .modifier(PoracodeColumnResizePointerModifier())
    .gesture(resizeGesture)
    .onTapGesture(count: 2) {
      triggerDetentHaptic()
      onReset()
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(label)
    .accessibilityValue("\(Int(round(currentWidth))) pt")
    .accessibilityAdjustableAction { direction in
      switch direction {
      case .increment:
        let next = clampWidth(currentWidth + 24)
        triggerDetentHaptic()
        onCommit(next)
      case .decrement:
        let next = clampWidth(currentWidth - 24)
        triggerDetentHaptic()
        onCommit(next)
      @unknown default:
        break
      }
    }
  }

  private var resizeGesture: some Gesture {
    DragGesture(minimumDistance: 6, coordinateSpace: .global)
      .onChanged { value in
        let start = dragStartWidth ?? currentWidth
        if dragStartWidth == nil {
          dragStartWidth = start
          previousLiveWidth = currentWidth
        }
        let proposed = clampWidth(start + value.translation.width * side.dragMultiplier)
        if let prev = previousLiveWidth,
          crossedDetent(from: prev, to: proposed, detent: defaultWidth)
        {
          triggerDetentHaptic()
        }
        previousLiveWidth = proposed
        onLiveResize(proposed)
      }
      .onEnded { value in
        let start = dragStartWidth ?? currentWidth
        let finalWidth = clampWidth(start + value.translation.width * side.dragMultiplier)
        dragStartWidth = nil
        previousLiveWidth = nil
        onCommit(finalWidth)
      }
  }

  private func clampWidth(_ raw: CGFloat) -> CGFloat {
    min(allowedRange.upperBound, max(allowedRange.lowerBound, round(raw)))
  }

  private func crossedDetent(from previous: CGFloat, to next: CGFloat, detent: CGFloat) -> Bool {
    guard allowedRange.contains(detent) else { return false }
    let tolerance: CGFloat = 1.5
    let wasNear = abs(previous - detent) <= tolerance
    let isNear = abs(next - detent) <= tolerance
    if !wasNear && isNear { return true }
    return (previous < detent - tolerance && next > detent + tolerance)
      || (previous > detent + tolerance && next < detent - tolerance)
  }

  private func triggerDetentHaptic() {
    #if canImport(UIKit)
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
    #endif
  }
}

private struct PoracodeColumnResizePointerModifier: ViewModifier {
  func body(content: Content) -> some View {
    #if os(macOS)
    if #available(macOS 15.0, *) {
      content.pointerStyle(.columnResize)
    } else {
      content
    }
    #elseif os(iOS)
    content.hoverEffect(.highlight)
    #else
    content
    #endif
  }
}
