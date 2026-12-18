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

  init(document: SettingsDocument, lease: SettingsHostLease, composition: SettingsComposition) {
    self.document = document
    self.lease = lease
    self.composition = composition
    _draft = State(initialValue: SettingsDocumentDraft(document))
  }

  var body: some View {
    Form {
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
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .disabled(composition.gate(.sessionOperate) != nil || composition.isMutating)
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
