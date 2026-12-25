import SwiftUI

struct SettingsSearchHostPage: View {
  @Bindable var session: AppSession
  @State private var composition: SettingsComposition

  init(session: AppSession) {
    self.session = session
    _composition = State(
      initialValue: SettingsComposition(gateway: session.makeSettingsSessionGateway())
    )
  }

  var body: some View {
    Group {
      if composition.selection != activeSelection {
        SettingsLoadingView()
      } else if let failure = composition.gate(.sessionRead) {
        SettingsUnavailableView(failure: failure)
      } else {
        SettingsSearchExclusionsView(composition: composition, refresh: refresh)
      }
    }
    .navigationTitle(SettingsUIStrings.searchTitle)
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

struct SettingsSearchExclusionsView: View {
  let composition: SettingsComposition
  let refresh: () -> Void

  var body: some View {
    SettingsDocumentState(composition: composition, refresh: refresh) { document, lease in
      if document.searchUseIgnoreFiles != nil || document.searchExclude != nil {
        SettingsSearchExclusionsEditor(
          document: document,
          lease: lease,
          composition: composition,
          refresh: refresh
        )
      } else {
        ContentUnavailableView(
          SettingsUIStrings.searchTitle,
          systemImage: "magnifyingglass",
          description: Text(SettingsUIStrings.searchUnavailable)
        )
      }
    }
  }
}

private struct SettingsSearchExclusionsEditor: View {
  let document: SettingsDocument
  let lease: SettingsHostLease
  let composition: SettingsComposition
  let refresh: () -> Void

  @State private var draft: SettingsDocumentDraft
  @State private var newPattern = ""

  init(
    document: SettingsDocument,
    lease: SettingsHostLease,
    composition: SettingsComposition,
    refresh: @escaping () -> Void
  ) {
    self.document = document
    self.lease = lease
    self.composition = composition
    self.refresh = refresh
    _draft = State(initialValue: SettingsDocumentDraft(document))
  }

  private var sortedPatterns: [String] {
    draft.searchExclude.keys.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
  }

  var body: some View {
    Form {
      Section {
        Toggle(SettingsUIStrings.searchUseIgnoreFiles, isOn: $draft.searchUseIgnoreFiles)
          .poracodeSwitchStyle()
      } footer: {
        Text(SettingsUIStrings.searchDescription)
      }

      Section(SettingsUIStrings.searchExcludePatterns) {
        HStack(spacing: 8) {
          TextField(SettingsUIStrings.searchAddPatternPlaceholder, text: $newPattern)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.done)
            .onSubmit { addPattern() }
          Button {
            addPattern()
          } label: {
            Label(SettingsUIStrings.searchAddPattern, systemImage: "plus")
              .labelStyle(.iconOnly)
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.borderless)
          .disabled(trimmedNewPattern.isEmpty)
        }

        ForEach(sortedPatterns, id: \.self) { pattern in
          Toggle(
            isOn: Binding(
              get: { draft.searchExclude[pattern] ?? true },
              set: { draft.searchExclude[pattern] = $0 }
            )
          ) {
            Text(verbatim: pattern)
              .font(.callout.monospaced())
          }
          .poracodeSwitchStyle()
          .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
              draft.searchExclude.removeValue(forKey: pattern)
            } label: {
              Label(SettingsIntegrationsStrings.delete, systemImage: "trash")
            }
          }
          .poracodeRowActions {
            Button(role: .destructive) {
              draft.searchExclude.removeValue(forKey: pattern)
            } label: {
              Label(SettingsIntegrationsStrings.delete, systemImage: "trash")
            }
          }
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .scrollDismissesKeyboard(.interactively)
    .disabled(composition.gate(.sessionOperate) != nil || composition.isMutating)
    .refreshable { refresh() }
    .toolbar {
      SettingsDocumentSaveButton(
        composition: composition, lease: lease, patch: draft.searchPatch(comparedTo: document)
      ) { draft = SettingsDocumentDraft($0) }
    }
    .onChange(of: document) { _, value in draft = SettingsDocumentDraft(value) }
  }

  private var trimmedNewPattern: String {
    newPattern.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func addPattern() {
    let pattern = trimmedNewPattern
    guard !pattern.isEmpty else { return }
    draft.searchExclude[pattern] = true
    newPattern = ""
  }
}
