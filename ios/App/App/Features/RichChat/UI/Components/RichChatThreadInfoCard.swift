import SwiftUI
import UIKit

struct RichChatThreadInfoRow: Equatable, Identifiable {
  let id: String
  let label: String
  let value: String
  let mono: Bool
  let stacked: Bool
  let copyable: Bool
}

/// Thread/workspace metadata mirroring Desktop's `useThreadWorkspaceInfo` order
/// and layout (Workspace, Branch, Session ID, Path, Worktree).
struct RichChatThreadInfoPresentation: Equatable {
  let rows: [RichChatThreadInfoRow]
  let collapsedSummaryText: String?
  let collapsedSummaryIsBranch: Bool

  init(
    thread: RemoteThread?,
    project: RemoteProject?,
    projectLocation: ProjectLocation?,
    gitSummary: GitThreadSummary?
  ) {
    let resolvedWorkspace: String? = {
      guard let name = project?.name.trimmingCharacters(in: .whitespacesAndNewlines),
        !name.isEmpty else { return nil }
      return name
    }()

    let resolvedBranch: String? = {
      if let branch = gitSummary?.branch, !branch.isEmpty { return branch }
      if let branch = thread?.worktreeBranch, !branch.isEmpty { return branch }
      return nil
    }()

    let resolvedSessionID: String? = {
      guard let sessionID = thread?.sessionRef?.providerSessionID, !sessionID.isEmpty else {
        return nil
      }
      return sessionID
    }()

    let resolvedPath: String? = {
      if let path = project?.location.displayPath, !path.isEmpty { return path }
      if let path = projectLocation?.displayPath, !path.isEmpty { return path }
      return nil
    }()

    let resolvedWorktree: String? = {
      guard let worktree = thread?.worktreePath, !worktree.isEmpty else { return nil }
      return worktree
    }()

    var entries: [RichChatThreadInfoRow] = []
    if let resolvedWorkspace {
      entries.append(.init(
        id: "workspace",
        label: HomeStrings.threadInfoWorkspace,
        value: resolvedWorkspace,
        mono: false,
        stacked: false,
        copyable: false
      ))
    }
    if let resolvedBranch {
      entries.append(.init(
        id: "branch",
        label: HomeStrings.branch,
        value: resolvedBranch,
        mono: true,
        stacked: false,
        copyable: true
      ))
    }
    if let resolvedSessionID {
      entries.append(.init(
        id: "sessionId",
        label: HomeStrings.threadInfoSessionID,
        value: resolvedSessionID,
        mono: true,
        stacked: false,
        copyable: true
      ))
    }
    if let resolvedPath {
      entries.append(.init(
        id: "path",
        label: HomeStrings.threadInfoPath,
        value: resolvedPath,
        mono: true,
        stacked: true,
        copyable: true
      ))
    }
    if let resolvedWorktree {
      entries.append(.init(
        id: "worktree",
        label: HomeStrings.worktree,
        value: resolvedWorktree,
        mono: true,
        stacked: true,
        copyable: true
      ))
    }

    self.rows = entries
    if let resolvedBranch {
      self.collapsedSummaryText = resolvedBranch
      self.collapsedSummaryIsBranch = true
    } else {
      self.collapsedSummaryText = resolvedWorkspace
      self.collapsedSummaryIsBranch = false
    }
  }
}

struct RichChatThreadInfoSummaryPill: View {
  let text: String
  let isBranch: Bool
  @Environment(\.poracodePalette) private var palette

  var body: some View {
    HStack(spacing: 4) {
      if isBranch {
        RichChatIcon(.gitBranch)
          .foregroundStyle(.secondary.opacity(0.85))
      }
      Text(text)
        .font(isBranch ? .caption2.monospaced() : .caption2)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .padding(.horizontal, 7)
    .padding(.vertical, 3)
    .background(Color.primary.opacity(0.045), in: Capsule())
    .overlay {
      Capsule().strokeBorder(palette.border, lineWidth: 0.75)
    }
    .frame(maxWidth: 176, alignment: .trailing)
  }
}

struct RichChatThreadInfoCard: View {
  let thread: RemoteThread?
  let project: RemoteProject?
  let projectLocation: ProjectLocation?
  let gitSummary: GitThreadSummary?
  var embedded = false

