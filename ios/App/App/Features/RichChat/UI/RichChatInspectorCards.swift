import SwiftUI

struct RichChatDelegatedAgentsView: View {
  let agents: [RichDelegatedAgentPresentation]
  var embedded = false
  var defersWorkflowPresentation = false
  var watchController: RichChatDelegatedWatchController? = nil
  /// Compact rosters are sheets: starting a watch dismisses it so the chat is
  /// immediately visible. The expanded inspector stays open.
  var dismissOnWatch = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.workflowViewerContext) private var workflowContext
  @Environment(\.workflowViewerPresentation) private var workflowPresenter
  @Environment(\.toolPresentationCatalog) private var toolCatalog
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ForEach(agents) { agent in
        if agent.kind == .workflow, let context = workflowContext, let presenter = workflowPresenter,
          let input = context.input(itemID: agent.id, catalog: toolCatalog)
        {
          Button {
            if defersWorkflowPresentation {
              presenter.queue(context: context, input: input, catalog: toolCatalog)
              dismiss()
            } else { presenter.present(context: context, input: input, catalog: toolCatalog) }
          } label: {
            agentRow(agent).frame(minHeight: 44).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("native-e2e.workflow-roster-open.\(agent.id)")
        } else {
          agentRow(agent)
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .poracodeContentCardBackground(enabled: !embedded)
  }

  private func agentRow(_ agent: RichDelegatedAgentPresentation) -> some View {
    HStack(spacing: 9) {
      Image(systemName: icon(agent.kind))
        .foregroundStyle(.secondary)
        .symbolEffect(.pulse, options: .repeating, isActive: !reduceMotion)
        .frame(width: 18)
      VStack(alignment: .leading, spacing: 2) {
        Text(agent.title)
          .poracodeChatText(.metadata, weight: .semibold)
          .lineLimit(2)
        if agent.stepCount > 0 {
          Text(RichChatStrings.activityCount(agent.stepCount))
            .poracodeChatText(.metadata)
            .foregroundStyle(.secondary)
        }
      }
      Spacer(minLength: 4)
      if agent.kind != .workflow, let watchController {
        watchButton(agent, controller: watchController)
      }
      ProgressView().controlSize(.small).tint(.secondary)
    }
  }

  private func watchButton(
    _ agent: RichDelegatedAgentPresentation,
    controller: RichChatDelegatedWatchController
  ) -> some View {
    let watching = controller.isWatching(agent.id)
    return Button {
      controller.toggle(parentItemID: agent.id)
      if !watching, dismissOnWatch { dismiss() }
    } label: {
      Text(watching ? RichChatStrings.stopWatching : RichChatStrings.watchLive)
        .poracodeChatText(.metadata, weight: .semibold)
    }
    .poracodeSurfaceButtonStyle()
    .controlSize(.small)
    // Stop stays available while a subscribe/renew is pending or retrying.
    .disabled(!watching && (controller.isBusy(agent.id) || !controller.canStart))
    .accessibilityLabel(watching ? RichChatStrings.stopWatching : RichChatStrings.watchLive)
    .accessibilityIdentifier("native-e2e.delegated-watch.\(agent.id)")
  }

  private func icon(_ kind: RichDelegatedAgentKind) -> String {
    switch kind {
    case .subagent: "cpu"
    case .crossagent: "person.2"
    case .workflow: "point.3.connected.trianglepath.dotted"
    }
  }
}

struct RichChatAuthenticationRequiredView: View {
  let agentStatus: AgentStatusRecord
  let isRefreshing: Bool
  let refresh: () -> Void

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: "key.fill")
        .foregroundStyle(.orange)
        .font(.title3)
      VStack(alignment: .leading, spacing: 3) {
        Text(SettingsUIStrings.authenticationMissing)
          .poracodeChatText(.body, weight: .semibold)
        Text(agentStatus.label)
          .poracodeChatText(.metadata)
          .foregroundStyle(.secondary)
      }
      Spacer(minLength: 4)
      Button(action: refresh) {
        if isRefreshing {
          ProgressView().controlSize(.small)
        } else {
          Label(SettingsUIStrings.refresh, systemImage: "arrow.clockwise")
            .labelStyle(.iconOnly)
        }
      }
      .poracodeSurfaceButtonStyle()
      .controlSize(.small)
      .disabled(isRefreshing)
      .accessibilityLabel(SettingsUIStrings.refresh)
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(.orange.opacity(0.22), lineWidth: 1)
    }
  }
}

