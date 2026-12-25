import SwiftUI

struct RemoteIntegrationsScheduleEditor: View {
  @Environment(\.dismiss) private var dismiss

  let target: RemoteIntegrationsScheduleEditorTarget
  let projects: [RemoteIntegrationsProjectOption]
  let agents: [AgentStatusRecord]
  let controller: RemoteIntegrationsSchedulesController
  let threads: [RemoteThread]
  /// Whether the host can run shell commands and stop at an end date.
  let supportsOptions: Bool

  @State private var draft: RemoteIntegrationsScheduleDraft
  @State private var confirmingSave = false
  @State private var showValidationError = false

  private var supportsCompletionCheck: Bool {
    agents.first(where: { $0.kind == draft.agentKind })?.capabilities["supportsTextOnlyOneShot"]?.boolValue == true
  }

  private var canSave: Bool {
    draft.isValid && !draft.endHasPassed() && draft.automation.completionIsAvailable(supported: supportsCompletionCheck)
  }

  init(
    target: RemoteIntegrationsScheduleEditorTarget,
    projects: [RemoteIntegrationsProjectOption],
    agents: [AgentStatusRecord],
    controller: RemoteIntegrationsSchedulesController,
    threads: [RemoteThread] = [],
    supportsOptions: Bool = false
  ) {
    self.target = target
    self.projects = projects
    self.agents = RemoteIntegrationsScheduleAgentCatalog.available(agents)
    self.controller = controller
    self.threads = threads
    self.supportsOptions = supportsOptions
    var value = RemoteIntegrationsScheduleDraft()
    if case .edit(let task) = target { value = RemoteIntegrationsScheduleDraft(task) }
    if value.model.isEmpty {
      // A new automation, or a saved command that has never had an agent.
      RemoteIntegrationsScheduleAgentCatalog.selectDefault(in: &value, agents: self.agents)
    }
    if case .create = target, supportsOptions, self.agents.isEmpty { value.automation.action = "shell" }
    _draft = State(initialValue: value)
  }

