import SwiftUI

struct RichChatComposerControlsSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.composerPreferences) private var preferences
  @Binding private var configuration: ThreadConfig
  let agentStatus: AgentStatusRecord?
  let presentationMode: ThreadPresentationMode
  /// Live negotiated session controls for the open thread; nil keeps the
  /// static capability projection.
  private let sessionConfigOptions: JSONValue?
  /// User-saved visibility lists; nil leaves the provider defaults in charge.
  private let hiddenModels: [String: [String]]?
  private let showAllPermissionModes: Bool
  @State private var draft: ThreadConfig
  @State private var showsContextReloadConfirmation = false
  private let hasStartedSession: Bool
  private let bindingsReadOnly: Bool
  private let agentInstanceID: String?

  init(
    configuration: Binding<ThreadConfig>,
    agentStatus: AgentStatusRecord?,
    presentationMode: ThreadPresentationMode,
    sessionConfigOptions: JSONValue? = nil,
    hiddenModels: [String: [String]]? = nil,
    showAllPermissionModes: Bool = false,
    hasStartedSession: Bool = false,
    bindingsReadOnly: Bool = false,
    agentInstanceID: String? = nil
  ) {
    self.showAllPermissionModes = showAllPermissionModes
    self.hasStartedSession = hasStartedSession
    self.bindingsReadOnly = bindingsReadOnly
    self.agentInstanceID = agentInstanceID
    _configuration = configuration
    self.agentStatus = agentStatus
    self.presentationMode = presentationMode
    self.sessionConfigOptions = sessionConfigOptions
    self.hiddenModels = hiddenModels
    _draft = State(initialValue: configuration.wrappedValue)
  }

  private var catalog: RichChatComposerControlCatalog {
    RichChatComposerControlCatalog(
      agentStatus: agentStatus,
      presentationMode: presentationMode,
      configuration: draft,
      sessionConfigOptions: sessionConfigOptions,
      hiddenModels: hiddenModels,
      agentInstanceID: agentInstanceID,
      modelPreferences: agentStatus.map {
        preferences?.modelPreferences(
          for: .init(
            agentKind: $0.kind,
            agentInstanceID: agentInstanceID,
            presentationMode: presentationMode
          ),
          runtimeVariant: draft.runtimeVariant
        ) ?? [:]
      } ?? [:],
      showAllPermissionModes: showAllPermissionModes
    )
  }

  var body: some View {
    NavigationStack {
      Form {
        RichChatComposerConfigurationFields(
          draft: $draft, catalog: catalog, bindingsReadOnly: bindingsReadOnly
        )
      }
      .poracodeGroupedListTheme()
      .poracodeReadableListMargins(700)
      .navigationTitle(RichChatStrings.composerControls)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(RichChatStrings.cancel) { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(RichChatStrings.save) {
            if catalog.confirmsContextChange(from: configuration, to: draft, hasStartedSession: hasStartedSession) {
              showsContextReloadConfirmation = true
            } else {
              configuration = ModelSelectionBindings.validated(draft, owner: catalog.selectionOwner)
              dismiss()
            }
          }
        }
      }
    }
    .tint(Color.primary)
    .poracodeFormSheetSizing()
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .alert(RichChatStrings.contextWindow, isPresented: $showsContextReloadConfirmation) {
      Button(RichChatStrings.cancel, role: .cancel) {}
      Button(RichChatStrings.save) {
        configuration = ModelSelectionBindings.validated(draft, owner: catalog.selectionOwner)
        dismiss()
      }
    } message: {
      Text(
        catalog.contextSizeReloadStopsSubagents
          ? RichChatStrings.contextReloadBody + "\n\n" + RichChatStrings.contextReloadStopsSubagents
          : RichChatStrings.contextReloadBody
      )
    }
  }
}
