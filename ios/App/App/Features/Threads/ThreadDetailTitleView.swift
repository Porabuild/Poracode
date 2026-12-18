import SwiftUI

enum ThreadStatusPresentation {
  static func resolvedStatus(
    status: String,
    attention: String,
    hasBackgroundActivity: Bool
  ) -> String {
    if status == "error" || status == "inactive" || status == "launching" { return status }
    if status == "needs_approval" || attention == "needs_approval" {
      return "needs_approval"
    }
    if status == "needs_reply" || attention == "needs_reply" {
      return "needs_reply"
    }
    if status == "working" || attention == "working" { return "working" }
    if hasBackgroundActivity && (status == "finished" || status == "idle") {
      return "working"
    }
    return status
  }
}

/// Compact native navigation title matching the PWA thread header hierarchy:
/// provider state, thread title, project, and paired desktop. Tapping it opens
/// the status detail with native popover-to-sheet adaptation.
struct ThreadDetailTitleView: View {
  @Bindable var session: AppSession
  let thread: RemoteThread
  let project: RemoteProject
  var hasBackgroundActivity = false
  var foregroundIsOpen: Bool? = nil
  var showsProviderBadge = false

  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.poracodePalette) private var palette
  @State private var showsStatus = false

  private var isRegularWidth: Bool {
    horizontalSizeClass == .regular
  }

  var body: some View {
    Button {
      showsStatus = true
    } label: {
      HStack(spacing: isRegularWidth ? 8 : 6) {
        if showsProviderBadge { providerBadge }
        VStack(alignment: .leading, spacing: 1) {
          Text(thread.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
            .lineLimit(1)
          HStack(spacing: 4) {
            Text(project.name).lineLimit(1)
            if !hostLabel.isEmpty {
              PoracodeHostStatusGlyph(online: session.socketState == .online)
                .accessibilityHidden(true)
              Text(hostLabel).lineLimit(1)
            }
          }
          .font(.caption2)
          .foregroundStyle(.secondary)
          .lineLimit(1)
        }
      }
      .frame(
        maxWidth: isRegularWidth ? 540 : nil,
        minHeight: 44,
        alignment: .leading
      )
      .padding(.horizontal, isRegularWidth ? 4 : 0)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(thread.title), \(agentLabel), \(statusLabel), \(metadata)")
    .accessibilityValue(statusLabel)
    .accessibilityIdentifier("native-e2e.thread-status")
    .popover(isPresented: $showsStatus, arrowEdge: .top) {
      statusDetail
        .presentationCompactAdaptation(.sheet)
    }
  }

  private var providerBadge: some View {
    ZStack {
      Circle().fill(Color.secondary.opacity(0.12))
      HomeProviderIcon(kind: thread.agentKind)
        .foregroundStyle(.secondary)
        .frame(width: 13, height: 13)
    }
    .frame(width: 24, height: 24)
    .overlay(Circle().stroke(Color.secondary.opacity(0.2), lineWidth: 0.5))
    .overlay(alignment: .bottomTrailing) {
      if showsStatusIndicator {
        Circle()
          .fill(statusTint)
          .frame(width: 6, height: 6)
          .overlay(Circle().stroke(palette.surface, lineWidth: 1))
      }
    }
  }

  private var statusDetail: some View {
    PoracodeDismissibleSheet(
      title: thread.title,
      dismissTitle: SettingsUIStrings.done,
      presentation: .form,
      onDismiss: { showsStatus = false }
    ) {
      List {
        Section {
          LabeledContent(RemoteIntegrationsStrings.status, value: statusLabel)
          LabeledContent(
            ThreadLifecycleStrings.supportTitle,
            value: ThreadLifecycleStrings.supportSource(thread.threadStatusSource)
          )
          LabeledContent(HomeStrings.agent, value: agentLabel)
          LabeledContent(HomeStrings.project, value: project.name)
          if !hostLabel.isEmpty {
            LabeledContent(SettingsUIStrings.selectedHost, value: hostLabel)
          }
        } footer: {
          Text(ThreadLifecycleStrings.supportDescription(thread.threadStatusSource))
        }
        .poracodeGroupedRowSurface()
        if let error = thread.errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
          !error.isEmpty
        {
          Section {
            Text(error)
              .foregroundStyle(.red)
              .textSelection(.enabled)
          }
          .poracodeGroupedRowSurface()
        }
      }
      .poracodeGroupedListTheme()
      .poracodeDrawerListStyle()
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private var statusLabel: String {
    if WorkflowActivityPresentation.isWaitingForBackground(thread: thread, foregroundIsOpen: foregroundIsOpen,
      hasActivity: hasBackgroundActivity) { return WorkflowActivityStrings.waitingForBackground }
    return ThreadLifecycleStrings.status(resolvedStatus, hasSessionRef: thread.sessionRef != nil)
  }

  private var resolvedStatus: String {
    ThreadStatusPresentation.resolvedStatus(
      status: thread.status,
      attention: thread.attention,
      hasBackgroundActivity: hasBackgroundActivity
    )
  }

  private var agentLabel: String {
    session.state.replay.agentStatuses.ordered.first { $0.kind == thread.agentKind }?.label
      ?? thread.agentKind
  }

  private var hostLabel: String {
    guard let connectionID = session.selectedConnectionId else { return "" }
    let label = session.state.hosts.first { $0.connectionId == connectionID }?.label ?? ""
    return HomeDeviceName.display(label)
  }

  private var metadata: String {
    guard !hostLabel.isEmpty else { return project.name }
    return HomeStrings.projectOnHost(project.name, hostLabel)
  }

  private var statusTint: Color {
    if thread.isDone { return .secondary }
    switch resolvedStatus {
    case "working", "launching": return .green
    case "needs_approval", "needs_reply": return .orange
    case "error": return .red
    case "finished": return .indigo
    case "inactive": return .secondary
    default: return .primary
    }
  }

  private var showsStatusIndicator: Bool {
    ["working", "launching", "needs_approval", "needs_reply", "error"].contains(resolvedStatus)
  }
}
