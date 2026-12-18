import SwiftUI

enum StateViewStrings {
  static let loading = String(localized: "common.state.loading", defaultValue: "Loading…")
  static let errorTitle = String(
    localized: "common.error.title", defaultValue: "Something went wrong"
  )
  static let retry = String(localized: "common.action.retry", defaultValue: "Try Again")
  static let done = String(localized: "common.action.done", defaultValue: "Done")
  static let dismiss = String(localized: "common.action.dismiss", defaultValue: "Dismiss")
  static let socketIdle = String(localized: "common.socket.idle", defaultValue: "Idle")
  static let socketConnecting = String(
    localized: "common.socket.connecting", defaultValue: "Connecting"
  )
  static let socketOnline = String(localized: "common.socket.online", defaultValue: "Live")
  static let socketReconnecting = String(
    localized: "common.socket.reconnecting", defaultValue: "Reconnecting"
  )
  static let socketSuspended = String(localized: "common.socket.suspended", defaultValue: "Paused")
  static let socketFailed = String(localized: "common.socket.failed", defaultValue: "Offline")

  static func socketAccessibility(_ status: String) -> String {
    String(
      format: String(
        localized: "common.socket.accessibility",
        defaultValue: "Connection %@"
      ),
      status
    )
  }
}

struct LoadingStateView: View {
  var message: String = StateViewStrings.loading

  var body: some View {
    VStack(spacing: 12) {
      ProgressView()
        .controlSize(.large)
      Text(message)
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(message)
  }
}

struct EmptyStateView: View {
  let title: String
  var systemImage: String = "tray"
  var description: String?
  var actionTitle: String? = nil
  var action: (() -> Void)? = nil

  var body: some View {
    Group {
      if let actionTitle, let action {
        ContentUnavailableView {
          Label(title, systemImage: systemImage)
        } description: {
          if let description {
            Text(description)
          }
        } actions: {
          Button(actionTitle, action: action)
            .poracodeGlassButtonStyle()
            .accessibilityLabel(actionTitle)
        }
        .accessibilityElement(children: .contain)
      } else {
        ContentUnavailableView {
          Label(title, systemImage: systemImage)
        } description: {
          if let description {
            Text(description)
          }
        }
        .accessibilityElement(children: .combine)
      }
    }
  }
}

struct ErrorStateView: View {
  let message: String
  var title: String = StateViewStrings.errorTitle
  var systemImage: String = "exclamationmark.triangle"
  var retryTitle: String = StateViewStrings.retry
  var retry: (() -> Void)?

  var body: some View {
    ContentUnavailableView {
      Label(title, systemImage: systemImage)
    } description: {
      Text(message)
    } actions: {
      if let retry {
        Button(retryTitle, action: retry)
          .poracodeGlassButtonStyle()
          .accessibilityLabel(retryTitle)
      }
    }
  }
}

struct SocketStatusBadge: View {
  let state: RemoteWebSocketClient.ConnectionState

  var body: some View {
    HStack(spacing: 6) {
      Circle()
        .fill(color)
        .frame(width: 8, height: 8)
      Text(label)
        .font(.caption)
        .foregroundStyle(.secondary)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(StateViewStrings.socketAccessibility(label))
  }

  private var label: String {
    switch state {
    case .idle: return StateViewStrings.socketIdle
    case .connecting: return StateViewStrings.socketConnecting
    case .online: return StateViewStrings.socketOnline
    case .reconnecting: return StateViewStrings.socketReconnecting
    case .suspended: return StateViewStrings.socketSuspended
    case .failed: return StateViewStrings.socketFailed
    }
  }

  private var color: Color {
    switch state {
    case .online: return .green
    case .connecting, .reconnecting: return .orange
    case .failed: return .red
    case .idle, .suspended: return .secondary
    }
  }
}
