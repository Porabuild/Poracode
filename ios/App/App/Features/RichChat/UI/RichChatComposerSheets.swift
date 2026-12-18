import SwiftUI

extension RichChatComposerView {
  var voiceOwner: VoiceInputOwner? {
    controller.state.target.map { .init(lease: $0.lease, conversationID: $0.threadID) }
  }

  func composerSelectors(expandsComposer: Bool = false) -> some View {
    RichChatComposerSelectors(
      configuration: $configuration, agentKind: agentKind, catalog: slashCommandCatalog,
      canConfigure: agentStatus != nil && canConfigure, hasStartedSession: hasStartedSession,
      openAll: { if ThreadCrewBinding(wire: configuration.crew) != nil { openCrewEditor() } else { controlsPresented = .controls } },
      expandComposer: expandsComposer ? { composerExpanded = true } : nil,
      openCrew: ThreadCrewBinding(wire: configuration.crew) == nil ? nil : { openCrewEditor() }
    )
  }

  var slashCommandCatalog: RichChatComposerControlCatalog {
    RichChatComposerControlCatalog(
      agentStatus: agentStatus,
      presentationMode: .gui,
      configuration: configuration,
      threadSlashCommands: threadSlashCommands,
      sessionConfigOptions: sessionConfigOptions, hiddenModels: hiddenModels, agentInstanceID: agentInstanceID,
      modelPreferences: preferences?.modelPreferences(for: .init(agentKind: agentKind,
        agentInstanceID: agentInstanceID, presentationMode: .gui), runtimeVariant: configuration.runtimeVariant) ?? [:],
      showAllPermissionModes: showAllPermissionModes)
  }

  var slashSuggestions: [RichChatSlashCommandOption] {
    Array(slashCommandCatalog.slashSuggestions(for: draft, selection: draftSelection).prefix(6))
  }

  func openKeyboardModelPicker() {
    restorePromptAfterControls = true
    if ThreadCrewBinding(wire: configuration.crew) != nil { openCrewEditor() }
    else { controlsPresented = .models }
  }

  @ViewBuilder var composerSkillsSheet: some View {
    if let skillPickerContext {
      RichChatComposerSkillPicker(context: skillPickerContext, selection: $skills)
        .nativeCommands(identity: "composer-skills", blocksParentActions: true)
        .poracodeFormSheetSizing()
    }
  }

  @ViewBuilder func composerControlsSheet(_ presentation: RichChatComposerControlsPresentation) -> some View {
    Group {
      if presentation == .crew {
        crewRosterSheet.poracodeFormSheetSizing()
      } else if presentation == .models {
        NativeComposerModelPicker(configuration: $configuration, catalog: slashCommandCatalog,
          hasStartedSession: hasStartedSession, canConfigure: canConfigure && canOperate).poracodeFormSheetSizing()
      } else {
        RichChatComposerControlsSheet(
          configuration: $configuration, agentStatus: agentStatus, presentationMode: .gui,
          sessionConfigOptions: sessionConfigOptions, hiddenModels: hiddenModels,
          showAllPermissionModes: showAllPermissionModes,
          hasStartedSession: hasStartedSession, bindingsReadOnly: true, agentInstanceID: agentInstanceID
        )
        .poracodeFormSheetSizing()
      }
    }
    .nativeCommands(identity: "composer-controls:\(presentation.id)", blocksParentActions: true)
  }
}
