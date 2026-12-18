import SwiftUI

struct SettingsGenerationView: View {
  let composition: SettingsComposition
  let agentStatuses: SettingsAgentStatuses?
  let refresh: () -> Void

  var body: some View {
    SettingsDocumentState(composition: composition, refresh: refresh) { document, lease in
      SettingsGenerationEditor(
        document: document,
        lease: lease,
        composition: composition,
        agentStatuses: agentStatuses,
        refresh: refresh
      )
    }
  }
}

private struct SettingsGenerationEditor: View {
  let document: SettingsDocument
  let lease: SettingsHostLease
  let composition: SettingsComposition
  let agentStatuses: SettingsAgentStatuses?
  let refresh: () -> Void

  @State private var draft: SettingsDocumentDraft

  init(
    document: SettingsDocument,
    lease: SettingsHostLease,
    composition: SettingsComposition,
    agentStatuses: SettingsAgentStatuses?,
    refresh: @escaping () -> Void
  ) {
    self.document = document
    self.lease = lease
    self.composition = composition
    self.agentStatuses = agentStatuses
    self.refresh = refresh
    _draft = State(initialValue: SettingsDocumentDraft(document))
  }

  var body: some View {
    Form {
      Section(composition.selection?.name ?? SettingsUIStrings.generationTitle) {
        SettingsGenerationGroup(
          title: SettingsUIStrings.titleGeneration,
          value: $draft.title,
          agents: windowsAgents,
          allowsDisabled: true,
          searchField: .titleGeneration
        )
        SettingsGenerationGroup(
          title: SettingsUIStrings.commitGeneration,
          value: $draft.commit,
          agents: windowsAgents,
          searchField: .commitGeneration
        )
        SettingsGenerationGroup(
          title: SettingsUIStrings.conflictResolution,
          value: $draft.conflict,
          agents: windowsAgents,
          searchField: .conflictResolution
        )
      }
      if !wslAgents.isEmpty {
        Section(SettingsUIStrings.wsl) {
          SettingsGenerationGroup(
            title: SettingsUIStrings.titleGeneration,
            value: $draft.wslTitle,
            agents: wslAgents,
            allowsDisabled: true
          )
          SettingsGenerationGroup(
            title: SettingsUIStrings.commitGeneration,
            value: $draft.wslCommit,
            agents: wslAgents
          )
          SettingsGenerationGroup(
            title: SettingsUIStrings.conflictResolution,
            value: $draft.wslConflict,
            agents: wslAgents
          )
        }
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .disabled(composition.gate(.sessionOperate) != nil || composition.isMutating)
    .refreshable { refresh() }
    .toolbar {
      SettingsDocumentSaveButton(
        composition: composition, lease: lease, patch: draft.generationPatch(comparedTo: document)
      ) { draft = SettingsDocumentDraft($0) }
    }
    .onChange(of: document) { _, value in draft = SettingsDocumentDraft(value) }
  }

  private var windowsAgents: [SettingsAgentStatus] {
    (agentStatuses?.windows ?? []).filter(\.installed)
  }

  private var wslAgents: [SettingsAgentStatus] {
    (agentStatuses?.wsl ?? []).filter(\.installed)
  }
}

private struct SettingsGenerationGroup: View {
  @Environment(\.settingsSearchField) private var targetField
  @State private var isExpanded = false
  let title: String
  @Binding var value: SettingsGenerationDraft
  let agents: [SettingsAgentStatus]
  var allowsDisabled = false
  var searchField: SettingsSearchField? = nil

  var body: some View {
    let catalog = selectedAgent.map {
      SettingsGenerationModelCatalog(agent: $0, presentation: value.presentationMode)
    }
    let canEditFast = catalog?.canEditFast(value) == true
    DisclosureGroup(title, isExpanded: $isExpanded) {
      Picker(SettingsUIStrings.providerID, selection: providerSelection) {
        Text(SettingsUIStrings.automatic).tag("auto")
        if allowsDisabled {
          Text(SettingsUIStrings.disabled).tag("disabled")
        }
        ForEach(eligibleAgents, id: \.kind) { agent in
          Text(agent.label).tag(agent.kind)
        }
      }
      if let catalog {
        modelControls(catalog)
        if catalog.agent.supportsThinking(forModel: value.model) {
          Toggle(RichChatStrings.thinking, isOn: Binding(
            get: { value.configuration.thinking ?? false },
            set: { value.chooseThinking($0) }
          ))
          .poracodeSwitchStyle()
        }
        let contexts = catalog.agent.contextOptions(forModel: value.model)
        if !contexts.isEmpty {
          Picker(RichChatStrings.contextWindow, selection: Binding(
            get: { contexts.first { $0.id == value.configuration.contextSize }?.id },
            set: { value.chooseContextSize($0) }
          )) {
            Text(SettingsUIStrings.automatic).tag(nil as String?)
            ForEach(contexts) { context in
              Text(context.label).tag(Optional(context.id))
            }
          }
        }
      } else if value.provider == "auto", let automaticAgent = eligibleAgents.first {
        LabeledContent(SettingsUIStrings.providerID, value: automaticAgent.label)
        if let model = automaticAgent.models.first {
          LabeledContent(SettingsUIStrings.modelID, value: model.label)
        }
      }
      Toggle(SettingsUIStrings.fastMode, isOn: Binding(
        get: { catalog?.displayedFast(for: value) ?? false },
        set: { if let catalog { value.applyModelChoice(.fast($0), catalog: catalog) } }
      ))
      .disabled(!canEditFast)
      .id(canEditFast)
      .poracodeSwitchStyle()
      if value.presentationMode != nil {
        Picker(
          SettingsUIStrings.presentation,
          selection: Binding(
            get: { value.presentationMode ?? .terminal },
            set: { value.choosePresentation($0) }
          )
        ) {
          Text(SettingsUIStrings.terminal).tag(SettingsPresentationMode.terminal)
          Text(SettingsUIStrings.graphical).tag(SettingsPresentationMode.gui)
        }
      }
    }
    .settingsSearchAnchor(searchField)
    .onAppear {
      if let searchField, targetField == searchField { isExpanded = true }
    }
  }

  @ViewBuilder
  private func modelControls(_ catalog: SettingsGenerationModelCatalog) -> some View {
    let models = catalog.models
    let currentRow = catalog.rowRepresenting(value.model)
    Picker(SettingsUIStrings.modelID, selection: Binding(
      get: { catalog.rowRepresenting(value.model) },
      set: { value.chooseModelRow($0, catalog: catalog) }
    )) {
      if currentRow.isEmpty {
        Text(SettingsUIStrings.automatic).tag("")
      } else if !models.contains(where: { $0.id == currentRow }) {
        Text(value.model).tag(currentRow)
      }
      ForEach(models) { model in
        let unavailable = catalog.family(containing: model.id) != nil
          && catalog.patch(for: .family(model.id), in: value.configuration) == nil
        Text(model.label).tag(model.id).disabled(unavailable)
      }
    }
    if let family = catalog.family(containing: value.model),
      let member = family.members.first(where: { $0.model == value.model })
    {
      ForEach(family.selectors, id: \.id) { selector in
        if let label = ModelFamilies.localizedSelectorLabel(selector.labelKey),
          let selected = member.selections[selector.id]
        {
          let options = ModelFamilies.selectorOptions(
            catalog.capabilities, config: value.configuration, selectorID: selector.id
          )
          Picker(label, selection: Binding(
            get: { selected },
            set: { value.applyModelChoice(.selector(selectorID: selector.id, value: $0), catalog: catalog) }
          )) {
            ForEach(options, id: \.id) { Text($0.label).tag($0.id) }
          }
          .disabled(!options.contains { option in
            option.id != selected && catalog.patch(
              for: .selector(selectorID: selector.id, value: option.id), in: value.configuration
            ) != nil
          })
        }
      }
    }
    let efforts = catalog.effortOptions(for: value.configuration)
    if !efforts.isEmpty {
      let shown = catalog.displayedEffort(for: value)
      Picker(SettingsUIStrings.effort, selection: Binding(
        get: { catalog.displayedEffort(for: value) },
        set: { value.applyModelChoice(.effort($0), catalog: catalog) }
      )) {
        if !efforts.contains(shown) {
          Text(shown.isEmpty ? SettingsUIStrings.automatic : shown).tag(shown)
        }
        ForEach(efforts, id: \.self) { Text($0).tag($0) }
      }
      .disabled(!efforts.contains { $0 != shown && catalog.patch(
        for: .effort($0), in: value.configuration
      ) != nil })
    }
  }

  private var eligibleAgents: [SettingsAgentStatus] {
    agents.filter { $0.supportsOneShot || value.presentationMode != nil }
  }

  private var selectedAgent: SettingsAgentStatus? {
    guard value.provider != "auto", value.provider != "disabled" else { return nil }
    return eligibleAgents.first { $0.kind == value.provider }
  }

  private var providerSelection: Binding<String> {
    Binding(
      get: { value.provider },
      set: { provider in
        value.chooseProvider(provider, agent: eligibleAgents.first { $0.kind == provider })
      }
    )
  }
}
