import Foundation
import SwiftUI

// MARK: - Media Lease Client (`file-media-*` & `environment-media-*`)

enum EditorMediaLeaseWire {
  static let routeIds: [String] = [
    "file-media-ticket",
    "file-media",
    "file-media-release",
    "file-media-renew",
    "environment-media-ticket",
    "environment-media-release",
    "environment-media-renew",
  ]

  static func mintFileMediaTicket(path: String, projectLocation: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    let body = try JSONSerialization.data(withJSONObject: ["path": path, "projectLocation": projectLocation])
    let data = try await api.requestData(path: "/api/files/media/ticket", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func renewFileMediaTicket(ticket: String, api: RemoteAPIClient) async throws -> [String: Any] {
    let body = try JSONSerialization.data(withJSONObject: ["ticket": ticket])
    let data = try await api.requestData(path: "/api/files/media/renew", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func releaseFileMediaTicket(ticket: String, api: RemoteAPIClient) async throws {
    let body = try JSONSerialization.data(withJSONObject: ["ticket": ticket])
    _ = try await api.requestData(path: "/api/files/media/release", method: "POST", jsonBody: body)
  }

  static func mintEnvironmentMediaTicket(environmentId: String, path: String, api: RemoteAPIClient) async throws -> [String: Any] {
    let encoded = environmentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? environmentId
    let body = try JSONSerialization.data(withJSONObject: ["path": path])
    let data = try await api.requestData(path: "/api/environments/\(encoded)/media/ticket", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func renewEnvironmentMediaTicket(environmentId: String, ticket: String, api: RemoteAPIClient) async throws -> [String: Any] {
    let encoded = environmentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? environmentId
    let body = try JSONSerialization.data(withJSONObject: ["ticket": ticket])
    let data = try await api.requestData(path: "/api/environments/\(encoded)/media/renew", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }

  static func releaseEnvironmentMediaTicket(environmentId: String, ticket: String, api: RemoteAPIClient) async throws {
    let encoded = environmentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? environmentId
    let body = try JSONSerialization.data(withJSONObject: ["ticket": ticket])
    _ = try await api.requestData(path: "/api/environments/\(encoded)/media/release", method: "POST", jsonBody: body)
  }
}

// MARK: - Rich File Editor Helpers: Merge Conflicts, Find/Replace, Multi-Tab Bar

struct MergeConflictHunk: Identifiable, Equatable {
  let id: Int
  let range: Range<String.Index>
  let currentLabel: String
  let currentText: String
  let incomingLabel: String
  let incomingText: String
}

enum MergeConflictResolver {
  enum Choice { case current, incoming, both }

  static func findHunks(in source: String) -> [MergeConflictHunk] {
    var hunks: [MergeConflictHunk] = []
    var cursor = source.startIndex
    var idx = 0
    while cursor < source.endIndex {
      guard let start = source.range(of: "<<<<<<<", range: cursor..<source.endIndex),
        let mid = source.range(of: "\n=======\n", range: start.upperBound..<source.endIndex),
        let endMarker = source.range(of: "\n>>>>>>>", range: mid.upperBound..<source.endIndex)
      else { break }
      let lineEnd = source[endMarker.upperBound...].firstIndex(of: "\n") ?? source.endIndex
      let firstNewline = source[start.upperBound..<mid.lowerBound].firstIndex(of: "\n") ?? mid.lowerBound
      let currentLabel = String(source[start.upperBound..<firstNewline]).trimmingCharacters(in: .whitespaces)
      let currentBodyStart = firstNewline < mid.lowerBound ? source.index(after: firstNewline) : mid.lowerBound
      let currentText = String(source[currentBodyStart..<mid.lowerBound])
      let incomingText = String(source[mid.upperBound..<endMarker.lowerBound])
      let incomingLabel = String(source[endMarker.upperBound..<lineEnd]).trimmingCharacters(in: .whitespaces)
      let fullEnd = lineEnd < source.endIndex ? source.index(after: lineEnd) : lineEnd
      hunks.append(MergeConflictHunk(
        id: idx,
        range: start.lowerBound..<fullEnd,
        currentLabel: currentLabel,
        currentText: currentText,
        incomingLabel: incomingLabel,
        incomingText: incomingText
      ))
      idx += 1
      cursor = fullEnd
    }
    return hunks
  }

  static func resolve(in source: String, hunk: MergeConflictHunk, choice: Choice) -> String {
    let replacement: String
    switch choice {
    case .current: replacement = hunk.currentText + "\n"
    case .incoming: replacement = hunk.incomingText + "\n"
    case .both: replacement = hunk.currentText + "\n" + hunk.incomingText + "\n"
    }
    var copy = source
    copy.replaceSubrange(hunk.range, with: replacement)
    return copy
  }
}

struct EditorMultiTabStrip: View {
  @Environment(\.poracodePalette) private var palette
  let openPaths: [String]
  let activePath: String?
  let dirtyPaths: Set<String>
  let onSelect: (String) -> Void
  let onClose: (String) -> Void

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(openPaths, id: \.self) { path in
          let active = path == activePath
          let name = (path as NSString).lastPathComponent
          HStack(spacing: 2) {
            Button { onSelect(path) } label: {
              Text(dirtyPaths.contains(path) ? "• \(name)" : name)
                .font(.caption.weight(active ? .semibold : .regular))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .padding(.leading, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(active ? .isSelected : [])
            Button { onClose(path) } label: {
              Image(systemName: "xmark")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(ProjectWorkspaceStrings.closeTab)
          }
          .background(
            active ? Color.primary.opacity(0.16) : palette.surface,
            in: Capsule()
          )
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 4)
    }
  }
}

struct EditorFindReplaceBar: View {
  @Environment(\.poracodePalette) private var palette
  @Binding var query: String
  @Binding var replacement: String
  let matchCount: Int
  let onReplaceAll: () -> Void
  let onClose: () -> Void

  var body: some View {
    VStack(spacing: 8) {
      HStack(spacing: 8) {
        TextField(ProjectWorkspaceStrings.findPlaceholder, text: $query)
          .textFieldStyle(.plain)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .font(.callout)
          .padding(.horizontal, 10)
          .frame(minHeight: 36)
          .poracodeInputSurface()
        Text("\(matchCount)")
          .font(.caption.monospacedDigit())
          .foregroundStyle(.secondary)
        Button(action: onClose) {
          Image(systemName: "xmark")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(StateViewStrings.dismiss)
      }
      HStack(spacing: 8) {
        TextField(ProjectWorkspaceStrings.replacePlaceholder, text: $replacement)
          .textFieldStyle(.plain)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .font(.callout)
          .padding(.horizontal, 10)
          .frame(minHeight: 36)
          .poracodeInputSurface()
        Button(ProjectWorkspaceStrings.replaceAll, action: onReplaceAll)
          .font(.caption.weight(.medium))
          .poracodeSurfaceButtonStyle()
          .disabled(query.isEmpty || matchCount == 0)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(palette.surface)
    .overlay(alignment: .bottom) { Divider() }
  }
}

// MARK: - Scoped PR/Forge Operations & PR Ask-AI Chat

enum ScopedForgeReviewWire {
  static let prWatchScopedUpsertRouteId = "pr-watch-scoped-upsert"

  static func listPullRequestsInState(
    projectLocation: [String: Any],
    state: String,
    api: RemoteAPIClient
  ) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(
      procedure: "forgeListPullRequestsInState",
      payload: ["projectLocation": projectLocation, "state": state],
      api: api
    )
  }

  static func getPrCommitDiff(
    projectLocation: [String: Any],
    prNumber: Int,
    commitSha: String,
    api: RemoteAPIClient
  ) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(
      procedure: "forgeGetPrCommitDiff",
      payload: ["projectLocation": projectLocation, "number": prNumber, "sha": commitSha],
      api: api
    )
  }

  static func setPrReaction(
    projectLocation: [String: Any],
    commentId: String,
    reaction: String,
    active: Bool,
    api: RemoteAPIClient
  ) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(
      procedure: "forgeSetPrReaction",
      payload: [
        "projectLocation": projectLocation,
        "commentId": commentId,
        "reaction": reaction,
        "active": active,
      ],
      api: api
    )
  }

  static func submitPrReviewDraft(
    projectLocation: [String: Any],
    prNumber: Int,
    event: String,
    bodyText: String,
    comments: [[String: Any]],
    api: RemoteAPIClient
  ) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(
      procedure: "forgeSubmitPrReviewDraft",
      payload: [
        "projectLocation": projectLocation,
        "number": prNumber,
        "event": event,
        "body": bodyText,
        "comments": comments,
      ],
      api: api
    )
  }

  static func pollPullRequests(projectLocation: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    try await HostAgentRegistryWire.call(
      procedure: "ghPollPullRequests",
      payload: ["projectLocation": projectLocation],
      api: api
    )
  }

  static func upsertScopedPrWatch(payload: [String: Any], api: RemoteAPIClient) async throws -> [String: Any] {
    let body = try JSONSerialization.data(withJSONObject: payload)
    let data = try await api.requestData(path: "/api/pr-watch/scoped", method: "POST", jsonBody: body)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
  }
}

struct PullRequestAskAiSheet: View {
  @Environment(\.poracodePalette) private var palette
  let prTitle: String
  let prNumber: Int
  let onAsk: (String) async -> String?
  @Environment(\.dismiss) private var dismiss
  @State private var prompt = ""
  @State private var messages: [(isUser: Bool, text: String)] = []
  @State private var sending = false

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        List(Array(messages.enumerated()), id: \.offset) { _, msg in
          HStack {
            if msg.isUser { Spacer() }
            Text(msg.text)
              .font(.footnote)
              .foregroundStyle(.primary)
              .padding(10)
              .background(
                msg.isUser ? palette.contentSurface : palette.surface,
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
              )
            if !msg.isUser { Spacer() }
          }
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .poracodeThemeBackground(palette.background)
        .scrollDismissesKeyboard(.interactively)
        HStack(spacing: 8) {
          TextField(ProjectWorkspaceStrings.askAiPlaceholder(prNumber), text: $prompt)
            .textFieldStyle(.plain)
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .poracodeInputSurface()
          Button(ProjectWorkspaceStrings.askAiAction) {
            let question = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !question.isEmpty, !sending else { return }
            prompt = ""
            messages.append((true, question))
            sending = true
            Task {
              let answer = await onAsk(question) ?? ProjectWorkspaceStrings.askAiUnavailable
              messages.append((false, answer))
              sending = false
            }
          }
          .poracodeSurfaceButtonStyle()
          .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
        }
        .padding(12)
        .background(palette.surface)
      }
      .navigationTitle(ProjectWorkspaceStrings.askAiTitle(prNumber))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(StateViewStrings.done, systemImage: "checkmark") { dismiss() }
        }
      }
    }
    .tint(.primary)
    .poracodeFormSheetSizing()
  }
}

// MARK: - Git AI Ergonomics & Multi-Tab Terminal Strip

struct GitReviewAiActionBar: View {
  let hasConflicts: Bool
  let busy: Bool
  let onGenerateCommitMessage: () -> Void
  let onCommitAndPush: () -> Void
  let onCommitPushAndPr: () -> Void
  let onFixConflictsInAgent: () -> Void

  var body: some View {
    VStack(spacing: 8) {
      HStack(spacing: 8) {
        Button(
          ProjectWorkspaceStrings.aiCommitMessage,
          systemImage: "sparkles",
          action: onGenerateCommitMessage
        )
          .poracodeSurfaceButtonStyle()
          .disabled(busy)
        Button(ProjectWorkspaceStrings.commitAndPush, action: onCommitAndPush)
          .poracodeSurfaceButtonStyle()
          .disabled(busy)
        Button(ProjectWorkspaceStrings.commitPushPr, action: onCommitPushAndPr)
          .poracodeSurfaceButtonStyle()
          .disabled(busy)
      }
      if hasConflicts {
        Button(
          ProjectWorkspaceStrings.fixConflictsInAgent,
          systemImage: "sparkles",
          action: onFixConflictsInAgent
        )
          .poracodeSurfaceButtonStyle()
          .frame(maxWidth: .infinity)
          .disabled(busy)
      }
    }
    .font(.caption.weight(.medium))
  }
}

struct TerminalTabDescriptor: Identifiable, Equatable {
  let id: String
  let title: String
  let isRunning: Bool
  let isRunAction: Bool
}

struct TerminalMultiTabBar: View {
  @Environment(\.poracodePalette) private var palette
  let tabs: [TerminalTabDescriptor]
  let activeTabId: String
  @Binding var directKeyMode: Bool
  let onSelect: (String) -> Void
  let onClose: (String) -> Void
  let onAdd: () -> Void

  var body: some View {
    HStack(spacing: 6) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(tabs) { tab in
            let active = tab.id == activeTabId
            HStack(spacing: 2) {
              Button { onSelect(tab.id) } label: {
                HStack(spacing: 5) {
                  Circle()
                    .fill(tab.isRunning ? Color.green : Color.secondary.opacity(0.4))
                    .frame(width: 7, height: 7)
                  Text(tab.title)
                    .font(.caption.weight(active ? .semibold : .regular))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                }
                .padding(.leading, 10)
                .padding(.trailing, tabs.count > 1 ? 2 : 10)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityAddTraits(active ? .isSelected : [])
              if tabs.count > 1 {
                Button { onClose(tab.id) } label: {
                  Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(ProjectWorkspaceStrings.closeTab)
              }
            }
            .background(active ? Color.primary.opacity(0.18) : palette.surface, in: Capsule())
          }
        }
      }
      Button(action: onAdd) {
        Image(systemName: "plus")
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
      }
      .poracodeSurfaceButtonStyle()
      .controlSize(.small)
      .accessibilityLabel(ProjectWorkspaceStrings.newTerminalTab)
      Toggle(ProjectWorkspaceStrings.terminalRaw, isOn: $directKeyMode)
        .toggleStyle(.button)
        .tint(.primary)
        .controlSize(.small)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 4)
  }
}
