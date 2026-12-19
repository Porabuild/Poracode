import SwiftUI

struct SettingsSkillsView: View {
  enum Mode: String, CaseIterable, Identifiable {
    case installed
    case marketplace
    var id: Self { self }
  }

  enum StatusFilter: String, CaseIterable, Identifiable {
    case all
    case enabled
    case disabled
    var id: Self { self }

    var label: String {
      switch self {
      case .all: String(localized: "All", table: "SettingsIntegrations")
      case .enabled: String(localized: "Enabled", table: "SettingsIntegrations")
      case .disabled: String(localized: "Disabled", table: "SettingsIntegrations")
      }
    }

    func matches(_ skill: SettingsSkillEntry) -> Bool {
      switch self {
      case .all: true
      case .enabled: skill.enabled
      case .disabled: !skill.enabled
      }
    }
  }

  let controller: SettingsIntegrationsSkillsController
  let canOperate: Bool
  var loadClient: (@MainActor () async -> RemoteAPIClient?)? = nil
  @State private var mode = Mode.installed
  @State private var statusFilter = StatusFilter.all
  @State private var viewingSkill: SettingsSkillEntry?
  @State private var deleteCandidate: SettingsSkillEntry?
  @State private var query = ""
  @State private var marketplace = SettingsSkillMarketplaceID.skillsSH
  @State private var sort = SettingsSkillMarketplaceSort.rank

