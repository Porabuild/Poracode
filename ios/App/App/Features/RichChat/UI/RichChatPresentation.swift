import Foundation

enum RichMessageSupplementPresentation: Equatable, Sendable {
  case skill(name: String, pluginName: String?)
  case mcp(name: String)
  case thread(threadID: String, title: String)
  case diffComment(target: String, body: String)
  case file(path: String, name: String?, isAttachment: Bool)
  case video(RichVideoPresentation)
}

enum RichChatPresentation {
  private static let preferredStreams = [
    "assistant_text", "reasoning_text", "plan_text", "command_output",
    "file_change_output",
  ]

  static func text(for item: RichRuntimeItem) -> String {
    if item.type == RichItemType.assistantMessage { return RichAssistantDisplayText.text(for: item) }
    if let missingReport = backgroundTaskMissingReportText(for: item) {
      return missingReport
    }
    if item.type == "question_answer" {
      return RichQuestionAnswerPresentation.text(for: item)
    }
    let stream = preferredStreams.compactMap { item.streams[$0] }
      .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      .joined(separator: "\n")
    if !stream.isEmpty { return stream }
    let blockText = (RichContentDecoder.decodeMessageContent(item.payload) ?? [])
      .compactMap(text)
      .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      .joined(separator: "\n")
    if !blockText.isEmpty { return blockText }
    guard let object = item.payload?.objectValue else { return "" }
    for key in ["title", "name", "summary", "message", "command", "path", "result"] {
      if let value = object[key]?.stringValue, !value.isEmpty { return value }
    }
    return ""
  }

  private static let backgroundTaskMissingReportHostMessage =
    "The task ended without a completion report."

  /// A sub-agent whose task ended without its terminal report is settled by
  /// completing the parent tool with `status: "error"` and the canonical
  /// `result.error` below.
  private static func backgroundTaskMissingReportText(for item: RichRuntimeItem) -> String? {
    guard item.type == "tool_call",
      let payload = item.payload?.objectValue,
      payload["status"]?.stringValue == "error",
      let result = payload["result"]?.objectValue,
      result["error"]?.stringValue == Self.backgroundTaskMissingReportHostMessage
    else { return nil }
    return RichChatStrings.backgroundTaskReportMissing
  }

  /// Visible message prose, kept separate from `text(for:)` because the latter
  /// is also the canonical copy/handoff representation and intentionally names
  /// skills, files, and images.
  static func messageBody(for item: RichRuntimeItem) -> String {
    if item.type == RichItemType.assistantMessage { return RichAssistantDisplayText.text(for: item) }
    if let missingReport = backgroundTaskMissingReportText(for: item) {
      return missingReport
    }
    let stream = preferredStreams.compactMap { item.streams[$0] }
      .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      .joined(separator: "\n")
    if !stream.isEmpty { return stream }

    guard item.type == RichItemType.userMessage || item.type == RichItemType.assistantMessage else {
      return text(for: item)
    }
    var result = ""
    var crossedStructuredBlock = false
    for block in RichContentDecoder.decodeMessageContent(item.payload) ?? [] {
      guard case .text(let text) = block else {
        crossedStructuredBlock = true
        continue
      }
      if crossedStructuredBlock, !result.isEmpty {
        result = result.trimmingCharacters(in: .whitespaces)
        let suffix = text.trimmingCharacters(in: .whitespaces)
        if !suffix.isEmpty { result += " \(suffix)" }
      } else {
        result += text
      }
      crossedStructuredBlock = false
    }
    return result
  }

