import SwiftUI

private struct ProjectShellTab: Identifiable {
  let id: UUID
  let number: Int
  let shell: ProjectShellTerminalSession
}

/// Contextual multi-tab shell terminal for one project location.
///
/// Reached from a project (its root) and from a GUI thread (its worktree
/// overlay when it has one), so every shell starts where the user is working.
struct ProjectShellTerminalView: View {
  @Bindable var session: AppSession
  let projectLocation: ProjectLocation
  let worktreePath: String?
  let initialCommand: String?
  let title: String?

  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.poracodeEmbeddedInInspector) private var embeddedInInspector
  @Environment(\.poracodePalette) private var palette
  @State private var tabs: [ProjectShellTab]
  @State private var activeTabID: UUID
  @State private var nextTabNumber = 2
  @State private var sentInitialCommand = false

  init(
    session: AppSession,
    projectLocation: ProjectLocation,
    worktreePath: String? = nil,
    initialCommand: String? = nil,
    title: String? = nil
  ) {
    self.session = session
    self.projectLocation = projectLocation
    self.worktreePath = worktreePath
    self.initialCommand = initialCommand
    self.title = title
    let firstID = UUID()
    let firstTab = ProjectShellTab(
      id: firstID,
      number: 1,
      shell: ProjectShellTerminalSession(suite: session.makeRichChatControllerSuite())
    )
    _tabs = State(initialValue: [firstTab])
    _activeTabID = State(initialValue: firstID)
  }

  private var activeTab: ProjectShellTab? {
    tabs.first { $0.id == activeTabID } ?? tabs.first
  }

  var body: some View {
    navigationWrappedContent
      .task(id: activationID) {
        if let tab = activeTab { startIfPossible(tab) }
      }
      .onChange(of: session.phase) { updateAccess() }
      .onChange(of: session.socketState) { updateAccess() }
      .onChange(of: activeTab?.shell.phase) { _, phase in
        guard phase == .live, let first = tabs.first, first.id == activeTab?.id else { return }
        sendInitialCommandIfNeeded(first)
      }
      .onChange(of: scenePhase) { _, phase in
        guard let access = session.currentRichChatAccess else { return }
        for tab in tabs {
          if phase == .background {
            tab.shell.enterBackground()
          } else if phase == .active {
            tab.shell.leaveBackground(access: access)
          }
        }
      }
      .onDisappear {
        for tab in tabs { tab.shell.end() }
      }
  }

  @ViewBuilder
  private var navigationWrappedContent: some View {
    if embeddedInInspector {
      VStack(spacing: 0) {
        tabBar
        Divider()
        activeContent
      }
    } else {
      VStack(spacing: 0) {
        if tabs.count > 1 {
          tabBar
          Divider()
        }
        activeContent
      }
      .navigationTitle(title ?? TerminalStrings.shellTitle)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .principal) {
          Text(title ?? TerminalStrings.shellTitle)
            .font(.headline)
            .foregroundStyle(.primary)
            .accessibilityAddTraits(.isHeader)
        }
        ToolbarItem(placement: .topBarTrailing) {
          PoracodeToolbarIconButton(
            title: TerminalStrings.newShellTab,
            systemImage: "plus"
          ) { addTab() }
          .disabled(!canOperate)
          .accessibilityIdentifier("native-e2e.terminal.new-tab")
        }
      }
    }
  }

  private var tabBar: some View {
    HStack(spacing: 6) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(tabs) { tab in
            tabChip(tab)
          }
        }
        .padding(.vertical, 4)
      }
      if embeddedInInspector {
        Button(action: addTab) {
          Image(systemName: "plus")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canOperate)
        .accessibilityLabel(TerminalStrings.newShellTab)
        .accessibilityIdentifier("native-e2e.terminal.new-tab")
      }
    }
    .padding(.leading, 12)
    .padding(.trailing, embeddedInInspector ? 4 : 12)
    .background(palette.surface)
  }

  private func tabChip(_ tab: ProjectShellTab) -> some View {
    let isActive = tab.id == activeTab?.id
    let label = TerminalStrings.shellTabTitle(tab.number)
    return HStack(spacing: 2) {
      Button {
        activeTabID = tab.id
      } label: {
        HStack(spacing: 6) {
          Circle()
            .fill(tab.shell.phase == .live ? Color.green : Color.secondary.opacity(0.45))
            .frame(width: 6, height: 6)
            .accessibilityHidden(true)
          Text(label)
            .font(.caption.weight(isActive ? .semibold : .regular))
            .foregroundStyle(isActive ? .primary : .secondary)
            .lineLimit(1)
        }
        .padding(.leading, 10)
        .padding(.trailing, tabs.count > 1 ? 4 : 10)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(isActive ? .isSelected : [])
      .poracodeRowActions {
        if tabs.count > 1 {
          Button(TerminalStrings.closeShellTab, systemImage: "xmark", role: .destructive) {
            closeTab(tab.id)
          }
        }
      }

      if tabs.count > 1 {
        Button {
          closeTab(tab.id)
        } label: {
          Image(systemName: "xmark")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(TerminalStrings.closeShellTab), \(label)")
      }
    }
    .background(
      isActive ? Color.primary.opacity(0.12) : palette.contentSurface,
      in: Capsule()
    )
    .frame(minHeight: 44)
  }

  @ViewBuilder
  private var activeContent: some View {
    if let tab = activeTab {
      content(for: tab)
        .id(tab.id)
    }
  }

  @ViewBuilder
  private func content(for tab: ProjectShellTab) -> some View {
    switch tab.shell.phase {
    case .idle:
      ContentUnavailableView {
        Label(TerminalStrings.shellTitle, systemImage: "terminal")
      } description: {
        Text(TerminalStrings.shellIdle)
      } actions: {
        Button(TerminalStrings.shellStart) { startIfPossible(tab) }
          .poracodeGlassButtonStyle()
          .disabled(session.currentRichChatAccess == nil)
      }
    case .starting:
      LoadingStateView(message: TerminalStrings.shellStarting)
    case .failed(let failure):
      ErrorStateView(
        message: RichChatStrings.failure(failure),
        retryTitle: TerminalStrings.shellRetry
      ) {
        startIfPossible(tab)
      }
    case .live:
      if let shellID = tab.shell.shellID {
        RichTerminalView(
          controller: tab.shell.terminal,
          terminalID: shellID,
          canOperate: canOperate,
          textSizeRole: .project
        )
      }
    }
  }

  private var canOperate: Bool {
    session.currentRichChatAccess?.controllerGate(.terminalOperate) == nil
  }

  /// Any host, generation, or location change restarts this surface from
  /// scratch rather than reusing a shell that belongs to another host.
  private var activationID: String {
    let lease = session.currentRichChatAccess?.lease
    return [
      lease?.connectionID.rawValue ?? "none",
      String(lease?.generation ?? 0),
      projectLocation.displayPath,
      worktreePath ?? "",
    ].joined(separator: ":")
  }

  private func addTab() {
    let tab = ProjectShellTab(
      id: UUID(),
      number: nextTabNumber,
      shell: ProjectShellTerminalSession(suite: session.makeRichChatControllerSuite())
    )
    nextTabNumber += 1
    tabs.append(tab)
    activeTabID = tab.id
    startIfPossible(tab)
  }

  private func closeTab(_ id: UUID) {
    guard tabs.count > 1, let index = tabs.firstIndex(where: { $0.id == id }) else { return }
    let removed = tabs.remove(at: index)
    removed.shell.end()
    if activeTabID == id {
      activeTabID = tabs[min(index, tabs.count - 1)].id
    }
  }

  private func startIfPossible(_ tab: ProjectShellTab) {
    guard scenePhase != .background,
      let access = session.currentRichChatAccess,
      access.controllerGate(.terminalOperate) == nil
    else { return }
    tab.shell.start(
      access: access,
      projectLocation: projectLocation,
      worktreePath: worktreePath,
      initialSize: nil
    )
  }

  private func updateAccess() {
    guard let access = session.currentRichChatAccess else {
      for tab in tabs { tab.shell.end() }
      return
    }
    for tab in tabs { tab.shell.updateAccess(access) }
  }

  private func sendInitialCommandIfNeeded(_ tab: ProjectShellTab) {
    guard !sentInitialCommand,
      canOperate,
      let initialCommand,
      !initialCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return }
    sentInitialCommand = true
    Task { await tab.shell.terminal.write(initialCommand + "\n") }
  }
}
