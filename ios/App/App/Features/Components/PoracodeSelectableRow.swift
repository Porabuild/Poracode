import SwiftUI

enum PoracodeSelectionIndicatorStyle {
  case trailingCheckmark
  case leadingCircle
}

/// Unified 44pt+ neutral selection row for single- and multi-select lists and
/// sheets. Always renders checkmarks and indicators with explicit neutral
/// foreground styles so modal sheets never inherit system blue tint.
struct PoracodeSelectableRow<Leading: View, Trailing: View>: View {
  private let title: String
  private let subtitle: String?
  private let isSelected: Bool
  private let indicatorStyle: PoracodeSelectionIndicatorStyle
  private let action: () -> Void
  private let leading: Leading
  private let trailing: Trailing

  init(
    title: String,
    subtitle: String? = nil,
    isSelected: Bool,
    indicatorStyle: PoracodeSelectionIndicatorStyle = .trailingCheckmark,
    action: @escaping () -> Void,
    @ViewBuilder leading: () -> Leading,
    @ViewBuilder trailing: () -> Trailing
  ) {
    self.title = title
    self.subtitle = subtitle
    self.isSelected = isSelected
    self.indicatorStyle = indicatorStyle
    self.action = action
    self.leading = leading()
    self.trailing = trailing()
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        if indicatorStyle == .leadingCircle {
          Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
            .font(.title3)
            .foregroundStyle(isSelected ? Color.primary : Color.poracodeSecondaryLabel)
            .accessibilityHidden(true)
        }

        leading

        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .foregroundStyle(.primary)
            .fixedSize(horizontal: false, vertical: true)
          if let subtitle, !subtitle.isEmpty {
            Text(subtitle)
              .font(.caption)
              .foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }

        Spacer(minLength: 8)

        trailing

        if indicatorStyle == .trailingCheckmark, isSelected {
          Image(systemName: "checkmark")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
            .accessibilityHidden(true)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }
}

extension PoracodeSelectableRow where Leading == EmptyView, Trailing == EmptyView {
  init(
    title: String,
    subtitle: String? = nil,
    isSelected: Bool,
    indicatorStyle: PoracodeSelectionIndicatorStyle = .trailingCheckmark,
    action: @escaping () -> Void
  ) {
    self.init(
      title: title,
      subtitle: subtitle,
      isSelected: isSelected,
      indicatorStyle: indicatorStyle,
      action: action,
      leading: { EmptyView() },
      trailing: { EmptyView() }
    )
  }
}

extension PoracodeSelectableRow where Trailing == EmptyView {
  init(
    title: String,
    subtitle: String? = nil,
    isSelected: Bool,
    indicatorStyle: PoracodeSelectionIndicatorStyle = .trailingCheckmark,
    action: @escaping () -> Void,
    @ViewBuilder leading: () -> Leading
  ) {
    self.init(
      title: title,
      subtitle: subtitle,
      isSelected: isSelected,
      indicatorStyle: indicatorStyle,
      action: action,
      leading: leading,
      trailing: { EmptyView() }
    )
  }
}
