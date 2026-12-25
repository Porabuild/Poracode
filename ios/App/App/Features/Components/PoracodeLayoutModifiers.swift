import SwiftUI

extension View {
  /// Measure the space available without the software keyboard while leaving
  /// the foreground view free to avoid the keyboard in its normal layout.
  func poracodeObserveKeyboardUnobstructedSize(_ update: @escaping (CGSize) -> Void) -> some View {
    background {
      GeometryReader { proxy in
        Color.clear
          .onAppear { update(proxy.size) }
          .onChange(of: proxy.size) { _, size in update(size) }
      }
      .ignoresSafeArea(.keyboard, edges: .bottom)
    }
  }

  /// Applies `.navigationTitle` only when the view owns a navigation bar, so
  /// inspector-embedded panels never overwrite the enclosing thread title.
  @ViewBuilder
  func poracodeNavigationTitle(
    _ title: String,
    inline: Bool = true,
    suppressed: Bool
  ) -> some View {
    if suppressed {
      self
    } else if inline {
      navigationTitle(title).navigationBarTitleDisplayMode(.inline)
    } else {
      navigationTitle(title)
    }
  }

  /// Presents modal utility sheets as centered form cards on wide screens and
  /// adaptive sheets on compact viewports.
  @ViewBuilder
  func poracodeFormSheetSizing() -> some View {
    Group {
      if #available(iOS 18.0, *) { presentationSizing(.form) }
      else { self }
    }
    .tint(Color.primary)
    .environment(\.composerVoiceHost, nil)
  }

  /// Presents rich multi-column or browser/terminal workspace sheets using page
  /// sizing on wide screens so split navigation and sidebars have room.
  @ViewBuilder
  func poracodePageSheetSizing() -> some View {
    Group {
      if #available(iOS 18.0, *) { presentationSizing(.page) }
      else { self }
    }
    .tint(Color.primary)
    .environment(\.composerVoiceHost, nil)
  }

  /// Centers a stacked reading/dashboard measure on wide screens while keeping
  /// compact layouts edge-to-edge within their normal padding.
  func poracodeReadableWidth(_ maxWidth: CGFloat = 760) -> some View {
    frame(maxWidth: maxWidth)
      .frame(maxWidth: .infinity)
  }

  /// Centers grouped list/form cards to a readable measure on wide screens
  /// without clipping full-bleed scroll backgrounds or overriding default compact
  /// horizontal margins.
  func poracodeReadableListMargins(_ maxWidth: CGFloat = 760) -> some View {
    modifier(PoracodeReadableListMarginsModifier(maxWidth: maxWidth))
  }

  /// Observes whether the current device exposes a vertical system bar rail
  /// (iPhone Duo on iOS 27.1+). Remains compile-safe on Xcode 26.6 / SDK 26.5
  /// via `PoracodeVerticalBarReader`'s runtime trait lookup.
  func poracodeObserveVerticalBar(
    _ hasVerticalBar: Binding<Bool>,
    isEnabled: Bool = true
  ) -> some View {
    modifier(PoracodeVerticalBarObserver(hasVerticalBar: hasVerticalBar, isEnabled: isEnabled))
  }
}

struct PoracodeVerticalBarObserver: ViewModifier {
  @Binding var hasVerticalBar: Bool
  var isEnabled: Bool = true

  func body(content: Content) -> some View {
    content
      .background {
        if #available(iOS 27.1, *), isEnabled {
          PoracodeVerticalBarReader(hasVerticalBar: $hasVerticalBar)
            .allowsHitTesting(false)
        }
      }
      .onChange(of: isEnabled) { wasEnabled, nowEnabled in
        if wasEnabled && !nowEnabled && hasVerticalBar {
          hasVerticalBar = false
        }
      }
  }
}

private struct PoracodeReadableListMarginsModifier: ViewModifier {
  let maxWidth: CGFloat
  @State private var containerWidth: CGFloat = 0
  @State private var hasHorizontalSafeAreaInset = false

  func body(content: Content) -> some View {
    // A split view supplies a sidebar safe-area inset; overriding its margins
    // would let the list extend underneath that sidebar.
    let horizontalInset: CGFloat? =
      !hasHorizontalSafeAreaInset && containerWidth > maxWidth + 40
      ? floor((containerWidth - maxWidth) / 2)
      : nil
    content
      .contentMargins(.horizontal, horizontalInset, for: .scrollContent)
      .background {
        GeometryReader { proxy in
          Color.clear
            .onAppear {
              updateWidth(proxy.size.width)
              updateSafeArea(proxy.safeAreaInsets)
            }
            .onChange(of: proxy.size.width) { _, width in
              updateWidth(width)
            }
            .onChange(of: proxy.safeAreaInsets) { _, insets in
              updateSafeArea(insets)
            }
        }
      }
  }

  private func updateWidth(_ width: CGFloat) {
    guard abs(containerWidth - width) > 0.5 else { return }
    containerWidth = width
  }

  private func updateSafeArea(_ insets: EdgeInsets) {
    hasHorizontalSafeAreaInset = insets.leading > 0 || insets.trailing > 0
  }
}

private struct PoracodeCloseThreadDetailKey: EnvironmentKey {
  static let defaultValue: (@MainActor @Sendable () -> Void)? = nil
}

private struct PoracodeEmbeddedInInspectorKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  var poracodeCloseThreadDetail: (@MainActor @Sendable () -> Void)? {
    get { self[PoracodeCloseThreadDetailKey.self] }
    set { self[PoracodeCloseThreadDetailKey.self] = newValue }
  }

  var poracodeEmbeddedInInspector: Bool {
    get { self[PoracodeEmbeddedInInspectorKey.self] }
    set { self[PoracodeEmbeddedInInspectorKey.self] = newValue }
  }
}
