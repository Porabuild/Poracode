import SwiftUI

struct SettingsDocumentSaveButton: ToolbarContent {
  let composition: SettingsComposition
  let lease: SettingsHostLease
  let patch: SettingsPatch
  let didSave: (SettingsDocument) -> Void

  private var isAvailable: Bool {
    composition.selection?.lease == lease && composition.gate(.sessionOperate) == nil
  }

  var body: some ToolbarContent {
    if isAvailable {
      ToolbarItem(placement: .confirmationAction) { button }
    }
  }

  @ViewBuilder var control: some View {
    if isAvailable { button }
  }

  private var button: some View {
    Button(SettingsUIStrings.save, systemImage: "checkmark") {
      Task {
        guard await composition.writeSettings(patch, lease: lease),
          composition.document.lease == lease, let document = composition.document.document
        else { return }
        didSave(document)
      }
    }
    .disabled(patch.values.isEmpty || composition.isMutating)
    .accessibilityIdentifier("native-e2e.settings.document.save")
  }
}

struct SettingsDocumentState<Content: View>: View {
  let composition: SettingsComposition
  let refresh: () -> Void
  @ViewBuilder let content: (SettingsDocument, SettingsHostLease) -> Content

  var body: some View {
    let controller = composition.document
    if let document = controller.document, let lease = controller.lease {
      content(document, lease)
        .id(lease)
        .overlay(alignment: .bottom) {
          if composition.mutationNotice == nil, composition.mutationFailure == nil,
            let failure = controller.refreshFailure
          {
            SettingsRefreshFailureBanner(failure: failure, retry: refresh)
              .padding()
          }
        }
    } else {
      switch controller.state {
      case .idle, .loading, .loaded:
        SettingsLoadingView()
      case .failed(let failure):
        SettingsUnavailableView(failure: failure, retry: refresh)
      }
    }
  }
}
