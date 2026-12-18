import SwiftUI

struct ProjectManagementRow: View {
  let project: RemoteProject
  let isSynced: Bool
  var isSelected = false

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: project.disabled == true ? "folder.badge.minus" : "folder")
        .foregroundStyle(project.disabled == true ? Color.secondary : Color.primary)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text(project.name)
          .font(.body.weight(.medium))
        Text(project.location.displayPath)
          .font(.caption)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      Spacer()
      if project.disabled == true {
        Text(ProjectManagementStrings.disabled)
          .font(.caption2)
          .foregroundStyle(.secondary)
      }
      if !isSynced {
        Text(ProjectManagementStrings.notSynced)
          .font(.caption2)
          .foregroundStyle(.secondary)
      }
      if isSelected {
        Image(systemName: "checkmark")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
      }
    }
    .padding(.vertical, 2)
    .contentShape(Rectangle())
  }
}

struct ProjectFailureBanner: View {
  let failure: ProjectOperationFailure
  var onDismiss: (() -> Void)?

  var body: some View {
    PoracodeNoticeBanner(
      message: ProjectFailureText.message(for: failure),
      systemImage: "exclamationmark.triangle",
      tone: .error,
      onDismiss: onDismiss
    )
  }
}

enum ProjectFailureText {
  static func message(for failure: ProjectOperationFailure) -> String {
    switch failure {
    case .offline:
      String(localized: "projects.error.offline", defaultValue: "This desktop is offline.")
    case .notReady:
      String(localized: "projects.error.notReady", defaultValue: "The desktop is still connecting.")
    case .busy:
      String(
        localized: "projects.error.busy",
        defaultValue: "Another project operation is running."
      )
    case .capabilityMissing, .authorizationMissingScope:
      String(
        localized: "projects.error.missingPermission",
        defaultValue: "This connection does not have permission to manage projects."
      )
    case .authenticationExpired:
      String(localized: "projects.error.expired", defaultValue: "Reconnect to this desktop.")
    case .authorizationDenied:
      String(localized: "projects.error.denied", defaultValue: "The desktop denied this operation.")
    case .ambiguousOutcome:
      String(
        localized: "projects.error.ambiguous",
        defaultValue: "The result is uncertain. Refresh before trying again."
      )
    case .invalidResponse, .transport, .rejected:
      ProjectManagementStrings.unknownError
    }
  }
}
