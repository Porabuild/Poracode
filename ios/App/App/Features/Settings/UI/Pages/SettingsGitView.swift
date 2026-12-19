import SwiftUI

struct SettingsGitView: View {
  let composition: SettingsComposition
  let refresh: () -> Void

  var body: some View {
    SettingsDocumentState(composition: composition, refresh: refresh) { document, lease in
      SettingsGitEditor(document: document, lease: lease, composition: composition)
    }
  }
}

private struct SettingsGitEditor: View {
  let document: SettingsDocument
  let lease: SettingsHostLease
  let composition: SettingsComposition

  @State private var draft: SettingsDocumentDraft
  @AppStorage(GitHubPullRequestCreationMode.storageKey) private var createPRMode =
    GitHubPullRequestCreationMode.dialog.rawValue

  init(document: SettingsDocument, lease: SettingsHostLease, composition: SettingsComposition) {
    self.document = document
    self.lease = lease
    self.composition = composition
    _draft = State(initialValue: SettingsDocumentDraft(document))
  }

  var body: some View {
    Form {
      Section {
        Picker(SettingsUIStrings.defaultCreatePRAction, selection: $createPRMode) {
          Text(SettingsUIStrings.openDialog).tag(GitHubPullRequestCreationMode.dialog.rawValue)
          Text(SettingsUIStrings.autoGenerate).tag(GitHubPullRequestCreationMode.auto.rawValue)
        }
        .accessibilityIdentifier("native-e2e.settings.git.create-pr-mode")
        .settingsSearchAnchor(.gitDefaultCreatePR)
      } header: {
        Text(SettingsUIStrings.thisDeviceSection)
      } footer: {
        Text(SettingsUIStrings.defaultCreatePRActionDescription)
      }

      Section(SettingsUIStrings.automationSection) {
        Picker(SettingsUIStrings.defaultAction, selection: $draft.prAutomationDefault) {
          Text(SettingsUIStrings.off).tag(SettingsPRAutomationDefault.off)
          Text(SettingsUIStrings.fix).tag(SettingsPRAutomationDefault.fix)
          Text(SettingsUIStrings.merge).tag(SettingsPRAutomationDefault.merge)
        }
        .settingsSearchAnchor(.gitDefaultAction)
        Picker(SettingsUIStrings.mergeMethod, selection: $draft.prMergeMethod) {
          Text(SettingsUIStrings.merge).tag(SettingsPRMergeMethod.merge)
          Text(SettingsUIStrings.squash).tag(SettingsPRMergeMethod.squash)
          Text(SettingsUIStrings.rebase).tag(SettingsPRMergeMethod.rebase)
        }
        .accessibilityIdentifier("native-e2e.settings.git.merge-method")
        .settingsSearchAnchor(.gitMergeMethod)
      }
      .disabled(composition.gate(.sessionOperate) != nil || composition.isMutating)
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .refreshable {
      guard composition.selection?.lease == lease else { return }
      await composition.refresh(route: .workspace, query: SettingsProfileQuery())
    }
    .toolbar {
      SettingsDocumentSaveButton(
        composition: composition, lease: lease, patch: draft.gitPatch(comparedTo: document)
      ) { draft = SettingsDocumentDraft($0) }
    }
    .onChange(of: document) { _, value in draft = SettingsDocumentDraft(value) }
  }
}

/// Dedicated Threads settings surface matching Desktop `ThreadSettings.tsx`:
/// local device preferences (follow-up behavior, GitHub PR links, thread removal)
/// plus host-owned thread preferences (`showAllPermissionModes`).
struct ThreadsSettingsHostView: View {
  @Bindable var session: AppSession
  @State private var composition: SettingsComposition

  init(session: AppSession) {
    self.session = session
    _composition = State(
      initialValue: SettingsComposition(gateway: session.makeSettingsSessionGateway())
    )
  }

