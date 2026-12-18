import SwiftUI

/// Native presentation of the shared PWA usage meter semantics. The component
/// keeps labels and quota timing clear of the track while sharing one tone,
/// projection, and pace treatment across every iOS usage surface.
struct SettingsUsageWindowMeter: View {
  let window: SettingsUsageWindow

  @AppStorage(SettingsUsageDisplayPreferences.storageKey, store: .standard)
  private var storedDisplay = Data()
  @Environment(\.colorScheme) private var colorScheme

  private var displayMode: SettingsUsageDisplayMode {
    SettingsUsageDisplayPreferences.usageDisplayMode(in: storedDisplay)
  }

  var body: some View {
    TimelineView(.periodic(from: .now, by: 60)) { timeline in
      meter(now: timeline.date)
    }
  }

  private func meter(now: Date) -> some View {
    let mode = displayMode
    let projection = SettingsUsagePresentation.projection(for: window, now: now)
    let pace = SettingsUsagePresentation.pace(for: window, now: now, displayMode: mode)
    let reset = SettingsUsagePresentation.resetCountdown(window.resetsAt, now: now)
    let secondary = SettingsUsagePresentation.windowSecondaryValue(window, displayMode: mode)
    let details = [reset, secondary].compactMap { $0 }.joined(separator: " · ")

    return VStack(alignment: .leading, spacing: 4) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Text(window.label)
          .foregroundStyle(.secondary)
          .lineLimit(1)
        Spacer(minLength: 0)
        HStack(spacing: 0) {
          if !details.isEmpty {
            Text("\(details) · ")
              .foregroundStyle(.secondary)
          }
          Text(SettingsUsagePresentation.windowValue(window, displayMode: mode))
            .foregroundStyle(.primary)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .monospacedDigit()
      }
      .font(.footnote)

      SettingsUsageBarTrack(
        usedPercent: window.usedPercent,
        projection: projection,
        displayMode: mode
      )

      if let pace {
        HStack(spacing: 6) {
          Circle()
            .fill(pace.tone.color(in: colorScheme))
            .frame(width: 4, height: 4)
          Text(pace.text)
            .lineLimit(1)
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
      }
    }
    .accessibilityElement(children: .combine)
  }
}

private struct SettingsUsageBarTrack: View {
  let usedPercent: Double
  let projection: SettingsUsageProjection?
  let displayMode: SettingsUsageDisplayMode

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodePalette) private var palette

  var body: some View {
    GeometryReader { geometry in
      let finite = usedPercent.isFinite
      let remainingMode = displayMode == .remaining
      let used = SettingsUsagePresentation.displayPercent(for: usedPercent, mode: .used) / 100
      let remaining = SettingsUsagePresentation.displayPercent(for: usedPercent, mode: .remaining) / 100
      let exhausted = finite && remainingMode && remaining <= 0
      let projected =
        finite ? min(max(projection?.projectedPercent ?? usedPercent, 0), 100) / 100 : used
      let projectedRemaining = max(0, 1 - projected)
      let lastsToReset = projection?.lastsToReset == true
      let hasTrajectory = finite && projected - used > 0.005
      let splitRemaining = hasTrajectory && lastsToReset && projectedRemaining > 0.005
      let usedColor = SettingsUsagePresentation.tone(for: finite ? usedPercent : nil).color(in: colorScheme)
      let projectedTone = SettingsUsagePresentation.tone(for: projection?.projectedPercent)
      let projectedColor = projectedTone.color(in: colorScheme)
      let solidFraction = remainingMode ? (splitRemaining ? projectedRemaining : remaining) : used
      let showMarker = remainingMode ? splitRemaining : (hasTrajectory && lastsToReset && projected < 0.995)
      let markerFraction = remainingMode ? projectedRemaining : projected

      ZStack(alignment: .leading) {
        Capsule().fill(palette.border)
        if exhausted {
          Capsule().fill(Color.red.opacity(0.22))
        } else if finite {
          Rectangle()
            .fill(usedColor)
            .frame(width: geometry.size.width * solidFraction)
          if hasTrajectory {
            Rectangle()
              .fill(projectedColor.opacity(remainingMode ? 0.35 : 0.12))
              .frame(
                width: geometry.size.width
                  * (remainingMode
                    ? (splitRemaining ? max(0, remaining - projectedRemaining) : remaining)
                    : (projected - used))
              )
              .offset(
                x: geometry.size.width * (remainingMode ? (splitRemaining ? projectedRemaining : 0) : used)
              )
          }
          if showMarker {
            Rectangle()
              .fill(projectedColor.opacity(remainingMode ? 0.65 : 0.55))
              .frame(width: 1)
              .offset(x: geometry.size.width * markerFraction - 0.5)
          }
        }
      }
      .clipShape(Capsule())
    }
    .frame(height: 6)
    .accessibilityHidden(true)
  }
}

extension SettingsUsageTone {
  func color(in colorScheme: ColorScheme) -> Color {
    switch self {
    case .normal: colorScheme == .light ? .secondary : .primary
    case .warning: .orange
    case .danger: .red
    case .unknown: .secondary
    }
  }
}
