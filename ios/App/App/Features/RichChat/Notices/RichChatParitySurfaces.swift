import Foundation
import SwiftUI
import UIKit

// MARK: - Interactive Async Question-Answer Reply Form (sourceItemId)

struct AsyncQuestionReplySubmission: Equatable, Sendable {
  let sourceItemId: String
  let answers: [String: [String]]
  let customText: String

  func formattedReplyText() -> String {
    var lines: [String] = []
    for (question, choices) in answers.sorted(by: { $0.key < $1.key }) where !choices.isEmpty {
      lines.append("- \(question): \(choices.joined(separator: ", "))")
    }
    let trimmed = customText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { lines.append(trimmed) }
    return lines.joined(separator: "\n")
  }
}

private struct RichChatSubmitAsyncReplyKey: EnvironmentKey {
  static let defaultValue: (@MainActor @Sendable (AsyncQuestionReplySubmission) async -> Bool)? = nil
}

extension EnvironmentValues {
  var richChatSubmitAsyncReply: (@MainActor @Sendable (AsyncQuestionReplySubmission) async -> Bool)? {
    get { self[RichChatSubmitAsyncReplyKey.self] }
    set { self[RichChatSubmitAsyncReplyKey.self] = newValue }
  }
}

enum RichChatAsyncQuestionPayload {
  static func unansweredQuestions(
    in item: RichRuntimeItem
  ) -> [(header: String, question: String, options: [String], multiSelect: Bool)] {
    guard item.type == "question_answer",
      RichQuestionAnswerPresentation.entries(for: item).isEmpty,
      let questions = item.payload?.objectValue?["questions"]?.arrayValue
    else { return [] }
    return questions.compactMap { value in
      guard let object = value.objectValue,
        let question = object["question"]?.stringValue, !question.isEmpty
      else { return nil }
      let header = object["header"]?.stringValue ?? ""
      let rawOptions = object["options"]?.arrayValue ?? []
      let options: [String] = rawOptions.compactMap { entry in
        if let text = entry.stringValue, !text.isEmpty { return text }
        if let label = entry.objectValue?["label"]?.stringValue, !label.isEmpty { return label }
        return nil
      }
      let multiSelect = object["multiSelect"]?.boolValue == true
      return (header: header, question: question, options: options, multiSelect: multiSelect)
    }
  }
}

struct RichChatAsyncQuestionReplyForm: View {
  let sourceItemId: String
  let questions: [(header: String, question: String, options: [String], multiSelect: Bool)]
  let onSubmit: @MainActor @Sendable (AsyncQuestionReplySubmission) async -> Bool

  @State private var selections: [String: Set<String>] = [:]
  @State private var customText = ""
  @State private var isSubmitting = false

  private var canSubmit: Bool {
    !isSubmitting && (
      selections.values.contains(where: { !$0.isEmpty })
        || !customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(Array(questions.enumerated()), id: \.offset) { _, q in
        VStack(alignment: .leading, spacing: 6) {
          if !q.header.isEmpty {
            Text(q.header.uppercased())
              .font(.caption2.weight(.semibold))
              .foregroundStyle(.secondary)
          }
          Text(q.question).font(.footnote.weight(.medium))
          ForEach(q.options, id: \.self) { option in
            let picked = selections[q.question]?.contains(option) == true
            Button {
              var current = selections[q.question] ?? []
              if q.multiSelect {
                if picked { current.remove(option) } else { current.insert(option) }
              } else {
                current = picked ? [] : [option]
              }
              selections[q.question] = current
            } label: {
              HStack(spacing: 8) {
                Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                  .foregroundStyle(picked ? Color.primary : .secondary)
                Text(option)
                  .font(.footnote)
                  .foregroundStyle(.primary)
                Spacer()
              }
              .frame(minHeight: 44)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSubmitting)
            .accessibilityAddTraits(picked ? .isSelected : [])
          }
        }
      }
      TextField(RichChatMessageActionStrings.asyncReplyPlaceholder, text: $customText, axis: .vertical)
        .font(.footnote)
        .disabled(isSubmitting)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .poracodeInputSurface(in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      Button(RichChatMessageActionStrings.asyncReplySend) {
        guard !isSubmitting else { return }
        isSubmitting = true
        let map = selections.mapValues { Array($0).sorted() }
        let submission = AsyncQuestionReplySubmission(
          sourceItemId: sourceItemId, answers: map, customText: customText
        )
        Task {
          let succeeded = await onSubmit(submission)
          if !succeeded { isSubmitting = false }
        }
      }
      .poracodeSurfaceButtonStyle()
      .controlSize(.small)
      .disabled(!canSubmit)
    }
    .padding(12)
    .poracodeContentCardBackground()
  }
}

// MARK: - Prompt Rail (thread-history-prompts)

struct RichChatPromptJumpTarget: Equatable, Sendable {
  let rowID: String
  let nonce: UUID
}

struct RichChatStickyPrompt: Equatable, Sendable {
  let rowID: String
  let text: String
  let index: Int
  let total: Int

