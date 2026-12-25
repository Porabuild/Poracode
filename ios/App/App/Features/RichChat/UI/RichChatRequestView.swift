import SwiftUI

struct RichChatPlanLineNote: Equatable, Identifiable, Sendable {
  let id: UUID
  let lineNumber: Int
  var text: String

  init(id: UUID = UUID(), lineNumber: Int, text: String) {
    self.id = id
    self.lineNumber = lineNumber
    self.text = text
  }
}

struct RichChatPlanApprovalDetails: Equatable, Sendable {
  let planText: String?
  let planFilePath: String?
  let revisionOptionID: String?

  static func extract(from request: RichOpenRequest, options: [RichRequestOption]) -> Self? {
    guard let details = request.payload.details?.objectValue else { return nil }
    let toolName = details["toolName"]?.stringValue ?? ""
    let input = details["input"]?.objectValue
    let planText = nonEmpty(input?["plan"]?.stringValue) ?? nonEmpty(details["plan"]?.stringValue)
    let planFilePath =
      nonEmpty(input?["planFilePath"]?.stringValue)
      ?? nonEmpty(input?["plan_filename"]?.stringValue)
      ?? nonEmpty(details["planFilePath"]?.stringValue)
      ?? nonEmpty(details["plan_filename"]?.stringValue)
    let isPlanTool = toolName == "ExitPlanMode" || toolName == "exit_plan_mode"
    guard isPlanTool || planText != nil || planFilePath != nil else { return nil }

    let revisionOption = options.first { option in
      let value = "\(option.optionID) \(option.label)".lowercased()
      return ["keep", "revise", "revision", "deny", "denied", "decline", "reject", "no"].contains {
        value.contains($0)
      }
    }
    return Self(
      planText: planText,
      planFilePath: planFilePath,
      revisionOptionID: revisionOption?.optionID
    )
  }

  private static func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return value
  }
}

enum RichChatPlanFeedbackFormatter {
  static func format(
    planText: String,
    notes: [RichChatPlanLineNote],
    overall: String
  ) -> String {
    let lines = planText.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    var sections: [String] = []
    let sorted = notes.sorted { lhs, rhs in
      lhs.lineNumber != rhs.lineNumber ? lhs.lineNumber < rhs.lineNumber : lhs.id.uuidString < rhs.id.uuidString
    }
    for note in sorted {
      let body = note.text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !body.isEmpty else { continue }
      let quoted = lines.indices.contains(note.lineNumber - 1) ? lines[note.lineNumber - 1].trimmingCharacters(in: .whitespaces) : ""
      if quoted.isEmpty {
        sections.append("Line \(note.lineNumber): \(body)")
      } else {
        sections.append("Line \(note.lineNumber) (`\(quoted)`): \(body)")
      }
    }
    let trimmedOverall = overall.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedOverall.isEmpty {
      sections.append(trimmedOverall)
    }
    return sections.joined(separator: "\n\n")
  }
}

struct RichChatRequestsView: View {
  let requests: [RichOpenRequest]
  let controller: RichChatRequestController
  let canResolve: Bool
  let surface: RichChatRequestCardID.Surface
  var conversation: RichChatConversationController? = nil
  var config: [String: RichJSON] = [:]
  var projectLocation: ProjectLocation? = nil
  var openProjectFile: RichChatProjectFileOpener? = nil