  var body: some View {
    SettingsThreadsView(
      session: session,
      connectionID: activeSelection?.lease.connectionID,
      composition: composition,
      refresh: refresh
    )
    .navigationTitle(SettingsUIStrings.threadsTitle)
    .navigationBarTitleDisplayMode(.inline)
    .task(id: refreshIdentity) {
      guard !Task.isCancelled else { return }
      composition.activate(activeSelection)
      await composition.refresh(route: .workspace, query: SettingsProfileQuery())
    }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        HostSelectionMenu(session: session)
      }
    }
    .overlay(alignment: .bottom) {
      SettingsMutationBanner(
        notice: composition.mutationNotice,
        failure: composition.mutationFailure,
        dismiss: composition.clearMutationFeedback
      )
      .padding()
    }
  }

  private var activeSelection: SettingsHostSelection? {
    session.currentSettingsHostSelection
  }

  private var refreshIdentity: SettingsRefreshIdentity {
    SettingsRefreshIdentity(
      selection: activeSelection,
      route: .workspace,
      query: SettingsProfileQuery()
    )
  }

  private func refresh() {
    let lease = activeSelection?.lease
    Task {
      guard composition.selection?.lease == lease else { return }
      await composition.refresh(route: .workspace, query: SettingsProfileQuery())
    }
  }
}

struct SettingsThreadsView: View {
  @Bindable var session: AppSession
  let connectionID: ClientConnectionID?
  let composition: SettingsComposition
  let refresh: () -> Void

  @AppStorage("poracode.thread.followUpBehavior.v1") private var followUpBehavior = "steer"
  @AppStorage(GitHubPullRequestLinkPreference.storageKey) private var openGitHubPullRequests =
    GitHubPullRequestLinkPreference.defaultValue
  @AppStorage("poracode.thread.defaultRemoval.v1") private var defaultThreadRemoval = "archive"
  @AppStorage("poracode.thread.confirmDelete.v1") private var confirmThreadDelete = true

  var body: some View {
    Form {
      Section {
        Picker(SettingsUIStrings.followUpBehavior, selection: $followUpBehavior) {
          Text(SettingsUIStrings.followUpSteer).tag("steer")
          Text(SettingsUIStrings.followUpQueue).tag("queue")
        }
        .settingsSearchAnchor(.followUpBehavior)
        .accessibilityIdentifier("native-e2e.settings.threads.follow-up")

        Toggle(isOn: $openGitHubPullRequests) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.openGitHubPullRequests)
            Text(SettingsUIStrings.openGitHubPullRequestsDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .settingsSearchAnchor(.openGitHubPullRequests)
        .accessibilityIdentifier("native-e2e.settings.open-github-pull-requests")

        Picker(SettingsUIStrings.defaultThreadRemoval, selection: $defaultThreadRemoval) {
          Text(SettingsUIStrings.threadRemovalArchive).tag("archive")
          Text(SettingsUIStrings.threadRemovalDelete).tag("delete")
        }
        .settingsSearchAnchor(.defaultThreadRemoval)
        .accessibilityIdentifier("native-e2e.settings.threads.default-removal")

        Toggle(isOn: $confirmThreadDelete) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.confirmThreadDelete)
            Text(SettingsUIStrings.confirmThreadDeleteDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .settingsSearchAnchor(.confirmThreadDelete)
        .accessibilityIdentifier("native-e2e.settings.threads.confirm-delete")
      } header: {
        Text(SettingsUIStrings.thisDeviceSection)
      } footer: {
        Text(SettingsUIStrings.followUpBehaviorDescription)
      }

      hostSection
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .refreshable { refresh() }
  }

  @ViewBuilder
  private var hostSection: some View {
    Section {
      if let showAll = composition.document.document?.showAllPermissionModes {
        Toggle(isOn: Binding(get: { showAll }, set: { setShowAllPermissionModes($0) })) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.showAllPermissionModes)
            Text(SettingsUIStrings.showAllPermissionModesDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .accessibilityIdentifier("native-e2e.settings.permission-modes.show-all")
        .settingsSearchAnchor(.showAllPermissionModes)
        .disabled(composition.isMutating || composition.gate(.sessionOperate) != nil)
      } else if composition.document.state == .loading || composition.selection == nil {
        HStack(spacing: 10) {
          ProgressView()
          Text(SettingsUIStrings.loading)
        }
        .foregroundStyle(.secondary)
      } else {
        Text(SettingsUIStrings.unavailable)
          .foregroundStyle(.secondary)
      }
    } header: {
      Text(composition.selection?.name ?? SettingsUIStrings.hostSection)
    }
  }

  private func setShowAllPermissionModes(_ value: Bool) {
    guard let lease = composition.document.lease, lease.connectionID == connectionID,
      composition.document.document != nil, !composition.isMutating,
      composition.gate(.sessionOperate) == nil else { return }
    Task {
      await composition.writeSettings(
        SettingsPatch(values: [.showAllPermissionModes: .bool(value)]),
        lease: lease
      )
    }
  }
}
