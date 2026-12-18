import SwiftUI

enum PoracodeBottomActionPlacement {
  case leading
  case trailing
}

/// Keeps one page-level action in the phone's thumb-reachable lower corner.
/// The action supplies its own native control style, typically
/// `PoracodeCircleButton`, while this view owns consistent safe-area spacing.
struct PoracodeBottomActionDock<Content: View>: View {
  private let placement: PoracodeBottomActionPlacement
  private let content: Content

  init(
    placement: PoracodeBottomActionPlacement = .trailing,
    @ViewBuilder content: () -> Content
  ) {
    self.placement = placement
    self.content = content()
  }

  var body: some View {
    PoracodeGlassGroup(spacing: 8) {
      HStack(spacing: 0) {
        if placement == .trailing { Spacer(minLength: 0) }
        content
        if placement == .leading { Spacer(minLength: 0) }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
  }
}

/// Places a supporting action at the lower leading edge and the page's primary
/// action at the lower trailing edge. Both controls remain native and clear of
/// the home indicator.
struct PoracodeBottomActionBar<Leading: View, Trailing: View>: View {
  private let leading: Leading
  private let trailing: Trailing

  init(
    @ViewBuilder leading: () -> Leading,
    @ViewBuilder trailing: () -> Trailing
  ) {
    self.leading = leading()
    self.trailing = trailing()
  }

  var body: some View {
    PoracodeGlassGroup(spacing: 8) {
      HStack(spacing: 12) {
        leading
        Spacer(minLength: 0)
        trailing
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
  }
}

/// Keeps supporting, mode, and primary controls on one thumb-reachable row.
/// The fixed edge slots keep the center control visually centered even when
/// only one side has an action.
struct PoracodeBottomActionStrip<Leading: View, Center: View, Trailing: View>: View {
  private let leading: Leading
  private let center: Center
  private let trailing: Trailing

  init(
    @ViewBuilder leading: () -> Leading,
    @ViewBuilder center: () -> Center,
    @ViewBuilder trailing: () -> Trailing
  ) {
    self.leading = leading()
    self.center = center()
    self.trailing = trailing()
  }

  var body: some View {
    PoracodeGlassGroup(spacing: 8) { controls }
      .padding(.horizontal, 16)
      .padding(.vertical, 8)
  }

  private var controls: some View {
    HStack(spacing: 12) {
      leading.frame(width: 44, height: 44)
      Spacer(minLength: 0)
      center
      Spacer(minLength: 0)
      trailing.frame(width: 44, height: 44)
    }
  }
}

/// Aligns a single primary bottom-bar toolbar item (such as `+`) to the
/// trailing thumb-reachable edge on iOS 26+ via `ToolbarSpacer(.flexible)` and
/// earlier iOS via `Spacer()`.
struct PoracodeTrailingBottomBarItem<Content: View>: ToolbarContent {
  @ViewBuilder let content: () -> Content

  var body: some ToolbarContent {
    if #available(iOS 26.0, *) {
      ToolbarSpacer(.flexible, placement: .bottomBar)
      ToolbarItem(placement: .bottomBar) { content() }
    } else {
      ToolbarItemGroup(placement: .bottomBar) {
        Spacer(minLength: 0)
        content()
      }
    }
  }
}

struct PoracodeCircleButton<Label: View>: View {
  private let color: Color
  private let size: CGFloat
  private let onSurface: Bool
  private let action: () -> Void
  private let label: Label

  init(
    color: Color = .secondary,
    size: CGFloat = 30,
    onSurface: Bool = false,
    action: @escaping () -> Void,
    @ViewBuilder label: () -> Label
  ) {
    self.color = color
    self.size = size
    self.onSurface = onSurface
    self.action = action
    self.label = label()
  }

  var body: some View {
    Group {
      if onSurface {
        button.buttonStyle(.bordered)
      } else if #available(iOS 26.0, *) {
        button.buttonStyle(.glass)
      } else {
        button.buttonStyle(.bordered)
      }
    }
  }

  private var button: some View {
    Button(action: action) {
      label.frame(width: size, height: size).contentShape(Circle())
    }
    .buttonBorderShape(.circle)
    .foregroundStyle(color)
    .tint(color)
  }
}

/// Reusable thumb-reachable search field for bottom action strips. It avoids
/// coupling system search presentation to a page's navigation ownership.
struct PoracodeBottomSearchField: View {
  @Binding var text: String
  let prompt: String
  @FocusState private var isFocused: Bool

  var body: some View {
    TextField(prompt, text: $text)
      .textFieldStyle(.plain)
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .submitLabel(.search)
      .focused($isFocused)
      .padding(.horizontal, 16)
      .frame(height: 44)
      .poracodeInputSurface(in: Capsule(), fill: Material.regular)
      .onAppear { isFocused = true }
  }
}

struct PoracodeCircleMenu<Content: View, Label: View>: View {
  private let content: Content
  private let label: Label

  init(
    @ViewBuilder content: () -> Content,
    @ViewBuilder label: () -> Label
  ) {
    self.content = content()
    self.label = label()
  }

  var body: some View {
    Group {
      if #available(iOS 26.0, *) {
        menu.buttonStyle(.glass)
      } else {
        menu.buttonStyle(.bordered)
      }
    }
  }

  private var menu: some View {
    Menu { content } label: {
      label.frame(width: 30, height: 30).contentShape(Circle())
    }
    .buttonBorderShape(.circle)
    .foregroundStyle(.secondary)
    .tint(.secondary)
  }
}