  var body: some View {
    NavigationStack {
      Form {
        Section(RemoteIntegrationsStrings.details) {
          Toggle(RemoteIntegrationsStrings.enabled, isOn: $draft.enabled)
            .poracodeSwitchStyle()
          TextField(RemoteIntegrationsStrings.scheduleName, text: $draft.name)
            .textInputAutocapitalization(.sentences)
          Picker(RemoteIntegrationsStrings.project, selection: $draft.projectId) {
            Text(RemoteIntegrationsStrings.home).tag(String?.none)
            ForEach(projects) { project in
              Text(project.name).tag(String?.some(project.id))
            }
          }
        }

        if supportsOptions {
          Section(RemoteAutomationsStrings.action) {
            RemoteIntegrationsActionPicker(draft: $draft.automation)
          }
        }

        if draft.automation.isShell {
          Section {
            TextEditor(text: $draft.command)
              .font(.body.monospaced())
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .frame(minHeight: 120)
              .privacySensitive()
          } header: {
            Text(RemoteAutomationsStrings.command)
          } footer: {
            Text(RemoteAutomationsStrings.commandNote)
          }
        } else {
          Section(RemoteIntegrationsStrings.prompt) {
            TextEditor(text: $draft.prompt)
              .frame(minHeight: 120)
              .privacySensitive()
          }
          agentSection
        }

        Section(RemoteIntegrationsStrings.recurrence) {
          Picker(RemoteIntegrationsStrings.recurrence, selection: $draft.recurrenceKind) {
            Text(RemoteIntegrationsStrings.hourly).tag(RemoteIntegrationsRecurrenceKind.hourly)
            Text(RemoteIntegrationsStrings.weekly).tag(RemoteIntegrationsRecurrenceKind.weekly)
            Text(RemoteIntegrationsStrings.once).tag(RemoteIntegrationsRecurrenceKind.once)
            Text(RemoteAutomationsStrings.interval).tag(RemoteIntegrationsRecurrenceKind.interval)
            Text(RemoteAutomationsStrings.cron).tag(RemoteIntegrationsRecurrenceKind.cron)
          }
          recurrenceControls
          if supportsOptions, draft.recurrenceKind != .once {
            RemoteIntegrationsEndDateControls(draft: $draft.automation)
          }
        }

        RemoteIntegrationsAutomationControls(draft: $draft.automation, supportsCompletionCheck: supportsCompletionCheck, targets: threads.filter {
          $0.agentKind == draft.agentKind && $0.projectId == (draft.projectId ?? RemoteProject.homeScopeID) && !$0.isArchived && ($0.presentationMode ?? "gui") == "gui"
        })

        if showValidationError && !canSave {
          Section {
            Label(
              draft.endHasPassed()
                ? RemoteAutomationsStrings.endPassed : RemoteIntegrationsStrings.invalidFields,
              systemImage: "exclamationmark.triangle"
            )
            .foregroundStyle(.red)
          }
        }
      }
      .poracodeGroupedListTheme()
      .scrollDismissesKeyboard(.interactively)
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(RemoteIntegrationsStrings.cancel, systemImage: "xmark") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(RemoteIntegrationsStrings.save, systemImage: "checkmark") {
            showValidationError = !canSave
            confirmingSave = canSave
          }
          .disabled(controller.isMutating)
        }
      }
      .interactiveDismissDisabled(controller.isMutating)
      .confirmationDialog(
        confirmationTitle,
        isPresented: $confirmingSave,
        titleVisibility: .visible
      ) {
        Button(RemoteIntegrationsStrings.save) { submit() }
        Button(RemoteIntegrationsStrings.cancel, role: .cancel) {}
      }
    }
    .tint(Color.primary)
  }

  private var agentSection: some View {
    Section(RemoteIntegrationsStrings.configuration) {
      if agents.isEmpty {
        TextField(RemoteIntegrationsStrings.agent, text: $draft.agentKind)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
      } else {
        Picker(RemoteIntegrationsStrings.agent, selection: $draft.agentKind) {
          ForEach(agentOptions) { option in Text(option.label).tag(option.id) }
        }
        .onChange(of: draft.agentKind) { _, agentKind in
          RemoteIntegrationsScheduleAgentCatalog.selectAgent(
            agentKind,
            in: &draft,
            agents: agents
          )
        }
      }

      if modelOptions.isEmpty {
        TextField(RemoteIntegrationsStrings.model, text: $draft.model)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
      } else {
        Picker(RemoteIntegrationsStrings.model, selection: $draft.model) {
          ForEach(modelOptions) { option in Text(option.label).tag(option.id) }
        }
        .onChange(of: draft.model) { _, model in
          RemoteIntegrationsScheduleAgentCatalog.selectModel(
            model,
            in: &draft,
            agents: agents
          )
        }
      }

      if effortOptions.isEmpty {
        TextField(RemoteIntegrationsStrings.effort, text: $draft.effort)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
      } else {
        Picker(RemoteIntegrationsStrings.effort, selection: $draft.effort) {
          Text(HomeStrings.auto).tag("")
          ForEach(effortOptions) { option in Text(option.label).tag(option.id) }
        }
      }
      Toggle(RemoteIntegrationsStrings.fastMode, isOn: $draft.fast)
        .poracodeSwitchStyle()
    }
  }

  @ViewBuilder
  private var recurrenceControls: some View {
    switch draft.recurrenceKind {
    case .hourly:
      Stepper(value: $draft.minute, in: 0...59) {
        LabeledContent(RemoteIntegrationsStrings.minute) {
          Text(draft.minute, format: .number)
            .monospacedDigit()
        }
      }
    case .weekly:
      VStack(alignment: .leading, spacing: 8) {
        Text(RemoteIntegrationsStrings.days)
          .font(.caption)
          .foregroundStyle(.secondary)
        ViewThatFits(in: .horizontal) {
          HStack { weekdayToggles }
          VStack(alignment: .leading) { weekdayToggles }
        }
      }
      DatePicker(
        RemoteIntegrationsStrings.time,
        selection: $draft.weeklyTime,
        displayedComponents: .hourAndMinute
      )
      TextField(RemoteAutomationsStrings.timeZone, text: $draft.timeZone)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
    case .once:
      DatePicker(
        RemoteIntegrationsStrings.runAt,
        selection: $draft.onceDate,
        displayedComponents: [.date, .hourAndMinute]
      )
    case .interval:
      Stepper(value: $draft.every, in: 1...999) { LabeledContent(RemoteAutomationsStrings.every, value: String(draft.every)) }
      Picker(RemoteAutomationsStrings.interval, selection: $draft.intervalUnit) {
        Text(RemoteAutomationsStrings.minutes).tag("minutes")
        Text(RemoteAutomationsStrings.hours).tag("hours")
        Text(RemoteAutomationsStrings.days).tag("days")
      }
    case .cron:
      TextField(RemoteAutomationsStrings.cronExpression, text: $draft.cronExpression)
        .font(.body.monospaced()).textInputAutocapitalization(.never).autocorrectionDisabled()
      TextField(RemoteAutomationsStrings.timeZone, text: $draft.timeZone)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
    }
  }

  @ViewBuilder
  private var weekdayToggles: some View {
    ForEach(Array(Calendar.current.shortWeekdaySymbols.enumerated()), id: \.offset) { day, label in
      Toggle(
        label,
        isOn: Binding(
          get: { draft.weeklyDays.contains(day) },
          set: { selected in
            if selected { draft.weeklyDays.insert(day) } else { draft.weeklyDays.remove(day) }
          }
        )
      )
      .toggleStyle(.button)
      .accessibilityLabel(label)
    }
  }

  private var title: String {
    switch target {
    case .create: RemoteIntegrationsStrings.createSchedule
    case .edit: RemoteIntegrationsStrings.editSchedule
    }
  }

  private var agentOptions: [RemoteIntegrationsSchedulePickerOption] {
    RemoteIntegrationsScheduleAgentCatalog.agentOptions(
      agents,
      selectedKind: draft.agentKind
    )
  }

  private var modelOptions: [RemoteIntegrationsSchedulePickerOption] {
    RemoteIntegrationsScheduleAgentCatalog.modelOptions(
      agents,
      agentKind: draft.agentKind,
      selectedModel: draft.model
    )
  }

  private var effortOptions: [RemoteIntegrationsSchedulePickerOption] {
    RemoteIntegrationsScheduleAgentCatalog.effortOptions(
      agents,
      agentKind: draft.agentKind,
      model: draft.model,
      selectedEffort: draft.effort
    )
  }

  private var confirmationTitle: String {
    switch target {
    case .create: RemoteIntegrationsStrings.confirmCreateSchedule
    case .edit: RemoteIntegrationsStrings.confirmEditSchedule
    }
  }

  private func submit() {
    guard canSave, let value = try? draft.value(), let lease = controller.lease else {
      showValidationError = true
      return
    }
    let command: RemoteIntegrationsScheduleCommand
    switch target {
    case .create: command = .create(value)
    case .edit(let task): command = .update(id: task.id, task: value)
    }
    Task {
      await controller.perform(command)
      guard controller.lease == lease, controller.mutationFailure == nil else { return }
      dismiss()
    }
  }
}
