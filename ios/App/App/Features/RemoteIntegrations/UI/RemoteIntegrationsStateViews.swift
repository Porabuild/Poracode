import SwiftUI

struct RemoteIntegrationsUnavailableView: View {
  let failure: RemoteIntegrationsFailure
  var retry: (() -> Void)?

  var body: some View {
    if let retry {
      ErrorStateView(
        message: RemoteIntegrationsStrings.failure(failure),
        title: RemoteIntegrationsStrings.unavailable,
        systemImage: "bolt.horizontal.circle",
        retryTitle: RemoteIntegrationsStrings.retry,
        retry: retry
      )
    } else {
      EmptyStateView(
        title: RemoteIntegrationsStrings.unavailable,
        systemImage: "bolt.horizontal.circle",
        description: RemoteIntegrationsStrings.failure(failure)
      )
    }
  }
}

struct RemoteIntegrationsLoadingView: View {
  var body: some View {
    LoadingStateView(message: RemoteIntegrationsStrings.loading)
  }
}

struct RemoteIntegrationsMutationBanner: View {
  let notice: RemoteIntegrationsMutationNotice?
  let failure: RemoteIntegrationsFailure?
  let dismiss: () -> Void

  var body: some View {
    if let notice {
      PoracodeNoticeBanner(
        message: RemoteIntegrationsStrings.notice(notice),
        systemImage: notice == .saved ? "checkmark.circle" : "arrow.clockwise.circle",
        tone: .neutral,
        dismissLabel: RemoteIntegrationsStrings.dismiss,
        onDismiss: dismiss
      )
    } else if let failure {
      PoracodeNoticeBanner(
        message: RemoteIntegrationsStrings.failure(failure),
        systemImage: "exclamationmark.triangle",
        tone: .warning,
        dismissLabel: RemoteIntegrationsStrings.dismiss,
        onDismiss: dismiss
      )
    }
  }
}

struct RemoteIntegrationsReadOnlyNotice: View {
  var body: some View {
    Label(RemoteIntegrationsStrings.readOnly, systemImage: "lock")
      .font(.footnote)
      .foregroundStyle(.secondary)
      .accessibilityElement(children: .combine)
  }
}