struct RichChatPlanView: View {
  let plan: RichPlanPresentation
  var embedded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !embedded {
        Label(RichChatStrings.plan, systemImage: "list.bullet.clipboard")
          .poracodeChatText(.body, weight: .semibold)
      }
      ForEach(plan.steps) { step in
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Image(systemName: icon(step.status))
            .font(.caption.weight(.semibold))
            .foregroundStyle(step.status == .inProgress ? Color.primary : .secondary)
            .symbolEffect(.pulse, isActive: step.status == .inProgress)
            .frame(width: 16)
          Text(step.text)
            .poracodeChatText(.metadata)
            .foregroundStyle(step.status == .completed ? .secondary : .primary)
            .strikethrough(step.status == .completed)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .poracodeContentCardBackground(enabled: !embedded)
  }

  private func icon(_ status: RichPlanStepStatus) -> String {
    switch status {
    case .pending: "circle"
    case .inProgress: "circle.dotted"
    case .completed: "checkmark.circle.fill"
    }
  }
}

struct RichChatErrorsView: View {
  let errors: [RichRuntimeErrorPresentation]

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Label(RichChatStrings.errors, systemImage: "exclamationmark.triangle.fill")
        .poracodeChatText(.body, weight: .semibold)
        .foregroundStyle(.red)
      ForEach(errors) { error in
        Text(error.message)
          .poracodeChatText(.metadata)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(.red.opacity(0.22), lineWidth: 1)
    }
  }
}

enum RichChatContextTone: Equatable, Sendable {
  case unknown
  case normal
  case warning
  case danger

  /// Mirrors Desktop's `resolveContextUsageTone`:
  /// `danger >= 90%`, `warning >= 60%` or `>= 300K` used tokens.
  static func resolve(percent: Int?, usedTokens: Int64?) -> Self {
    if let percent, percent >= 90 { return .danger }
    if (percent.map { $0 >= 60 } ?? false) || (usedTokens.map { $0 >= 300_000 } ?? false) {
      return .warning
    }
    return percent == nil ? .unknown : .normal
  }

  var color: Color {
    switch self {
    case .danger: .red
    case .warning: .orange
    case .normal: .primary
    case .unknown: .secondary
    }
  }
}

struct RichChatContextPresentation: Equatable, Sendable {
  let usedTokens: Int64?
  let maxTokens: Int64?
  let percent: Int?
  let tone: RichChatContextTone
  let breakdown: [RichContextBreakdownEntry]
  let hasReportedUsage: Bool

  init(usage: RichContextUsage?) {
    let used = usage?.usedTokens
    let limit = usage?.maxTokens.flatMap { $0 > 0 ? $0 : nil }
    let rawBreakdown = usage?.breakdown ?? []
    let computedPercent: Int? = if let used, let limit {
      min(100, max(0, Int((Double(used) / Double(limit) * 100).rounded())))
    } else {
      nil
    }
    self.usedTokens = used
    self.maxTokens = limit
    self.percent = computedPercent
    self.tone = RichChatContextTone.resolve(percent: computedPercent, usedTokens: used)
    self.breakdown = Self.displayBreakdown(for: rawBreakdown)
    self.hasReportedUsage = used != nil || !rawBreakdown.isEmpty
  }

  var usedLabel: String {
    usedTokens.map(Self.formatTokenCount) ?? AdvancedOperationsStrings.unknown
  }

  var maxLabel: String {
    maxTokens.map(Self.formatTokenCount) ?? AdvancedOperationsStrings.unknown
  }

  var collapsedAccessibilitySummary: String {
    if let percent {
      return "\(percent)%"
    }
    if let usedTokens {
      return SettingsUIStrings.tokenCount(Self.formatTokenCount(usedTokens))
    }
    return RichChatStrings.contextNotReported
  }

  /// Compact token count matching Desktop's `formatTokenCount.ts`.
  static func formatTokenCount(_ tokens: Int64) -> String {
    if tokens >= 1_000_000 {
      return formatUnit(Double(tokens) / 1_000_000, unit: "M")
    }
    if tokens >= 1_000 {
      return formatUnit(Double(tokens) / 1_000, unit: "K")
    }
    return String(tokens)
  }