  var body: some View {
    if !requests.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        Text(RichChatStrings.requests)
          .poracodeChatText(.body, weight: .semibold)
        ForEach(requests) { request in
          RichChatRequestCard(
            request: request,
            controller: controller,
            canResolve: canResolve,
            cardID: .init(requestID: request.id, surface: surface),
            conversation: conversation,
            config: config,
            projectLocation: projectLocation,
            openProjectFile: openProjectFile
          )
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

private struct RichChatRequestCard: View {
  let request: RichOpenRequest
  let controller: RichChatRequestController
  let canResolve: Bool
  let cardID: RichChatRequestCardID
  let conversation: RichChatConversationController?
  let config: [String: RichJSON]
  let projectLocation: ProjectLocation?
  let openProjectFile: RichChatProjectFileOpener?

  @State private var selected: Set<String> = []
  @State private var showsPlanReview = false
  @State private var planNotes: [RichChatPlanLineNote] = []
  @State private var planOverallFeedback = ""

  private var planApproval: RichChatPlanApprovalDetails? {
    RichChatPlanApprovalDetails.extract(from: request, options: options)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let form = RichChatRequestForm(request: request) {
        Text(form.message)
          .poracodeChatText(.body, weight: .semibold)
          .lineLimit(3)
        HStack {
          Spacer(minLength: 0)
          Button(SettingsUIStrings.edit) { controller.editForm(form, request: request) }
            .poracodeGlassButtonStyle()
            .disabled(!canResolve || !controller.canEditForm(request))
            .accessibilityIdentifier("native-e2e.request.form-edit")
        }
      } else if RichChatRequestForm.recognizesPayload(request) {
        Text(request.payload.summary)
          .poracodeChatText(.body, weight: .semibold)
          .lineLimit(3)
        Text(RichChatStrings.failure(.invalidRequest))
          .poracodeChatText(.metadata)
      } else if let addition = AddRepositoryRequest(request) {
        AddRepositoryRequestView(request: addition, isEnabled: canResolve && !isResolving) {
          resolve([$0])
        }
      } else {
        approvalControls
      }
      if let failure = controller.state.failure {
        Text(RichChatStrings.failure(failure))
          .poracodeChatText(.metadata)
          .foregroundStyle(.red)
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .poracodeContentCardBackground()
    .accessibilityElement(children: .contain)
    .sheet(isPresented: $showsPlanReview) {
      if let planText = planApproval?.planText {
        RichChatPlanReviewSheet(
          planText: planText,
          canSubmitRevision: canResolve && !isResolving && planApproval?.revisionOptionID != nil && conversation != nil,
          notes: $planNotes,
          overall: $planOverallFeedback,
          onSubmitRevision: { message in submitPlanRevision(message) }
        )
      }
    }
  }

  @ViewBuilder
  private var approvalControls: some View {
    ViewThatFits(in: .vertical) {
      requestContext.fixedSize(horizontal: false, vertical: true)
      scrollableContext
    }
    .frame(maxHeight: 128, alignment: .topLeading)
    let planFileTarget: ProjectWorkspaceFileTarget? = {
      guard let planFilePath = planApproval?.planFilePath, let projectLocation else { return nil }
      return RichChatProjectFileLink.target(planFilePath, in: projectLocation, markdown: true)
    }()
    if let planApproval, planApproval.planText != nil || (planFileTarget != nil && openProjectFile != nil) {
      HStack(spacing: 8) {
        Spacer(minLength: 0)
        if planApproval.planText != nil {
          Button {
            showsPlanReview = true
          } label: {
            HStack(spacing: 5) {
              Image(systemName: "text.badge.plus")
                .font(.caption)
              Text(RichChatStrings.reviewPlan)
              if !planNotes.isEmpty {
                Text(planNotes.count, format: .number)
                  .font(.caption2.weight(.semibold).monospacedDigit())
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1)
                  .background(Color.primary.opacity(0.14), in: Capsule())
              }
            }
          }
          .poracodeSurfaceButtonStyle()
          .controlSize(.small)
          .disabled(isResolving)
          .accessibilityIdentifier("native-e2e.request.review-plan")
        }
        if let planFileTarget, let openProjectFile {
          Button {
            openProjectFile(planFileTarget)
          } label: {
            Label(RichChatStrings.openPlan, systemImage: "doc.text")
          }
          .poracodeSurfaceButtonStyle()
          .controlSize(.small)
          .accessibilityIdentifier("native-e2e.request.open-plan")
        }
      }
    }
    if request.payload.multiSelect == true {
      ForEach(options, id: \.optionID) { option in
        Toggle(isOn: selectionBinding(for: option.optionID)) {
          optionLabel(option)
        }
        .toggleStyle(.button)
        .tint(.primary)
        .disabled(!canResolve)
      }
      HStack {
        Spacer(minLength: 0)
        Button(RichChatStrings.value("rich_chat_submit", "Submit")) {
          resolve(Array(selected))
        }
        .poracodeGlassButtonStyle()
        .disabled(!canResolve || selected.isEmpty || isResolving)
      }
    } else {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { optionButtons }
        VStack(alignment: .trailing, spacing: 8) { optionButtons }
      }
      .frame(maxWidth: .infinity, alignment: .trailing)
    }
  }

  @ViewBuilder
  private var scrollableContext: some View {
    let content = ScrollView { requestContext }
      .accessibilityIdentifier("native-e2e.request.context")
    if #available(iOS 18.0, *) {
      content
        .defaultScrollAnchor(
          UnitPoint(x: 0.5, y: controller.readingProgress[cardID] ?? 0), for: .initialOffset
        )
        .onScrollGeometryChange(for: CGFloat?.self) { geometry in
          let insets = geometry.contentInsets
          let range = geometry.contentSize.height + insets.top + insets.bottom - geometry.containerSize.height
          guard range > 0 else { return nil }
          return min(1, max(0, (geometry.contentOffset.y + insets.top) / range))
        } action: { _, progress in
          if let progress { controller.readingProgress[cardID] = progress }
        }
    } else {
      content
    }
  }

  private var showsDetails: Binding<Bool> {
    Binding(
      get: { controller.expandedDetails.contains(cardID) },
      set: { expanded in
        if expanded { controller.expandedDetails.insert(cardID) }
        else { controller.expandedDetails.remove(cardID) }
      }
    )
  }

  private var requestContext: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(request.payload.summary)
        .poracodeChatText(.body, weight: .semibold)
        .textSelection(.enabled)
      if let details = request.payload.details {
        DisclosureGroup(
          RichChatStrings.showDetails,
          isExpanded: showsDetails
        ) {
          Text(detailsText(details))
            .poracodeChatText(.command)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        }
        .accessibilityIdentifier("native-e2e.request.details")
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private var optionButtons: some View {
    ForEach(options, id: \.optionID) { option in
      if option.optionID == options.first?.optionID {
        Button(option.label) { resolve([option.optionID]) }
          .poracodeGlassButtonStyle()
          .disabled(!canResolve || isResolving)
          .accessibilityIdentifier("native-e2e.request.option.\(option.optionID)")
      } else {
        Button(option.label) { resolve([option.optionID]) }
          .poracodeSurfaceButtonStyle()
          .disabled(!canResolve || isResolving)
          .accessibilityIdentifier("native-e2e.request.option.\(option.optionID)")
      }
    }
  }

  private var options: [RichRequestOption] {
    request.payload.options ?? [
      RichRequestOption(optionID: "allow", label: RichChatStrings.allow, description: nil),
      RichRequestOption(optionID: "deny", label: RichChatStrings.deny, description: nil),
    ]
  }

  private var isResolving: Bool {
    controller.state.resolvingRequestID != nil
  }

  private func optionLabel(_ option: RichRequestOption) -> some View {
    VStack(alignment: .leading) {
      Text(option.label)
      if let description = option.description {
        Text(description).poracodeChatText(.metadata).foregroundStyle(.secondary)
      }
    }
  }

  private func selectionBinding(for optionID: String) -> Binding<Bool> {
    Binding(
      get: { selected.contains(optionID) },
      set: { enabled in
        if enabled { selected.insert(optionID) } else { selected.remove(optionID) }
      }
    )
  }

  private func resolve(_ optionIDs: [String]) {
    guard
      let resolution = RichChatPresentation.requestResolution(
        request: request,
        optionIDs: optionIDs
      )
    else { return }
    Task { await controller.resolve(resolution, request: request) }
  }

  private func submitPlanRevision(_ message: String) {
    guard let optionID = planApproval?.revisionOptionID,
      let resolution = RichChatPresentation.requestResolution(request: request, optionIDs: [optionID])
    else { return }
    showsPlanReview = false
    Task {
      let resolved = await controller.resolve(resolution, request: request)
      guard resolved else { return }
      planNotes = []
      planOverallFeedback = ""
      if let conversation, !message.isEmpty {
        let input = RichChatSendInput(
          prompt: message,
          config: config,
          segments: nil,
          userMessageItemID: "user-\(UUID().uuidString.lowercased())"
        )
        _ = await conversation.send(input)
      }
    }
  }

  private func detailsText(_ value: RichJSON) -> String {
    guard let data = try? JSONEncoder().encode(value),
      let object = try? JSONSerialization.jsonObject(with: data),
      let rendered = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]),
      let text = String(data: rendered, encoding: .utf8)
    else { return "" }
    return String(text.prefix(2_000))
  }
}

