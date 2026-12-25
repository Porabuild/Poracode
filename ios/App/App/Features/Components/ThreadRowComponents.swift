import SwiftUI

/// Shared adaptive thread projection used by every native thread list. Its
/// information order mirrors the compact PWA row while retaining native text,
/// accessibility, and theme behavior.
struct PoracodeThreadRow: View {
  let thread: RemoteThread
  var projectName: String?
  var hostName: String?
  var hostIsOnline: Bool?
  var gitSummary: GitThreadSummary?
  var agentLabel: String?
  var hasDraft = false
  var showsRelativeTime = true
  var timeLabel: String?
  var isOpening = false
  var showsGitBranch = false
  var hasBackgroundActivity = false
  /// The host of `thread`, so the row can name the repositories it works in.
  var connectionID: ClientConnectionID?

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.repositorySession) private var repositorySession

  private var repositoryNames: ThreadRepositoryNames {
    ThreadRepositoryNames(session: repositorySession, connectionID: connectionID, thread: thread)
  }

  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      HomeProviderStatusIcon(
        kind: thread.agentKind,
        status: ThreadStatusPresentation.resolvedStatus(
          status: thread.status,
          attention: thread.attention,
          hasBackgroundActivity: hasBackgroundActivity
        ),
        isDone: thread.isDone,
        agentLabel: agentLabel
      )
      .frame(width: 16, height: 16)

      VStack(alignment: .leading, spacing: 3) {
        titleLine
        if showsMetadataLine {
          metadataLine
        }
      }
    }
    .padding(.vertical, 5)
    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityValue(ThreadLifecycleStrings.status(ThreadStatusPresentation.resolvedStatus(
      status: thread.status, attention: thread.attention, hasBackgroundActivity: hasBackgroundActivity),
      hasSessionRef: thread.sessionRef != nil))
    .task(id: repositoryNames.readID) { await repositoryNames.load() }
  }

  private var titleLine: some View {
    HStack(spacing: 6) {
      Text(thread.title)
        .font(.footnote.weight(.medium))
        .foregroundStyle(thread.isDone ? .secondary : .primary)
        .strikethrough(thread.isDone, color: .secondary)
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
        .multilineTextAlignment(.leading)
      if thread.isStarred {
        Image(systemName: "pin.fill")
          .font(.caption2)
          .foregroundStyle(.secondary)
          .accessibilityLabel(HomeStrings.starred)
      }
      if hasDraft {
        Circle()
          .fill(Color.primary)
          .frame(width: 5, height: 5)
          .accessibilityLabel(HomeStrings.unsentDraft)
      }
      if ThreadPresentationFilter.isTerminalPresentation(thread.presentationMode) {
        Image(systemName: "terminal")
          .font(.caption2)
          .foregroundStyle(.secondary)
          .accessibilityLabel(TerminalStrings.title)
      }
      Spacer(minLength: 8)
      if isOpening {
        ProgressView().controlSize(.mini)
      } else if let timestamp = timeLabel ?? (showsRelativeTime ? relativeTime : nil) {
        Text(timestamp)
          .font(.caption2.monospacedDigit())
          .foregroundStyle(timeLabel == nil ? .tertiary : .secondary)
          .lineLimit(1)
      }
    }
  }

  private var metadataLine: some View {
    ViewThatFits(in: .horizontal) {
      metadataContents(compactGit: false, showsGit: true)
        .fixedSize(horizontal: true, vertical: false)
      metadataContents(compactGit: true, showsGit: true)
        .fixedSize(horizontal: true, vertical: false)
      VStack(alignment: .leading, spacing: 2) {
        metadataContents(compactGit: true, showsGit: false)
        ThreadGitSummaryBadge(summary: gitSummary, showsBranch: showsGitBranch, compact: true)
      }
    }
    .font(.caption2)
    .foregroundStyle(.secondary)
    .lineLimit(1)
  }

  private func metadataContents(compactGit: Bool, showsGit: Bool) -> some View {
    HStack(alignment: .center, spacing: 6) {
      let names = repositoryNames.label
      if projectName == nil, let names { Text(names).lineLimit(1) }
      if let projectName {
        Text(names.map { "\(projectName) · \($0)" } ?? projectName)
          .lineLimit(1)
          .layoutPriority(1)
        if let hostName {
          PoracodeHostStatusGlyph(online: hostIsOnline)
            .accessibilityHidden(true)
          Text(HomeDeviceName.display(hostName))
            .lineLimit(1)
        }
      }
      Spacer(minLength: 4)
      if showsGit {
        ThreadGitSummaryBadge(
          summary: gitSummary, showsBranch: showsGitBranch, compact: compactGit
        )
      }
    }
  }

  private var showsMetadataLine: Bool {
    projectName != nil || gitSummary != nil || repositoryNames.label != nil
  }

  private var relativeTime: String? {
    PoracodeThreadRelativeDate.format(thread.updatedAt)
  }
}

struct HomeProviderIcon: View {
  @Environment(\.poracodePalette) private var palette
  let kind: String
  var agentLabel: String? = nil

  var body: some View {
    ZStack(alignment: .bottomTrailing) {
      if let assetName {
        Image(assetName)
          .resizable()
          .renderingMode(.template)
          .scaledToFit()
      } else {
        Text(fallbackInitial)
          .font(.system(size: 8, weight: .heavy, design: .rounded))
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .overlay {
            RoundedRectangle(cornerRadius: 3.5, style: .continuous)
              .stroke(lineWidth: 0.9)
          }
      }

      if let profileBadge {
        Text(profileBadge)
          .font(.system(size: 5, weight: .bold, design: .rounded))
          .frame(width: 8, height: 8)
          .background(palette.surface, in: Circle())
          .overlay(Circle().stroke(Color.secondary.opacity(0.35), lineWidth: 0.5))
          .offset(x: 2, y: 2)
      }
    }
  }