  var body: some View {
    List {
      Section {
        Picker(SettingsIntegrationsStrings.skills, selection: $mode) {
          Text(SettingsIntegrationsStrings.installed).tag(Mode.installed)
          Text(SettingsIntegrationsStrings.marketplace).tag(Mode.marketplace)
        }
        .pickerStyle(.segmented)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
        .listRowBackground(Color.clear)
      }
      if mode == .installed { installedSections } else { marketplaceSections }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .searchable(
      text: $query,
      placement: .navigationBarDrawer(displayMode: .always),
      prompt: SettingsIntegrationsStrings.searchMarketplace
    )
    .navigationTitle(SettingsIntegrationsStrings.skills)
    .toolbar { refreshButton }
    .confirmationDialog(
      SettingsIntegrationsStrings.deleteSkillTitle,
      isPresented: Binding(
        get: { deleteCandidate != nil },
        set: { if !$0 { deleteCandidate = nil } }
      ),
      titleVisibility: .visible
    ) {
      Button(SettingsIntegrationsStrings.delete, role: .destructive) {
        guard let skill = deleteCandidate else { return }
        Task { await controller.delete(skill) }
      }
      Button(SettingsIntegrationsStrings.cancel, role: .cancel) {}
    } message: {
      Text(SettingsIntegrationsStrings.deleteSkillMessage)
    }
    .sheet(item: $viewingSkill) { skill in
      SkillViewSheet(
        skill: skill,
        projectLocation: controller.access?.context.projectLocation,
        loadClient: loadClient
      )
      .poracodeFormSheetSizing()
    }
    .task(id: marketplaceTaskID) {
      guard mode == .marketplace else { return }
      try? await Task.sleep(for: .milliseconds(250))
      guard !Task.isCancelled else { return }
      await controller.searchMarketplace(marketplace: marketplace, query: query, sort: sort)
    }
  }

  @ViewBuilder
  private var installedSections: some View {
    feedback
    if !controller.skills.isEmpty {
      Section {
        Picker(String(localized: "Status", table: "SettingsIntegrations"), selection: $statusFilter) {
          ForEach(StatusFilter.allCases) { filter in
            Text(filter.label).tag(filter)
          }
        }
        .pickerStyle(.segmented)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
        .listRowBackground(Color.clear)
        .accessibilityIdentifier("native-e2e.skills.status-filter")
      }
    }
    skillSection(.global, title: SettingsIntegrationsStrings.global)
    skillSection(.project, title: SettingsIntegrationsStrings.project)
    SettingsIntegrationsLoadView(
      state: controller.scanState,
      empty: controller.skills.isEmpty,
      emptyMessage: SettingsIntegrationsStrings.noSkills
    )
    .listRowBackground(Color.clear)
  }

  @ViewBuilder
  private var marketplaceSections: some View {
    Section {
      Picker(SettingsIntegrationsStrings.source, selection: $marketplace) {
        Text(SettingsIntegrationsStrings.skillsSH).tag(SettingsSkillMarketplaceID.skillsSH)
        Text(SettingsIntegrationsStrings.skillsDirectory).tag(
          SettingsSkillMarketplaceID.skillsDirectory)
      }
      Picker(SettingsIntegrationsStrings.sort, selection: $sort) {
        ForEach(SettingsSkillMarketplaceSort.allCases, id: \.self) { value in
          Text(SettingsIntegrationsStrings.sort(value)).tag(value)
        }
      }
    }
    if let result = controller.marketplace {
      Section(SettingsIntegrationsStrings.marketplace) {
        ForEach(result.skills) { skill in
          marketplaceRow(skill)
        }
      }
    }
    SettingsIntegrationsLoadView(
      state: controller.marketplaceState,
      empty: controller.marketplace?.skills.isEmpty ?? true,
      emptyMessage: SettingsIntegrationsStrings.noMarketplaceResults
    )
    .listRowBackground(Color.clear)
  }

  @ViewBuilder
  private func skillSection(_ scope: SettingsSkillScope, title: String) -> some View {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let values = controller.skills.filter { skill in
      skill.scope == scope
        && statusFilter.matches(skill)
        && (trimmed.isEmpty
          || skill.name.localizedCaseInsensitiveContains(trimmed)
          || skill.descriptionText.localizedCaseInsensitiveContains(trimmed))
    }
    if !values.isEmpty {
      Section(title) {
        ForEach(values) { skill in skillRow(skill) }
      }
    }
  }

  private func skillRow(_ skill: SettingsSkillEntry) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Button {
          viewingSkill = skill
        } label: {
          VStack(alignment: .leading, spacing: 3) {
            Text(skill.name).font(.headline).foregroundStyle(.primary)
            Text(skill.descriptionText).font(.subheadline).foregroundStyle(.secondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        Spacer(minLength: 8)
        Toggle(
          skill.enabled ? SettingsIntegrationsStrings.disable : SettingsIntegrationsStrings.enable,
          isOn: Binding(
            get: { skill.enabled },
            set: { enabled in Task { await controller.setEnabled(enabled, for: skill) } }
          )
        )
        .labelsHidden()
        .disabled(!canOperate || !skill.mutable || controller.isMutating)
        .poracodeSwitchStyle()
      }
      HStack {
        if !skill.valid {
          Label(SettingsIntegrationsStrings.invalidSkill, systemImage: "exclamationmark.triangle")
        }
        if skill.linked { Label(SettingsIntegrationsStrings.linked, systemImage: "link") }
        if skill.origin == .builtIn {
          Label(SettingsIntegrationsStrings.builtIn, systemImage: "shippingbox")
        }
        Spacer()
        if skill.importState == .available {
          importMenu(skill)
            .poracodeSurfaceButtonStyle()
            .controlSize(.small)
        }
        if skill.mutable {
          Button(SettingsIntegrationsStrings.delete, role: .destructive) { deleteCandidate = skill }
            .poracodeSurfaceButtonStyle(tint: .red)
            .controlSize(.small)
            .disabled(!canOperate || controller.isMutating)
        }
      }
      .font(.caption)
    }
    .padding(.vertical, 4)
    .poracodeRowActions {
      Button(String(localized: "View SKILL.md", table: "SettingsIntegrations"), systemImage: "doc.text") {
        viewingSkill = skill
      }
      if skill.importState == .available {
        importMenu(skill)
      }
      if skill.mutable {
        Button(SettingsIntegrationsStrings.delete, systemImage: "trash", role: .destructive) {
          deleteCandidate = skill
        }
        .disabled(!canOperate || controller.isMutating)
      }
    }
  }

  private func marketplaceRow(_ skill: SettingsMarketplaceSkill) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(skill.name).font(.headline)
      if let description = skill.description { Text(description).foregroundStyle(.secondary) }
      HStack {
        Text(skill.source).font(.caption).foregroundStyle(.secondary)
        Spacer()
        Menu(SettingsIntegrationsStrings.install) {
          Button(SettingsIntegrationsStrings.global) {
            Task { await controller.install(skill, destination: .global) }
          }
          Button(SettingsIntegrationsStrings.project) {
            Task { await controller.install(skill, destination: .project) }
          }
          .disabled(controller.access?.context.projectLocation == nil)
        }
        .poracodeSurfaceButtonStyle()
        .controlSize(.small)
        .disabled(!canOperate || controller.isMutating)
      }
    }
  }

  private func importMenu(_ skill: SettingsSkillEntry) -> some View {
    Menu(SettingsIntegrationsStrings.importSkill) {
      Button(SettingsIntegrationsStrings.copy) {
        Task { await controller.importSkill(skill, destination: .global, mode: .copy) }
      }
      Button(SettingsIntegrationsStrings.link) {
        Task { await controller.importSkill(skill, destination: .global, mode: .link) }
      }
      Button(SettingsIntegrationsStrings.project) {
        Task { await controller.importSkill(skill, destination: .project, mode: .copy) }
      }
      .disabled(controller.access?.context.projectLocation == nil)
    }
    .disabled(!canOperate || controller.isMutating)
  }

  @ViewBuilder private var feedback: some View {
    SettingsIntegrationsFeedbackView(
      notice: controller.notice,
      failure: controller.mutationFailure
    )
  }

  @ToolbarContentBuilder private var refreshButton: some ToolbarContent {
    ToolbarItem(placement: .primaryAction) {
      Button {
        Task { await controller.loadSkills() }
      } label: {
        Label(SettingsIntegrationsStrings.refresh, systemImage: "arrow.clockwise")
      }
    }
  }

  private var marketplaceTaskID: MarketplaceTaskIdentity {
    MarketplaceTaskIdentity(
      mode: mode,
      marketplace: marketplace,
      sort: sort,
      query: query,
      context: controller.access?.context
    )
  }
}

