import SwiftUI

struct SettingsWorkspaceView: View {
  let composition: SettingsComposition
  let refresh: () -> Void
  var showsWSL = true

  var body: some View {
    SettingsDocumentState(composition: composition, refresh: refresh) { document, lease in
      SettingsWorkspaceEditor(
        document: document, lease: lease, composition: composition, showsWSL: showsWSL
      )
    }
  }
}

private struct SettingsWorkspaceEditor: View {
  let document: SettingsDocument
  let lease: SettingsHostLease
  let composition: SettingsComposition
  let showsWSL: Bool

  @State private var draft: SettingsDocumentDraft
  @State private var keyboardVisible = false

  init(
    document: SettingsDocument,
    lease: SettingsHostLease,
    composition: SettingsComposition,
    showsWSL: Bool
  ) {
    self.document = document
    self.lease = lease
    self.composition = composition
    self.showsWSL = showsWSL
    _draft = State(initialValue: SettingsDocumentDraft(document))
  }

  var body: some View {
    Form {
      Section(SettingsUIStrings.worktreeSection) {
        Picker(SettingsUIStrings.storageMode, selection: $draft.worktreeStorageMode) {
          Text(SettingsUIStrings.globalStorage).tag(SettingsWorktreeStorageMode.global)
          Text(SettingsUIStrings.projectStorage).tag(SettingsWorktreeStorageMode.projectRelative)
        }
        .accessibilityIdentifier("native-e2e.settings.worktrees.storage")
        .settingsSearchAnchor(.worktreeStorage)
        if draft.worktreeStorageMode == .global {
          TextField(SettingsUIStrings.basePath, text: $draft.worktreeBasePath)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.done)
            .accessibilityIdentifier("native-e2e.settings.worktrees.base")
          if showsWSL {
            TextField(SettingsUIStrings.wslBasePath, text: $draft.wslWorktreeBasePath)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .submitLabel(.done)
              .accessibilityIdentifier("native-e2e.settings.worktrees.wsl-base")
          }
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .scrollDismissesKeyboard(.interactively)
    .disabled(composition.gate(.sessionOperate) != nil || composition.isMutating)
    .interactiveDismissDisabled(!patch.values.isEmpty || composition.isMutating)
    .refreshable { await refresh() }
    .poracodeComposerInset {
      if keyboardVisible {
        save.control.poracodeGlassButtonStyle()
          .frame(maxWidth: .infinity, alignment: .trailing)
          .padding(.horizontal, 16)
          .padding(.vertical, 6)
      }
    }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button(SettingsUIStrings.refresh, systemImage: "arrow.clockwise") { Task { await refresh() } }
          .disabled(composition.isMutating || composition.document.state == .loading)
          .accessibilityIdentifier("native-e2e.settings.worktrees.refresh")
      }
      if !keyboardVisible { save }
    }
    .poracodeAvoidKeyboard { keyboardVisible = $0 > 0 }
    .ignoresSafeArea(.keyboard, edges: .bottom)
    .onChange(of: document) { previous, current in
      draft.rebaseWorkspace(from: previous, to: current)
    }
  }

  private var patch: SettingsPatch {
    draft.workspacePatch(comparedTo: document, includesWSL: showsWSL)
  }

  private var save: SettingsDocumentSaveButton {
    SettingsDocumentSaveButton(composition: composition, lease: lease, patch: patch) {
      draft = SettingsDocumentDraft($0)
    }
  }

  private func refresh() async {
    guard composition.selection?.lease == lease, !composition.isMutating else { return }
    await composition.refresh(route: .workspace, query: SettingsProfileQuery())
  }
}
