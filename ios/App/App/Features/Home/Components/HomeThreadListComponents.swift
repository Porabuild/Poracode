import SwiftUI

enum HomeProjectBadgeColor {
  static func tint(for projectID: String, enabled: Bool, colorScheme: ColorScheme) -> Color {
    guard enabled else { return .secondary }
    var hash: UInt64 = 5381
    for byte in projectID.utf8 {
      hash = ((hash << 5) &+ hash) &+ UInt64(byte)
    }
    let paletteHues: [Double] = [0.04, 0.11, 0.36, 0.49, 0.57, 0.72, 0.84, 0.93]
    let hue = paletteHues[Int(hash % UInt64(paletteHues.count))]
    return Color(
      hue: hue,
      saturation: colorScheme == .dark ? 0.56 : 0.62,
      brightness: colorScheme == .dark ? 0.84 : 0.64
    )
  }
}

struct HomeThreadGroupHeader<Icon: View>: View {
  let title: String
  let count: Int?
  let project: String
  let host: String
  let online: Bool
  let updatedAt: String
  let surface: Color
  let accessibilityLabel: String
  let toggle: () -> Void
  @ViewBuilder let icon: () -> Icon

  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    Button(action: toggle) {
      HStack(alignment: .center, spacing: HomeThreadRowMetrics.contentGap) {
        icon()
          .frame(
            width: HomeThreadRowMetrics.worktreeIconSize,
            height: HomeThreadRowMetrics.worktreeIconSize
          )
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text(title)
              .font(.caption.weight(.semibold))
              .lineLimit(1)
            if let count {
              Text("\(count)")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if let relativeTime = PoracodeThreadRelativeDate.format(updatedAt) {
              Text(relativeTime)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(timestampStyle)
                .lineLimit(1)
            }
          }
          projectLine
        }
      }
      .padding(.horizontal, HomeThreadRowMetrics.horizontalInset)
      .padding(.vertical, 6)
      .frame(minHeight: HomeThreadRowMetrics.rowHeight)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background(surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .accessibilityLabel(accessibilityLabel)
  }

  private var projectLine: some View {
    HStack(spacing: 4) {
      Text(project).lineLimit(1)
      PoracodeHostStatusGlyph(online: online)
        .accessibilityHidden(true)
      Text(HomeDeviceName.display(host)).lineLimit(1)
    }
    .font(.caption2)
    .foregroundStyle(metadataColor)
    .lineLimit(1)
  }

  private var metadataColor: Color {
    colorScheme == .dark ? .secondary : Color.primary.opacity(0.62)
  }

  private var timestampStyle: AnyShapeStyle {
    colorScheme == .dark
      ? AnyShapeStyle(.tertiary)
      : AnyShapeStyle(Color.primary.opacity(0.45))
  }
}

enum HomeThreadRowMetrics {
  static let rowHeight: CGFloat = 52
  static let horizontalInset: CGFloat = 10
  static let contentGap: CGFloat = 10
  static let worktreeIconSize: CGFloat = 12
  static let groupRailInset: CGFloat = 13
  static let groupRailHeaderGap: CGFloat = 5
  static let groupedRowInset: CGFloat = 19
}

struct HomeWorktreeRail: View {
  var body: some View {
    GeometryReader { geometry in
      Path { path in
        path.move(to: CGPoint(x: 0.5, y: HomeThreadRowMetrics.groupRailHeaderGap))
        path.addLine(to: CGPoint(x: 0.5, y: geometry.size.height))
      }
      .stroke(
        Color.secondary.opacity(0.28),
        style: StrokeStyle(lineWidth: 1, lineCap: .butt, dash: [3, 3])
      )
    }
  }
}

struct HomeThreadButtonStyle: ButtonStyle {
  let surface: Color
  var isSelected: Bool = false
  var selectedFill: Color? = nil

  @Environment(\.colorScheme) private var colorScheme

  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    let fill: Color =
      if configuration.isPressed {
        Color.primary.opacity(0.12)
      } else if isSelected {
        selectedFill ?? Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.085)
      } else {
        surface
      }
    configuration.label
      .background(fill, in: shape)
      .overlay {
        if isSelected {
          shape.stroke(
            Color.primary.opacity(colorScheme == .dark ? 0.22 : 0.14),
            lineWidth: 1
          )
        }
      }
      .scaleEffect(configuration.isPressed ? 0.992 : 1)
      .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }
}