private struct MarketplaceTaskIdentity: Hashable {
  let mode: SettingsSkillsView.Mode
  let marketplace: SettingsSkillMarketplaceID
  let sort: SettingsSkillMarketplaceSort
  let query: String
  let context: SettingsIntegrationsContext?
}

struct SkillViewSheet: View {
  enum DisplayMode: String, CaseIterable, Identifiable {
    case preview
    case raw
    var id: Self { self }
  }

  @Environment(\.dismiss) private var dismiss
  let skill: SettingsSkillEntry
  let projectLocation: ProjectLocation?
  let loadClient: (@MainActor () async -> RemoteAPIClient?)?

  @State private var displayMode = DisplayMode.preview
  @State private var content: String?
  @State private var loading = false
  @State private var loadFailed = false

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        if content != nil {
          Picker(String(localized: "View", table: "SettingsIntegrations"), selection: $displayMode) {
            Text(String(localized: "Preview", table: "SettingsIntegrations")).tag(DisplayMode.preview)
            Text(String(localized: "Raw", table: "SettingsIntegrations")).tag(DisplayMode.raw)
          }
          .pickerStyle(.segmented)
          .padding(.horizontal, 16)
          .padding(.vertical, 8)
        }

        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            metadataHeader
            Divider()
            if loading {
              HStack(spacing: 10) {
                ProgressView()
                Text(SettingsUIStrings.loading)
                  .foregroundStyle(.secondary)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 24)
            } else if let content {
              if displayMode == .raw {
                Text(content)
                  .font(.system(.footnote, design: .monospaced))
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              } else {
                Text(renderedMarkdown(Self.stripFrontmatter(content)))
                  .font(.body)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
            } else if loadFailed {
              ContentUnavailableView(
                String(localized: "Unable to load SKILL.md", table: "SettingsIntegrations"),
                systemImage: "doc.questionmark",
                description: Text(skill.skillFilePath)
              )
              .padding(.vertical, 12)
            }
          }
          .padding(16)
          .poracodeReadableWidth(740)
        }
      }
      .navigationTitle(skill.name)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button(SettingsUIStrings.done, systemImage: "checkmark") { dismiss() }
        }
      }
      .task(id: skill.skillFilePath) {
        await loadContent()
      }
    }
    .tint(.primary)
  }

  private var metadataHeader: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !skill.descriptionText.isEmpty {
        Text(skill.descriptionText)
          .font(.subheadline)
          .foregroundStyle(.secondary)
      }
      HStack(spacing: 10) {
        Label(skill.providerLabel, systemImage: "cpu")
        Label(skill.scopeLabel, systemImage: skill.scope == .global ? "globe" : "folder")
      }
      .font(.caption)
      .foregroundStyle(.secondary)
      Text(skill.skillFilePath)
        .font(.caption2.monospaced())
        .foregroundStyle(.tertiary)
        .textSelection(.enabled)
    }
  }

  private func loadContent() async {
    guard let loadClient else {
      loadFailed = true
      return
    }
    loading = true
    loadFailed = false
    defer { loading = false }
    guard let api = await loadClient() else {
      loadFailed = true
      return
    }
    if let loaded = try? await HostAgentRegistryWire.readExternalFile(
      absolutePath: skill.skillFilePath,
      projectLocation: skill.scope == .project ? projectLocation : nil,
      api: api
    ) {
      content = loaded
    } else {
      loadFailed = true
    }
  }

  private func renderedMarkdown(_ body: String) -> AttributedString {
    (try? AttributedString(
      markdown: body,
      options: .init(interpretedSyntax: .full)
    )) ?? AttributedString(body)
  }

  static func stripFrontmatter(_ content: String) -> String {
    let lines = content.components(separatedBy: .newlines)
    guard lines.first?.trimmingCharacters(in: .whitespaces) == "---" else { return content }
    for index in 1..<lines.count where lines[index].trimmingCharacters(in: .whitespaces) == "---" {
      return lines[(index + 1)...].joined(separator: "\n")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return content
  }
}
