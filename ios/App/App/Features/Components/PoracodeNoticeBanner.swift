import SwiftUI

enum PoracodeNoticeTone {
  case neutral
  case warning
  case error

  var defaultSymbol: String {
    switch self {
    case .neutral: "info.circle"
    case .warning: "exclamationmark.triangle"
    case .error: "exclamationmark.circle"
    }
  }

  var iconColor: Color {
    switch self {
    case .neutral: .secondary
    case .warning: .orange
    case .error: .red
    }
  }
}

/// Unified floating or inline notice and mutation banner built on
/// `PoracodeStatusBubble`. Guarantees a 44x44pt dismiss hit region and uses
/// `.accessibilityElement(children: .contain)` so interactive actions remain
/// individually reachable to VoiceOver.
struct PoracodeNoticeBanner: View {
  let message: String
  var messageIdentifier: String? = nil
  var systemImage: String? = nil
  var tone: PoracodeNoticeTone = .neutral
  var actionTitle: String? = nil
  var actionIdentifier: String? = nil
  var action: (() -> Void)? = nil
  var dismissLabel: String = StateViewStrings.dismiss
  var onDismiss: (() -> Void)? = nil

  var body: some View {
    PoracodeStatusBubble {
      Image(systemName: systemImage ?? tone.defaultSymbol)
        .font(.subheadline)
        .foregroundStyle(tone.iconColor)
        .accessibilityHidden(true)

      Text(message)
        .font(.footnote)
        .foregroundStyle(.primary)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier(messageIdentifier ?? "")

      if let actionTitle, let action {
        Button(actionTitle, action: action)
          .font(.footnote.weight(.medium))
          .poracodeSurfaceButtonStyle()
          .controlSize(.small)
          .accessibilityIdentifier(actionIdentifier ?? "")
      }

      if let onDismiss {
        Button(action: onDismiss) {
          Image(systemName: "xmark")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .tint(.secondary)
        .accessibilityLabel(dismissLabel)
        .padding(.vertical, -9)
        .padding(.trailing, -10)
      }
    }
    .accessibilityElement(children: .contain)
  }
}