  private static func formatUnit(_ value: Double, unit: String) -> String {
    let rounded = unit == "M" || value < 10
      ? (value * 10).rounded() / 10
      : value.rounded()
    if rounded.truncatingRemainder(dividingBy: 1) == 0 {
      return "\(Int64(rounded))\(unit)"
    }
    return String(format: "%.1f%@", rounded, unit)
  }

  /// Never duplicate the `used` token count in a redundant single `"Used"`
  /// breakdown row. Only render breakdown rows when the provider actually
  /// reported breakdown categories beyond a single total `"used"` entry.
  static func displayBreakdown(
    for breakdown: [RichContextBreakdownEntry]
  ) -> [RichContextBreakdownEntry] {
    if breakdown.count > 1 { return breakdown }
    guard let only = breakdown.first else { return [] }
    let normalizedID = only.id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let normalizedLabel = only.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if normalizedID == "used" || normalizedLabel == "used" {
      return []
    }
    return breakdown
  }
}

struct RichChatContextHeaderSummary: View {
  let presentation: RichChatContextPresentation

  var body: some View {
    HStack(spacing: 6) {
      RichChatContextRing(percent: presentation.percent, tone: presentation.tone)
      if let percent = presentation.percent {
        Text("\(percent)%")
          .font(.caption.monospacedDigit().weight(presentation.tone == .normal ? .regular : .medium))
          .foregroundStyle(presentation.tone.color)
          .lineLimit(1)
      } else if let usedTokens = presentation.usedTokens {
        Text(SettingsUIStrings.tokenCount(RichChatContextPresentation.formatTokenCount(usedTokens)))
          .font(.caption.monospacedDigit())
          .foregroundStyle(.secondary)
          .lineLimit(1)
      } else {
        Text("—")
          .font(.caption)
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
      }
    }
  }
}

struct RichChatContextRing: View {
  let percent: Int?
  let tone: RichChatContextTone
  var size: CGFloat = 16