  @State private var isExpanded = true

  private var presentation: RichChatThreadInfoPresentation {
    RichChatThreadInfoPresentation(
      thread: thread,
      project: project,
      projectLocation: projectLocation,
      gitSummary: gitSummary
    )
  }

  var body: some View {
    let model = presentation
    if !model.rows.isEmpty {
      VStack(alignment: .leading, spacing: 0) {
        if !embedded {
          Button {
            withAnimation(.snappy(duration: 0.2)) {
              isExpanded.toggle()
            }
          } label: {
            HStack(spacing: 8) {
              Image(systemName: "folder")
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
              Text(HomeStrings.threadInfo)
                .poracodeChatText(.metadata, weight: .semibold)
                .foregroundStyle(.primary)
                .lineLimit(1)
              Spacer(minLength: 6)
              if !isExpanded, let summaryText = model.collapsedSummaryText {
                RichChatThreadInfoSummaryPill(
                  text: summaryText,
                  isBranch: model.collapsedSummaryIsBranch
                )
              }
              Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            }
            .frame(minHeight: 44)
            .padding(.horizontal, 12)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          if isExpanded {
            Divider().opacity(0.45)
          }
        }

        if embedded || isExpanded {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(model.rows.enumerated()), id: \.element.id) { index, row in
              if index > 0 {
                Divider().opacity(0.45)
              }
              rowView(row, isFirst: index == 0, isLast: index == model.rows.count - 1)
            }
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .poracodeContentCardBackground(enabled: !embedded)
    }
  }

  @ViewBuilder
  private func rowView(_ row: RichChatThreadInfoRow, isFirst: Bool, isLast: Bool) -> some View {
    Group {
      if row.stacked {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 8) {
            Text(row.label)
              .font(.caption)
              .foregroundStyle(.secondary)
            Spacer(minLength: 4)
            if row.copyable {
              RichChatCopyValueButton(value: row.value)
            }
          }
          Text(row.value)
            .font(.caption.monospaced())
            .foregroundStyle(.primary.opacity(0.9))
            .lineSpacing(2)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        HStack(alignment: .center, spacing: 10) {
          Text(row.label)
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: true, vertical: false)
          Spacer(minLength: 4)
          HStack(spacing: 4) {
            Text(row.value)
              .font(row.mono ? .caption.monospaced() : .caption.weight(.medium))
              .foregroundStyle(.primary)
              .lineLimit(1)
              .truncationMode(.tail)
              .textSelection(.enabled)
            if row.copyable {
              RichChatCopyValueButton(value: row.value)
            }
          }
        }
      }
    }
    .padding(.top, isFirst ? 0 : 6)
    .padding(.bottom, isLast ? 0 : 6)
  }
}

private struct RichChatCopyValueButton: View {
  let value: String
  @State private var copied = false
  @State private var resetTask: Task<Void, Never>?

  var body: some View {
    Button {
      UIPasteboard.general.string = value
      copied = true
      resetTask?.cancel()
      resetTask = Task {
        try? await Task.sleep(for: .milliseconds(1500))
        guard !Task.isCancelled else { return }
        copied = false
      }
    } label: {
      Group {
        if copied {
          Image(systemName: "checkmark")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(.primary)
        } else {
          RichChatIcon(.copy)
            .foregroundStyle(.secondary)
        }
      }
      .frame(width: 24, height: 24)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(copied ? PortForwardingStrings.copied : SettingsIntegrationsStrings.copy)
    .onDisappear { resetTask?.cancel() }
  }
}