  /// Resolves the most recent user prompt that has scrolled above the top of
  /// the visible timeline entries. Returns `nil` when at the top or before
  /// passing any prompt.
  static func resolve(
    entries: [RichTimelineEntry],
    visibleEntryIDs: Set<String>
  ) -> Self? {
    let prompts = RichChatPromptIndexEntry.extract(from: entries)
    guard !prompts.isEmpty, !visibleEntryIDs.isEmpty else { return nil }
    var entryIndices: [String: Int] = [:]
    entryIndices.reserveCapacity(entries.count)
    for (offset, entry) in entries.enumerated() {
      entryIndices[entry.stableID] = offset
    }
    guard let firstVisible = visibleEntryIDs.compactMap({ entryIndices[$0] }).min() else {
      return nil
    }
    guard let passed = prompts.last(where: {
      guard let promptIndex = entryIndices[$0.id] else { return false }
      return promptIndex < firstVisible
    }) else {
      return nil
    }
    return Self(rowID: passed.id, text: passed.text, index: passed.index, total: prompts.count)
  }
}

struct RichChatStickyPromptHeaderButton: View {
  let prompt: RichChatStickyPrompt
  let onJump: () -> Void

  var body: some View {
    Button(action: onJump) {
      HStack(spacing: 6) {
        Text(prompt.text)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(.primary)
          .lineLimit(1)
          .truncationMode(.tail)
        HStack(spacing: 2) {
          Image(systemName: "arrow.up")
            .font(.caption2.weight(.semibold))
          Text("\(prompt.index + 1)/\(prompt.total)")
            .font(.caption2.monospacedDigit())
        }
        .foregroundStyle(.secondary)
        .fixedSize()
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(prompt.text), \(prompt.index + 1) / \(prompt.total)")
    .accessibilityIdentifier("native-e2e.sticky-prompt-header")
  }
}

struct RichChatPromptIndexEntry: Identifiable, Equatable, Sendable {
  let id: String
  let text: String
  let index: Int

  static func extract(from entries: [RichTimelineEntry]) -> [RichChatPromptIndexEntry] {
    var result: [RichChatPromptIndexEntry] = []
    for entry in entries {
      guard let item = entry.runtimeItems.first(where: { $0.type == RichItemType.userMessage }) else { continue }
      let body = RichChatPresentation.messageBody(for: item).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !body.isEmpty else { continue }
      result.append(RichChatPromptIndexEntry(id: entry.stableID, text: body, index: result.count))
    }
    return result
  }
}

struct RichChatPromptRailSheet: View {
  let prompts: [RichChatPromptIndexEntry]
  let onSelect: (RichChatPromptIndexEntry) -> Void
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatMessageActionStrings.promptsTitle,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      List(prompts) { entry in
        Button {
          dismiss()
          onSelect(entry)
        } label: {
          HStack(alignment: .top, spacing: 10) {
            Text("#\(entry.index + 1)")
              .font(.caption.monospacedDigit().weight(.semibold))
              .foregroundStyle(.secondary)
              .frame(width: 28, alignment: .trailing)
            Text(entry.text)
              .font(.footnote)
              .lineLimit(3)
              .foregroundStyle(.primary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .poracodeGroupedRowSurface()
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(700)
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}

// MARK: - Agent Vision Live Viewer (thread-agent-vision & agent-vision-*)

struct AgentVisionSnapshot: Equatable, Sendable {
  let active: Bool
  let sourceTitle: String?
  let sourceKind: String?
  let imageData: Data?
  let updatedAt: String?

  static func decode(_ data: Data) -> AgentVisionSnapshot? {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    let obj = (root["vision"] as? [String: Any]) ?? root
    let rawUrl = (obj["imageDataUrl"] as? String) ?? (obj["frameDataUrl"] as? String) ?? (obj["dataUrl"] as? String)
    let base64 = rawUrl?.components(separatedBy: ",").last ?? (obj["frameBase64"] as? String)
    let decoded = base64.flatMap { Data(base64Encoded: $0) }
    return AgentVisionSnapshot(
      active: (obj["active"] as? Bool) ?? (decoded != nil),
      sourceTitle: (obj["title"] as? String) ?? (obj["url"] as? String),
      sourceKind: obj["kind"] as? String,
      imageData: decoded,
      updatedAt: obj["updatedAt"] as? String
    )
  }
}

enum AgentVisionWire {
  static func watchFrame(threadId: String) -> [String: Any] {
    ["type": "agent-vision-watch", "threadId": threadId]
  }
  static func unwatchFrame(threadId: String) -> [String: Any] {
    ["type": "agent-vision-unwatch", "threadId": threadId]
  }
  static func isVisionFrame(_ type: String) -> Bool {
    type == "agent-vision-frame"
  }
  static func fetch(threadId: String, api: RemoteAPIClient) async -> AgentVisionSnapshot? {
    let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
    guard let data = try? await api.requestData(
      path: "/api/threads/\(encoded)/agent-vision",
      queryItems: [URLQueryItem(name: "preview", value: "1")]
    ) else { return nil }
    return AgentVisionSnapshot.decode(data)
  }
}

struct RichChatAgentVisionSheet: View {
  let threadId: String
  let api: RemoteAPIClient?
  var isActiveHost: Bool = true
  @Environment(\.scenePhase) private var scenePhase
  @State private var snapshot: AgentVisionSnapshot?
  @State private var decodedImage: UIImage?
  @State private var paused = false

  private var pollGate: String {
    "\(threadId):\(paused):\(scenePhase == .active):\(isActiveHost)"
  }

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatMessageActionStrings.agentVisionTitle,
      dismissTitle: RichChatStrings.done,
      presentation: .page
    ) {
      VStack(spacing: 12) {
        if let image = decodedImage {
          Image(uiImage: image)
            .resizable()
            .scaledToFit()
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding()
        } else {
          ContentUnavailableView(
            RichChatMessageActionStrings.agentVisionTitle,
            systemImage: "eye",
            description: Text(RichChatMessageActionStrings.agentVisionWaiting)
          )
        }
        if let title = snapshot?.sourceTitle, !title.isEmpty {
          Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            .padding(.horizontal)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          PoracodeToolbarIconButton(
            title: paused ? RichChatMessageActionStrings.agentVisionResume : RichChatMessageActionStrings.agentVisionPause,
            systemImage: paused ? "play.fill" : "pause.fill"
          ) {
            paused.toggle()
          }
        }
      }
      .task(id: pollGate) {
        guard let api, !paused, scenePhase == .active, isActiveHost else { return }
        while !Task.isCancelled {
          if let next = await AgentVisionWire.fetch(threadId: threadId, api: api) {
            let imageData = next.imageData
            let decoded: UIImage? = await Task.detached(priority: .userInitiated) {
              imageData.flatMap { UIImage(data: $0) }
            }.value
            guard !Task.isCancelled else { break }
            snapshot = next
            decodedImage = decoded
          }
          try? await Task.sleep(nanoseconds: 1_500_000_000)
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}

/// Hosts optional parity sheets (Prompt Rail & Agent Vision) and async reply
/// submission without bloating `RichChatThreadView`.
struct RichChatThreadParityModifier: ViewModifier {
  let session: AppSession
  let owningConnectionID: ClientConnectionID?
  let threadID: String
  let suite: RichChatControllerSuite
  let config: [String: RichJSON]
  let canOperate: Bool
  @Binding var showsPromptRail: Bool
  @Binding var showsAgentVision: Bool
  @Binding var promptJumpTarget: RichChatPromptJumpTarget?

  private var prompts: [RichChatPromptIndexEntry] {
    RichChatPromptIndexEntry.extract(from: suite.transcript.timeline?.visibleEntries ?? [])
  }

  private var ownsSelectedHost: Bool {
    owningConnectionID != nil && owningConnectionID == session.selectedConnectionId
  }

  private var apiClient: RemoteAPIClient? {
    guard ownsSelectedHost else { return nil }
    return (session.state.api as? RemoteAPIClientBox)?.client
  }

  func body(content: Content) -> some View {
    content
      .environment(\.richChatSubmitAsyncReply, makeSubmitHandler())
      .sheet(isPresented: $showsPromptRail) {
        RichChatPromptRailSheet(prompts: prompts) { entry in
          promptJumpTarget = RichChatPromptJumpTarget(rowID: entry.id, nonce: UUID())
        }
      }
      .sheet(isPresented: $showsAgentVision) {
        RichChatAgentVisionSheet(threadId: threadID, api: apiClient, isActiveHost: ownsSelectedHost)
      }
  }

  private func makeSubmitHandler() -> (@MainActor @Sendable (AsyncQuestionReplySubmission) async -> Bool)? {
    guard canOperate else { return nil }
    let conversation = suite.conversation
    let sendConfig = config
    return { @MainActor @Sendable (submission: AsyncQuestionReplySubmission) async -> Bool in
      let text = submission.formattedReplyText()
      guard !text.isEmpty else { return false }
      let input = RichChatSendInput(
        prompt: text,
        config: sendConfig,
        segments: nil,
        userMessageItemID: "user-\(UUID().uuidString.lowercased())"
      )
      return await conversation.send(input)
    }
  }
}
