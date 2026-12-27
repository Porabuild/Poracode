import SwiftUI

struct SettingsExperimentalView: View {
  @Bindable var session: AppSession
  @State private var composition: SettingsComposition

  init(session: AppSession) {
    self.session = session
    _composition = State(
      initialValue: SettingsComposition(gateway: session.makeSettingsSessionGateway())
    )
  }

  private var selection: SettingsHostSelection? { session.currentSettingsHostSelection }

  var body: some View {
    Group {
      if composition.selection != selection {
        SettingsLoadingView()
      } else if let failure = composition.gate(.sessionRead) {
        SettingsUnavailableView(failure: failure)
      } else {
        SettingsDocumentState(composition: composition, refresh: { Task { await refresh() } }) {
          document, lease in
          if let runtime = document.experimentalRuntime, runtime.visible {
            editor(document, runtime, lease)
          } else {
            ContentUnavailableView(SettingsUIStrings.experimentalUnavailable, systemImage: "testtube.2")
          }
        }
      }
    }
    .navigationTitle(SettingsUIStrings.experimentalTitle)
    .navigationBarTitleDisplayMode(.inline)
    .task(id: selection) { await refresh() }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) { HostSelectionMenu(session: session) }
    }
    .overlay(alignment: .bottom) {
      SettingsMutationBanner(
        notice: composition.mutationNotice,
        failure: composition.mutationFailure,
        dismiss: composition.clearMutationFeedback
      ).padding()
    }
  }

  private func refresh() async {
    guard !Task.isCancelled else { return }
    composition.activate(selection)
    await composition.refresh(route: .workspace, query: SettingsProfileQuery())
  }

  private func editor(
    _ document: SettingsDocument, _ runtime: SettingsRuntimeStatus, _ lease: SettingsHostLease
  ) -> some View {
    let saved = document.bloodHelpersBackend
    let active = runtime.activeBackend == "blood"
      ? SettingsUIStrings.experimentalActiveBlood : SettingsUIStrings.experimentalActiveRust
    return Form {
      Section {
        Toggle(isOn: Binding(
          get: { saved == "blood" },
          set: { enabled in
            save(.bloodHelpersBackend, .string(enabled ? "blood" : "rust"), lease)
          }
        )) {
          VStack(alignment: .leading) {
            Text(SettingsUIStrings.experimentalBackend)
            Text(runtime.fallbackReason != nil ? SettingsUIStrings.experimentalFallback
              : runtime.available ? active : SettingsUIStrings.experimentalUnavailable)
              .font(.subheadline).foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .disabled(saved == nil || runtime.environmentOverride || (!runtime.available && saved != "blood"))
        Toggle(isOn: Binding(
          get: { runtime.frontendAvailable && document.bloodFrontend == true },
          set: { enabled in save(.bloodFrontend, .bool(enabled), lease) }
        )) {
          VStack(alignment: .leading) {
            Text(SettingsUIStrings.experimentalFrontend)
            if !runtime.frontendAvailable {
              Text(SettingsUIStrings.experimentalUnavailable)
                .font(.subheadline).foregroundStyle(.secondary)
            }
          }
        }
        .poracodeSwitchStyle()
        .disabled(!runtime.frontendAvailable || document.bloodFrontend == nil)
      } header: {
        Text(SettingsUIStrings.experimentalRuntimes)
      } footer: {
        VStack(alignment: .leading, spacing: 6) {
          if let reason = runtime.fallbackReason {
            Text(failureText(reason))
          }
          if runtime.environmentOverride {
            Text(SettingsUIStrings.experimentalOverride)
          } else if runtime.needsRestart(saved: saved) {
            Text(SettingsUIStrings.experimentalRemoteRestart)
          }
        }
      }
    }
    .disabled(composition.isMutating || composition.gate(.sessionOperate) != nil)
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
  }

  private func save(_ key: SettingsPatchKey, _ value: SettingsJSON, _ lease: SettingsHostLease) {
    Task {
      guard selection?.lease == lease else { return }
      await composition.writeSettings(SettingsPatch(values: [key: value]), lease: lease)
    }
  }

  private func failureText(_ reason: String) -> String {
    switch reason {
    case "missing": SettingsUIStrings.experimentalMissing
    case "timeout": SettingsUIStrings.experimentalTimeout
    case "invalid": SettingsUIStrings.experimentalInvalid
    case "credentials": SettingsUIStrings.experimentalCredentials
    case "initialization": SettingsUIStrings.experimentalInitialization
    default: SettingsUIStrings.experimentalUnsupported
    }
  }
}