private struct RichChatPlanReviewSheet: View {
  let planText: String
  let canSubmitRevision: Bool
  @Binding var notes: [RichChatPlanLineNote]
  @Binding var overall: String
  let onSubmitRevision: (String) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var activeLine: Int?
  @State private var draftNoteText = ""
  @State private var editingNoteID: UUID?

  private var planLines: [String] {
    planText.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
  }

  private var composedFeedback: String {
    RichChatPlanFeedbackFormatter.format(planText: planText, notes: notes, overall: overall)
  }

  var body: some View {
    PoracodeDismissibleSheet(
      title: RichChatStrings.reviewPlan,
      dismissTitle: RichChatStrings.done,
      presentation: .form
    ) {
      VStack(spacing: 0) {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(Array(planLines.enumerated()), id: \.offset) { index, line in
              let lineNumber = index + 1
              let lineNotes = notes.filter { $0.lineNumber == lineNumber && $0.id != editingNoteID }
              let isActive = activeLine == lineNumber
              VStack(alignment: .leading, spacing: 6) {
                Button {
                  if isActive {
                    activeLine = nil
                    draftNoteText = ""
                    editingNoteID = nil
                  } else {
                    activeLine = lineNumber
                    draftNoteText = ""
                    editingNoteID = nil
                  }
                } label: {
                  HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text("\(lineNumber)")
                      .font(.caption2.monospacedDigit())
                      .foregroundStyle(isActive || !lineNotes.isEmpty ? Color.primary : .secondary)
                      .frame(width: 28, alignment: .trailing)
                    Text(line.isEmpty ? " " : line)
                      .font(.caption.monospaced())
                      .foregroundStyle(.primary)
                      .frame(maxWidth: .infinity, alignment: .leading)
                  }
                  .padding(.vertical, 3)
                  .padding(.horizontal, 8)
                  .background(
                    isActive
                      ? Color.primary.opacity(0.10)
                      : (!lineNotes.isEmpty ? Color.primary.opacity(0.05) : .clear),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                  )
                }
                .buttonStyle(.plain)

                ForEach(lineNotes) { note in
                  HStack(alignment: .top, spacing: 8) {
                    Text(note.text)
                      .font(.caption)
                      .foregroundStyle(.primary)
                      .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                      activeLine = note.lineNumber
                      draftNoteText = note.text
                      editingNoteID = note.id
                    } label: {
                      Image(systemName: "pencil")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    Button {
                      notes.removeAll { $0.id == note.id }
                    } label: {
                      Image(systemName: "trash")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                  }
                  .padding(8)
                  .padding(.leading, 32)
                  .poracodeContentCardBackground()
                }

                if isActive {
                  VStack(alignment: .leading, spacing: 6) {
                    TextField(RichChatStrings.planAddNote, text: $draftNoteText, axis: .vertical)
                      .font(.caption)
                      .lineLimit(1...4)
                      .padding(8)
                      .poracodeInputSurface(in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    HStack(spacing: 8) {
                      Button(RichChatStrings.save) { saveDraftNote(lineNumber: lineNumber) }
                        .poracodeGlassButtonStyle()
                        .controlSize(.small)
                        .disabled(draftNoteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                      Button(RichChatStrings.cancel) {
                        activeLine = nil
                        draftNoteText = ""
                        editingNoteID = nil
                      }
                      .poracodeSurfaceButtonStyle()
                      .controlSize(.small)
                    }
                  }
                  .padding(.leading, 36)
                  .padding(.trailing, 8)
                  .padding(.bottom, 4)
                }
              }
            }
          }
          .padding(12)
        }

        Divider().opacity(0.45)

        VStack(alignment: .leading, spacing: 8) {
          TextField(RichChatStrings.planOverallFeedback, text: $overall, axis: .vertical)
            .font(.subheadline)
            .lineLimit(1...3)
            .padding(10)
            .poracodeInputSurface(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          Button {
            onSubmitRevision(composedFeedback)
            dismiss()
          } label: {
            Text(RichChatStrings.requestRevision)
              .frame(maxWidth: .infinity)
          }
          .poracodeGlassButtonStyle()
          .disabled(!canSubmitRevision || composedFeedback.isEmpty)
          .accessibilityIdentifier("native-e2e.plan-review.submit")
        }
        .padding(12)
      }
    }
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
  }

  private func saveDraftNote(lineNumber: Int) {
    let trimmed = draftNoteText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    if let editingNoteID, let index = notes.firstIndex(where: { $0.id == editingNoteID }) {
      notes[index].text = trimmed
    } else {
      notes.append(RichChatPlanLineNote(lineNumber: lineNumber, text: trimmed))
    }
    activeLine = nil
    draftNoteText = ""
    editingNoteID = nil
  }
}
