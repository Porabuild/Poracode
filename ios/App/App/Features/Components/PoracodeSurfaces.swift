import SwiftUI

/// Shared continuous geometry for native content, distinct from system control chrome.
enum PoracodeShapes {
  static var content: RoundedRectangle { RoundedRectangle(cornerRadius: 14, style: .continuous) }
}

/// A quiet, opaque-looking content grouping that stays legible over themed
/// surfaces. Glass is reserved for controls and navigation above the content.
private struct PoracodeContentCardBackground: ViewModifier {
  @Environment(\.colorSchemeContrast) private var contrast

  func body(content: Content) -> some View {
    content.background(
      Color.primary.opacity(contrast == .increased ? 0.12 : 0.06),
      in: PoracodeShapes.content
    )
  }
}

private struct PoracodeInputSurface<FieldShape: InsettableShape, Fill: ShapeStyle>: ViewModifier {
  let shape: FieldShape
  let fill: Fill
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.pixelLength) private var pixelLength

  func body(content: Content) -> some View {
    content.background(fill, in: shape)
      .overlay {
        shape.strokeBorder(
          Color.primary.opacity(contrast == .increased ? 0.24 : 0.035),
          lineWidth: contrast == .increased ? 1 : pixelLength
        )
        .allowsHitTesting(false)
      }
  }
}

/// The shared geometry for panel navigation and shortcut controls.
struct PoracodePanelControlStrip<Content: View>: View {
  @ViewBuilder let content: () -> Content

  var body: some View {
    HStack(spacing: 2) { content() }
      .padding(.horizontal, 6)
      .padding(.vertical, 3)
      .frame(maxWidth: .infinity)
      .poracodeGlassBackground(in: Capsule(), interactive: true)
  }
}

private struct PoracodeGlassBackground<BackgroundShape: Shape>: ViewModifier {
  let shape: BackgroundShape
  let interactive: Bool

  @ViewBuilder
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content.glassEffect(.regular.interactive(interactive), in: shape)
    } else {
      content.background(.ultraThinMaterial, in: shape)
    }
  }
}

private struct PoracodeDrawerRowSurfaceModifier: ViewModifier {
  @Environment(\.poracodePalette) private var palette

  func body(content: Content) -> some View {
    content.listRowBackground(palette.surface)
  }
}

private struct PoracodeGroupedListThemeModifier: ViewModifier {
  @Environment(\.poracodePalette) private var palette

  func body(content: Content) -> some View {
    content
      .listStyle(.insetGrouped)
      .scrollContentBackground(.hidden)
      .poracodeThemeBackground(palette.background)
      .tint(Color.primary)
  }
}

extension View {
  @ViewBuilder
  func poracodeContentCardBackground(enabled: Bool = true) -> some View {
    if enabled { modifier(PoracodeContentCardBackground()) }
    else { self }
  }

  func poracodeInputSurface(
    in shape: some InsettableShape = PoracodeShapes.content,
    fill: some ShapeStyle = Color.primary.opacity(0.06)
  ) -> some View {
    modifier(PoracodeInputSurface(shape: shape, fill: fill))
  }

  /// Apply Liquid Glass styling when available; fall back to standard materials.
  /// `interactive` opts the glass into the system's touch response on iOS 26.
  func poracodeGlassBackground(
    in shape: some Shape = RoundedRectangle(cornerRadius: 16, style: .continuous),
    interactive: Bool = false
  ) -> some View {
    modifier(PoracodeGlassBackground(shape: shape, interactive: interactive))
  }

  /// Applies the native grouped-list treatment used by compact drawers.
  /// SwiftUI owns the drawer surface and safe-area material.
  func poracodeDrawerListStyle() -> some View {
    listStyle(.insetGrouped)
      .contentMargins(.top, 0, for: .scrollContent)
      .contentMargins(.bottom, 16, for: .scrollContent)
  }

  /// Uses the app's neutral elevated surface for rows inside native drawers
  /// and themed grouped lists.
  func poracodeDrawerRowSurface() -> some View {
    modifier(PoracodeDrawerRowSurfaceModifier())
  }

  /// Applies themed `.insetGrouped` canvas styling across both `NavigationStack`
  /// destinations and `.sheet` presentations, preventing UIKit's default grouped
  /// background seam and system blue tint leaks inside sheets.
  func poracodeGroupedListTheme() -> some View {
    modifier(PoracodeGroupedListThemeModifier())
  }

  /// Uses the active theme's elevated card surface for sections or rows inside
  /// a `.poracodeGroupedListTheme()` list.
  func poracodeGroupedRowSurface() -> some View {
    modifier(PoracodeDrawerRowSurfaceModifier())
  }
}