  var body: some View {
    ZStack {
      Circle()
        .stroke(Color.primary.opacity(0.16), lineWidth: 1.65)
      if let percent {
        let clamped = min(100, max(0, percent))
        Circle()
          .trim(from: 0, to: clamped == 0 ? 0.001 : CGFloat(clamped) / 100)
          .stroke(tone.color, style: StrokeStyle(lineWidth: 1.65, lineCap: .round))
          .rotationEffect(.degrees(-90))
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// Authoritative context-window occupancy for the selected thread, matching
/// Desktop's `ThreadContextUsageDetails`. Renders an empty state when the
/// provider has not reported token usage yet, and never duplicates a single
/// total `"Used"` entry below the summary bar.
struct RichChatContextIndicator: View {
  let usage: RichContextUsage?
  var showsHeader = false
  @Environment(\.poracodePalette) private var palette

  var body: some View {
    let model = RichChatContextPresentation(usage: usage)
    VStack(alignment: .leading, spacing: 8) {
      if showsHeader {
        Text(RichChatStrings.contextWindow)
          .poracodeChatText(.metadata, weight: .semibold)
      }
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Text(RichChatStrings.contextUsed(model.usedLabel))
            .fontWeight(.medium)
            .foregroundStyle(.primary)
          Text("·")
            .foregroundStyle(.tertiary)
            .accessibilityHidden(true)
          Text(RichChatStrings.contextLimit(model.maxLabel))
            .foregroundStyle(.secondary)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        Spacer(minLength: 4)
        if let percent = model.percent {
          Text("\(percent)%")
            .fontWeight(.medium)
            .foregroundStyle(model.tone.color)
        }
      }
      .font(.caption.monospacedDigit())

      RichChatContextProgressBar(
        percent: model.percent,
        tone: model.tone,
        trackColor: palette.border
      )

      if !model.breakdown.isEmpty {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(model.breakdown.enumerated()), id: \.offset) { index, entry in
            if index > 0 {
              Divider().opacity(0.45)
            }
            HStack(alignment: .firstTextBaseline, spacing: 12) {
              Text(entry.label)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
              Text(entry.tokens.formatted())
                .font(.caption.weight(.medium).monospacedDigit())
                .foregroundStyle(.primary)
            }
            .padding(.top, index == 0 ? 0 : 5)
            .padding(.bottom, index == model.breakdown.count - 1 ? 0 : 5)
            .accessibilityElement(children: .combine)
          }
        }
      } else if !model.hasReportedUsage {
        Text(RichChatStrings.contextNotReported)
          .font(.caption)
          .foregroundStyle(.secondary)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
  }
}

private struct RichChatContextProgressBar: View {
  let percent: Int?
  let tone: RichChatContextTone
  let trackColor: Color

  var body: some View {
    GeometryReader { geometry in
      let fraction = CGFloat(min(100, max(0, percent ?? 0))) / 100
      ZStack(alignment: .leading) {
        Capsule().fill(trackColor)
        if fraction > 0 {
          Capsule()
            .fill(tone.color)
            .frame(width: max(4, geometry.size.width * fraction))
        }
      }
    }
    .frame(height: 5)
    .accessibilityHidden(true)
  }
}

// MARK: - Files & Artifacts Docks (Desktop ThreadFilesDock / ThreadArtifactsDock)

enum RichChatThreadArtifactCategory: Equatable, Sendable {
  case file
  case artifact
}

struct RichChatThreadArtifact: Equatable, Identifiable, Sendable {
  let target: String
  let name: String
  let external: Bool
  let category: RichChatThreadArtifactCategory

  var id: String { target }
}

struct RichChatThreadFilesAndArtifacts: Equatable, Sendable {
  let files: [RichChatThreadArtifact]
  let artifacts: [RichChatThreadArtifact]

  private static let deliverableExtensions: Set<String> = [
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "tsv",
    "zip", "gz", "tar", "7z", "rar", "mp3", "wav", "ogg", "m4a", "flac", "epub", "rtf",
  ]
  private static let externalExtraExtensions: Set<String> = ["json", "txt", "md", "html", "htm"]
  private static let imageExtensions: Set<String> = [
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "heic", "heif", "avif", "tiff", "tif",
  ]
  private static let videoExtensions: Set<String> = [
    "mp4", "mov", "webm", "m4v", "mkv", "avi", "ogv",
  ]
  private static let markdownLinkRegex = try? NSRegularExpression(
    pattern: #"(?<!!)\[[^\]]+\]\(([^)\s]+)\)"#
  )

  static func extract(from items: [RichRuntimeItem]) -> Self {
    var indexByTarget: [String: Int] = [:]
    var collected: [RichChatThreadArtifact] = []

    func record(_ entry: RichChatThreadArtifact) {
      if let existingIndex = indexByTarget[entry.target] {
        let existing = collected[existingIndex]
        let mergedCategory: RichChatThreadArtifactCategory =
          (existing.category != .file && entry.category == .file) ? .file : existing.category
        let defaultName = basename(existing.target)
        let incomingHasCustomName = entry.category == .file && entry.name != defaultName
        let mergedName = existing.name == defaultName && incomingHasCustomName ? entry.name : existing.name
        if mergedCategory != existing.category || mergedName != existing.name {
          collected[existingIndex] = RichChatThreadArtifact(
            target: existing.target, name: mergedName, external: existing.external, category: mergedCategory
          )
        }
        return
      }
      indexByTarget[entry.target] = collected.count
      collected.append(entry)
    }

    for item in items.reversed() where item.parentItemID == nil && item.state == .completed {
      if item.type == RichItemType.userMessage || item.type == RichItemType.assistantMessage {
        if let content = item.payload?.objectValue?["content"]?.arrayValue {
          for raw in content {
            guard let obj = raw.objectValue, obj["kind"]?.stringValue == "file",
              let rawPath = obj["path"]?.stringValue, !rawPath.isEmpty
            else { continue }
            let mime = obj["mimeType"]?.stringValue?.lowercased()
            if isMedia(path: rawPath, mime: mime) { continue }
            let customName = obj["name"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
            record(RichChatThreadArtifact(
              target: rawPath,
              name: customName ?? basename(rawPath),
              external: false,
              category: .file
            ))
          }
        }
        if item.type == RichItemType.assistantMessage {
          let body = RichChatPresentation.messageBody(for: item)
          if body.contains("]("), let regex = markdownLinkRegex {
            let range = NSRange(body.startIndex..., in: body)
            for match in regex.matches(in: body, range: range) {
              guard let hrefRange = Range(match.range(at: 1), in: body) else { continue }
              let href = String(body[hrefRange])
              if let entry = artifact(fromHref: href) {
                record(entry)
              }
            }
          }
        }
      } else if item.type == "file_change",
        let changes = item.payload?.objectValue?["changes"]?.arrayValue
      {
        for raw in changes {
          guard let path = raw.objectValue?["path"]?.stringValue, !path.isEmpty,
            !isMedia(path: path, mime: nil)
          else { continue }
          record(RichChatThreadArtifact(
            target: path,
            name: basename(path),
            external: false,
            category: .artifact
          ))
        }
      }
    }

    var files: [RichChatThreadArtifact] = []
    var artifacts: [RichChatThreadArtifact] = []
    for item in collected {
      if item.category == .file { files.append(item) } else { artifacts.append(item) }
    }
    return Self(files: files, artifacts: artifacts)
  }

  private static func artifact(fromHref href: String) -> RichChatThreadArtifact? {
    let trimmed = href.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let lower = trimmed.lowercased()
    if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
      guard let url = URL(string: trimmed) else { return nil }
      let ext = url.pathExtension.lowercased()
      guard deliverableExtensions.contains(ext) || externalExtraExtensions.contains(ext) else {
        return nil
      }
      let name = basename(url.path)
      guard !name.isEmpty else { return nil }
      return RichChatThreadArtifact(target: trimmed, name: name, external: true, category: .file)
    }
    if lower.hasPrefix("mailto:") || lower.hasPrefix("tel:") || lower.hasPrefix("#") {
      return nil
    }
    var path = trimmed
    if lower.hasPrefix("file://"), let url = URL(string: trimmed) {
      path = url.path
    } else if let decoded = path.removingPercentEncoding {
      path = decoded
    }
    let hasLineRef = path.range(of: #"(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$"#, options: .regularExpression) != nil
    let cleanPath = path.replacingOccurrences(
      of: #"(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$"#, with: "", options: .regularExpression
    )
    let ext = fileExtension(cleanPath)
    guard !ext.isEmpty, !isMedia(path: cleanPath, mime: nil) else { return nil }
    let category: RichChatThreadArtifactCategory =
      (!hasLineRef && deliverableExtensions.contains(ext)) ? .file : .artifact
    return RichChatThreadArtifact(
      target: cleanPath,
      name: basename(cleanPath),
      external: false,
      category: category
    )
  }

  private static func isMedia(path: String, mime: String?) -> Bool {
    if let mime, mime.hasPrefix("image/") || mime.hasPrefix("video/") { return true }
    let ext = fileExtension(path)
    return imageExtensions.contains(ext) || videoExtensions.contains(ext)
  }

  private static func fileExtension(_ path: String) -> String {
    let name = basename(path)
    guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return "" }
    return String(name[name.index(after: dot)...]).lowercased()
  }

  private static func basename(_ path: String) -> String {
    let trimmed = path.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
    return trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
  }
}

struct RichChatFileCollectionCard: View {
  static let collapsedCount = 5

  let items: [RichChatThreadArtifact]
  let rowIcon: String
  let projectLocation: ProjectLocation?
  var openProjectFile: RichChatProjectFileOpener? = nil

  @Environment(\.openURL) private var openURL
  @State private var expanded = false

  var body: some View {
    let hiddenCount = max(0, items.count - Self.collapsedCount)
    let visibleItems = expanded ? items : Array(items.prefix(Self.collapsedCount))

    VStack(alignment: .leading, spacing: 2) {
      ForEach(visibleItems) { item in
        Button {
          open(item)
        } label: {
          HStack(spacing: 10) {
            Image(systemName: item.external ? "arrow.up.right.square" : rowIcon)
              .font(.caption)
              .foregroundStyle(.secondary)
              .frame(width: 16)
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
              Text(item.name)
                .font(.caption.weight(.medium))
                .foregroundStyle(.primary)
                .lineLimit(1)
              Text(item.target)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            Spacer(minLength: 4)
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }

      if hiddenCount > 0 {
        Button {
          withAnimation(.snappy(duration: 0.18)) { expanded.toggle() }
        } label: {
          Text(expanded ? RichChatStrings.showFewer : RichChatStrings.showMoreFiles(hiddenCount))
            .font(.caption2.weight(.medium))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 6)
    .padding(.vertical, 6)
  }

  private func open(_ item: RichChatThreadArtifact) {
    if item.external, let url = URL(string: item.target) {
      openURL(url)
      return
    }
    if let projectLocation, let openProjectFile,
      let target = RichChatProjectFileLink.target(item.target, in: projectLocation, markdown: true)
    {
      openProjectFile(target)
    }
  }
}
