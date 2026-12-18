import SwiftUI

struct RichFollowUpQueueEditor: View {
  let item: RichPendingSteer
  let target: RichChatThreadTarget
  let transcript: RichChatTranscriptController
  let conversation: RichChatConversationController
  let canOperate: Bool

  @Environment(\.dismiss) private var dismiss
  @FocusState private var focusedSegment: Int?
  @State private var draft: RichQueuedFollowUpDraft
  @State private var saving = false
  @State private var failure: RichChatControllerFailure?

  init(
    item: RichPendingSteer, target: RichChatThreadTarget, transcript: RichChatTranscriptController,
    conversation: RichChatConversationController, canOperate: Bool
  ) {
    self.item = item
    self.target = target
    self.transcript = transcript
    self.conversation = conversation
    self.canOperate = canOperate
    _draft = State(initialValue: RichQueuedFollowUpDraft(item: item))
  }

  var body: some View {
    VStack(spacing: 0) {
      ScrollViewReader { scroll in
        ScrollView {
          VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 0) {
              ForEach(draft.segments.indices, id: \.self) { index in
                if index > draft.segments.startIndex { Divider() }
                segmentRow(at: index)
                  .padding(.horizontal, 14)
                  .padding(.vertical, 10)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .id(index)
              }
            }
            .poracodeContentCardBackground()
            Text(editorStatus)
              .font(.footnote)
              .foregroundStyle(Color.poracodeSecondaryLabel)
              .accessibilityIdentifier("native-e2e.follow-ups.edit-status")
              .padding(.horizontal, 8)
          }
          .poracodeReadableWidth(680)
          .padding(.horizontal, 16)
          .padding(.vertical, 10)
        }
        .onGeometryChange(for: CGRect.self) {
          $0.frame(in: .global)
        } action: { _ in
          if let focusedSegment { scroll.scrollTo(focusedSegment, anchor: .center) }
        }
      }
      .clipped()
    }
    .navigationTitle(RichChatStrings.queueEditTitle)
    .navigationBarTitleDisplayMode(.inline)
    .navigationBarBackButtonHidden()
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        Button(RichChatStrings.cancel) { dismiss() }
          .accessibilityIdentifier("native-e2e.follow-ups.cancel-edit")
      }
      ToolbarItem(placement: .confirmationAction) {
        Button(RichChatStrings.save, action: save)
          .disabled(!canSave)
          .accessibilityIdentifier("native-e2e.follow-ups.save")
      }
    }
  }

  @ViewBuilder private func segmentRow(at index: Int) -> some View {
    if draft.text(at: index) != nil {
      TextField(RichChatStrings.steerMessage, text: textBinding(at: index), axis: .vertical)
        .lineLimit(3...8)
        .focused($focusedSegment, equals: index)
        .disabled(saving)
        .accessibilityIdentifier("native-e2e.follow-ups.edit-draft")
    } else {
      contextRow(draft.segments[index])
    }
  }

  private var editorStatus: String {
    if !canOperate { return RichChatStrings.readOnly }
    if !matchesQueuedRevision { return RichChatStrings.queueEditChanged }
    if let failure { return RichChatStrings.failure(failure) }
    return RichChatStrings.queueEditFooter
  }

  private var matchesQueuedRevision: Bool {
    guard let current = transcript.state.target, conversation.state.target == current,
      current.threadID == target.threadID, current.lease.connectionID == target.lease.connectionID
    else { return false }
    return transcript.state.followUpQueue?.containsEditableRevision(item) == true
  }

  private var canSave: Bool {
    canOperate && !saving && conversation.state.activeMutation == nil
      && matchesQueuedRevision && draft.edit() != nil
  }

  private func textBinding(at index: Int) -> Binding<String> {
    Binding(
      get: { draft.text(at: index) ?? "" },
      set: { draft.updateText(at: index, to: $0) })
  }

  @ViewBuilder private func contextRow(_ segment: RichPromptSegment) -> some View {
    if case .attachment(let path, _) = segment {
      Label(RichChatFilePolicy.basename(path), systemImage: "paperclip")
        .foregroundStyle(Color.poracodeSecondaryLabel)
    } else if let label = segment.composerChipLabel ?? segment.promptText {
      Text(label)
        .foregroundStyle(Color.poracodeSecondaryLabel)
        .lineLimit(2)
    }
  }

  private func save() {
    guard canSave, let edit = draft.edit() else { return }
    saving = true
    failure = nil
    Task {
      let saved = await conversation.editQueuedFollowUp(edit)
      if saved {
        dismiss()
      } else {
        failure = conversation.state.failure
        saving = false
      }
    }
  }
}
