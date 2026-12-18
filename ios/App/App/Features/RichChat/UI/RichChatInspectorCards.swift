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

/// Authoritative context-window occupancy for the selected thread. Renders only
/// when the desktop reported a usable window; it never estimates token counts.
struct RichChatContextIndicator: View {
  let usage: RichContextUsage?
  var showsHeader = true

  var body: some View {
    let summary = RichChatPresentation.contextUsage(usage)
    let breakdown = usage?.breakdown ?? []
    if summary != nil || !breakdown.isEmpty {
      VStack(alignment: .leading, spacing: 5) {
        if showsHeader {
          HStack(spacing: 8) {
            Text(RichChatStrings.contextWindow)
              .poracodeChatText(.metadata, weight: .semibold)
            Spacer(minLength: 0)
            if let summary {
              Text(headline(summary))
                .font(.footnote.monospacedDigit())
                .foregroundStyle(.secondary)
            }
          }
        }
        if let percent = summary?.percent {
          ProgressView(value: Double(percent), total: 100)
            .progressViewStyle(.linear)
            .tint(.primary)
        }
        if let summary, let used = summary.usedTokens {
          Text(RichChatStrings.contextTokens(used: used, maxTokens: summary.maxTokens))
            .font(.caption2.monospacedDigit())
            .foregroundStyle(.secondary)
        }
        ForEach(Array(breakdown.enumerated()), id: \.offset) { _, entry in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(entry.label)
              .poracodeChatText(.metadata)
              .frame(maxWidth: .infinity, alignment: .leading)
            Text(entry.tokens.formatted())
              .font(.caption.monospacedDigit())
              .foregroundStyle(.secondary)
          }
          .accessibilityElement(children: .combine)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .accessibilityElement(children: .contain)
    }
  }

  private func headline(_ summary: RichContextUsagePresentation) -> String {
    guard let percent = summary.percent else { return RichChatStrings.contextUsageUnknown }
    return RichChatStrings.contextPercent(percent)
  }
}