  private var normalizedKind: String {
    ProviderIconPresentation.normalizedKind(kind)
  }

  private var assetName: String? {
    ProviderIconPresentation.assetName(for: normalizedKind)
  }

  private var fallbackInitial: String {
    ProviderIconPresentation.providerInitial(agentLabel ?? kind)
  }

  private var profileBadge: String? {
    guard kind.lowercased().hasPrefix("claude-profile:") else { return nil }
    let profile = kind.split(separator: ":", maxSplits: 1).last.map(String.init) ?? ""
    return profile.first.map { String($0).uppercased() }
  }
}

enum ProviderIconPresentation {
  /// Generic provider glyph letter, matching the PWA/Android rule: the text
  /// after the last `:` (profile/kind suffix) then its first letter or digit.
  static func providerInitial(_ label: String) -> String {
    let name = label.components(separatedBy: ":").last ?? label
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let character = trimmed.first(where: { $0.isLetter || $0.isNumber }) else {
      return "•"
    }
    return String(character).uppercased()
  }

  static func normalizedKind(_ kind: String) -> String {
    let value = kind.lowercased()
    return value.hasPrefix("claude-profile:") ? "claude" : value
  }

  static func assetName(for kind: String) -> String? {
    let normalized = normalizedKind(kind)
    switch normalized.split(separator: ":", maxSplits: 1).first {
    case "cursor", "grok": return "ProviderGrok"
    default: break
    }
    return switch normalized {
    case "antigravity": "ProviderAntigravity"
    case "claude": "ProviderClaude"
    case "codex": "ProviderCodex"
    case "commandcode": "ProviderCommandCode"
    case "copilot": "ProviderCopilot"
    case "factory": "ProviderFactory"
    case "gemini": "ProviderGemini"
    case "kimi": "ProviderKimi"
    case "opencode": "ProviderOpenCode"
    case "qwen": "ProviderQwen"
    case "zai": "ProviderZai"
    default: nil
    }
  }
}

private struct HomeProviderStatusIcon: View {
  let kind: String
  let status: String
  let isDone: Bool
  var agentLabel: String? = nil

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if isDone {
      providerMark
        .foregroundStyle(.secondary)
        .opacity(0.4)
        .overlay {
          Image(systemName: "checkmark")
            .font(.system(size: 9, weight: .black))
            .foregroundStyle(.green)
        }
    } else if shouldAnimate, !reduceMotion {
      providerMark
        .foregroundStyle(statusTint)
        .phaseAnimator([false, true]) { content, highlighted in
          content
            .opacity(highlighted ? 1 : 0.62)
            .scaleEffect(highlighted ? 1.04 : 0.96)
            .shadow(color: statusTint.opacity(highlighted ? 0.5 : 0.18), radius: 3)
        } animation: { _ in
          .easeInOut(duration: 0.9)
        }
    } else {
      providerMark
        .foregroundStyle(statusTint)
        .opacity(isInactive ? 0.78 : 1)
        .shadow(color: statusTint.opacity(isInactive ? 0 : 0.28), radius: 3)
    }
  }

  private var providerMark: some View {
    HomeProviderIcon(kind: kind, agentLabel: agentLabel)
  }

  private var shouldAnimate: Bool {
    status == "working" || status == "launching" || status == "needs_approval"
      || status == "needs_reply" || status == "finished"
  }

  private var isInactive: Bool {
    status != "idle" && status != "error" && !shouldAnimate
  }

  private var statusTint: Color {
    switch status {
    case "working", "launching": .green
    case "error": .red
    case "needs_approval", "needs_reply": .orange
    case "finished": .indigo
    case "idle": .primary
    default: .secondary
    }
  }
}

struct PoracodeHostStatusGlyph: View {
  @Environment(\.poracodePalette) private var palette
  let online: Bool?
  var size: CGFloat = 10

  var body: some View {
    let badgeSize = max(4, (size * 0.4).rounded())
    let containerSize = size + max(2, (badgeSize * 0.5).rounded())
    ZStack(alignment: .topLeading) {
      Image("HomeServer")
        .resizable()
        .renderingMode(.template)
        .scaledToFit()
        .frame(width: size, height: size)
      if let online {
        Circle()
          .fill(online ? Color.green : Color.secondary)
          .frame(width: badgeSize, height: badgeSize)
          .overlay(Circle().stroke(palette.background, lineWidth: 0.75))
          .offset(x: containerSize - badgeSize, y: containerSize - badgeSize)
      }
    }
    .frame(width: containerSize, height: containerSize, alignment: .topLeading)
  }
}

@MainActor
enum PoracodeThreadRelativeDate {
  private static let fractional: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  private static let standard = ISO8601DateFormatter()
  private static let minute = formatter(unit: .minute)
  private static let hour = formatter(unit: .hour)
  private static let day = formatter(unit: .day)
  private static let year = formatter(unit: .year)

  static func parse(_ value: String) -> Date? {
    fractional.date(from: value) ?? standard.date(from: value)
  }

  static func format(_ value: String) -> String? {
    guard let date = parse(value) else { return nil }
    let seconds = max(60, abs(date.timeIntervalSinceNow))
    let formatter =
      seconds < 3_600
      ? minute
      : seconds < 86_400
        ? hour
        : seconds < 31_536_000
          ? day
          : year
    return formatter.string(from: seconds)
  }

  private static func formatter(unit: NSCalendar.Unit) -> DateComponentsFormatter {
    let formatter = DateComponentsFormatter()
    formatter.allowedUnits = unit
    formatter.maximumUnitCount = 1
    formatter.unitsStyle = .abbreviated
    return formatter
  }
}