  static func messageSupplements(for item: RichRuntimeItem) -> [RichMessageSupplementPresentation] {
    guard item.type == RichItemType.userMessage || item.type == RichItemType.assistantMessage else {
      return []
    }
    return (RichContentDecoder.decodeMessageContent(item.payload) ?? []).compactMap {
      block -> RichMessageSupplementPresentation? in
      switch block {
      case .skill(let name, _, _, let pluginName):
        return RichMessageSupplementPresentation.skill(name: name, pluginName: pluginName)
      case .mcp(let name):
        return RichMessageSupplementPresentation.mcp(name: name)
      case .thread(let threadID, let title):
        return RichMessageSupplementPresentation.thread(threadID: threadID, title: title)
      case .diffComment(let path, let lineNumber, _, _, let body):
        return RichMessageSupplementPresentation.diffComment(
          target: "\(path):\(lineNumber)",
          body: body
        )
      case .file(let path, let name, let mimeType, let source):
        guard mimeType?.lowercased().hasPrefix("image/") != true else { return nil }
        if let video = RichVideoPresentation.resolve(path, name: name, mimeType: mimeType) {
          return .video(video)
        }
        return RichMessageSupplementPresentation.file(
          path: path,
          name: name,
          isAttachment: source == .attachment
        )
      case .text, .image:
        return nil
      }
    }
  }

  static func completedTurnDuration(_ milliseconds: Int64) -> String? {
    guard milliseconds >= 1_000 else { return nil }
    let formatter = DateComponentsFormatter()
    formatter.allowedUnits = milliseconds >= 3_600_000 ? [.hour, .minute] : [.minute, .second]
    formatter.unitsStyle = .abbreviated
    formatter.maximumUnitCount = 2
    formatter.zeroFormattingBehavior = .dropLeading
    return formatter.string(from: TimeInterval(milliseconds) / 1_000)
  }

  static func requestResolution(
    request: RichOpenRequest,
    optionIDs: [String]
  ) -> RichChatRequestResolution? {
    guard let primary = optionIDs.first else { return nil }
    var response: [String: RichJSON] = ["optionId": .string(primary)]
    if optionIDs.count > 1 {
      response["optionIds"] = .array(optionIDs.map(RichJSON.string))
    }
    return RichChatRequestResolution(
      requestID: request.requestID,
      method: "requestPermission",
      response: .object(response)
    )
  }

  /// Matches the compact PWA composer: prose submitted while a regular
  /// approval is open declines that approval first, then becomes the next
  /// turn.
  static func composerDenyResolution(
    for request: RichOpenRequest
  ) -> RichChatRequestResolution? {
    let approvalTypes: Set<RichRequestType> = [
      .commandExecutionApproval,
      .fileReadApproval,
      .fileChangeApproval,
      .applyPatchApproval,
      .toolCallApproval,
    ]
    guard approvalTypes.contains(request.type) else { return nil }
    if let toolName = request.payload.details?.objectValue?["toolName"]?.stringValue,
      toolName == "ExitPlanMode" || toolName == "exit_plan_mode"
    {
      return nil
    }
    let options =
      request.payload.options ?? [
        RichRequestOption(optionID: "allow", label: RichChatStrings.allow, description: nil),
        RichRequestOption(optionID: "deny", label: RichChatStrings.deny, description: nil),
      ]
    guard
      let deny = options.first(where: { option in
        let value = "\(option.optionID) \(option.label)".lowercased()
        return ["deny", "denied", "decline", "reject", "abort", "cancel"].contains {
          value.contains($0)
        }
      })
    else { return nil }
    return requestResolution(request: request, optionIDs: [deny.optionID])
  }

  static func typeLabel(for item: RichRuntimeItem) -> String {
    switch item.type {
    case RichItemType.userMessage: RichChatStrings.you
    case RichItemType.assistantMessage: RichChatStrings.assistant
    case RichItemType.reasoning: RichChatStrings.reasoning
    case "command_execution": RichChatStrings.command
    case "file_change": RichChatStrings.fileChanges
    case "web_search": RichChatStrings.webSearch
    case "image_view": RichChatStrings.image
    default: RichChatStrings.activity
    }
  }

  private static func text(_ block: RichContentBlock) -> String? {
    switch block {
    case .text(let text): text
    case .skill(_, let invocation, _, _): invocation
    case .mcp(let name): name
    case .thread(_, let title): "@\(title)"
    case .diffComment(let path, let line, _, _, let body): "\(path):\(line)\n\(body)"
    case .file(let path, let name, _, _): name ?? path
    case .image(_, _, let path, let name, _): name ?? path
    }
  }
}
