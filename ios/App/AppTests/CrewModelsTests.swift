import XCTest
@testable import App

final class CrewModelsTests: XCTestCase {
  func testDisabledProvidersAreRemovedFromBothCrewRolesAndMenusFollowSettingsOrder() throws {
    let statuses = try ["alpha", "beta", "hidden"].map { kind in
      try AgentStatusRecord(wire: .object([
        "kind": .string(kind), "label": .string(kind), "installed": .bool(true),
        "authState": .string("authenticated"), "capabilities": .object([
          "models": .array([.object(["id": .string("pro"), "label": .string("Pro")])]),
          "presentationMode": .string("gui"),
        ]),
      ]))
    }
    var values = SettingsFixtures.settings
    values["disabledAgents"] = ["hidden"]
    values["providerOrder"] = ["beta", "beta", "alpha"]
    let settings = try JSONDecoding.decode(SettingsDocument.self, from: SettingsFixtures.data(values))
    let catalog = CrewModelCatalog(statuses: statuses, document: settings)
    XCTAssertEqual(catalog.leads.map { $0.agent.kind }, ["beta", "alpha"])
    XCTAssertEqual(catalog.helpers.map { $0.agent.kind }, ["beta", "alpha"])
    let locked = CrewModelCatalog(statuses: statuses, document: settings, leadKind: "hidden",
      currentLead: .init(agentKind: "hidden", model: "pro"))
    XCTAssertTrue(locked.leads.isEmpty)
    XCTAssertEqual(statuses.map(\.kind), ["alpha", "beta", "hidden"])
  }

  private func saved(_ id: String = "crew-one") -> SavedCrew {
    SavedCrew(id: id, name: "Review", lead: .init(agentKind: "alpha", model: "model-pro", fast: false),
      policy: .crewOnly, roles: [.init(id: "reviewer", label: "Reviewer", noEdits: true,
        selection: .init(agentKind: "beta", model: "model-mini", effort: "high", fast: false, contextSize: "128k"),
        fallbacks: [], parallel: 2)])
  }

  func testOldSettingsOmitCrewsAndSparseWritesUseTheExistingRootCodec() throws {
    let older = try JSONDecoding.decode(SettingsReadResponse.self,
      from: SettingsFixtures.data(SettingsFixtures.settingsResponse))
    XCTAssertNil(older.settings.crews)
    XCTAssertNil(older.settings.crossagentPausedProviders)
    XCTAssertNil(older.settings.crossagentHiddenModels)
    XCTAssertTrue(older.settings.savedCrews.isEmpty)
    var patch = SettingsPatch()
    patch[.crews] = try JSONDecoding.decode(SettingsJSON.self,
      from: JSONDecoding.encoder.encode(JSONValue.array([saved().wire])))
    let wire = try SettingsRemoteV3Contract.settingsWriteRequest(JSONDecoding.encoder.encode(patch))
    let value = try JSONDecoding.decode(JSONValue.self, from: wire)
    XCTAssertEqual(Set(value.objectValue?.keys.map { $0 } ?? []), ["crews"])
    XCTAssertEqual(value.objectValue?["crews"]?.arrayValue?.count, 1)
  }

  func testSavedValuesPreserveAbsenceFalseAndMetadataButRuntimeBindingIsClosed() throws {
    var raw = try XCTUnwrap(saved().wire.objectValue)
    raw["favorite"] = .bool(true); raw["lastUsedAt"] = .number(8)
    raw["retainedMetadata"] = .object(["value": .bool(true)])
    var role = try XCTUnwrap(raw["roles"]?.arrayValue?.first?.objectValue)
    role["savedOnly"] = .string("keep")
    raw["roles"] = .array([.object(role)])
    let parsed = try XCTUnwrap(SavedCrew(wire: .object(raw)))
    XCTAssertEqual(parsed.wire, .object(raw))
    XCTAssertNil(parsed.lead.effort)
    XCTAssertEqual(parsed.lead.fast, false)
    let binding = parsed.binding.wire
    XCTAssertNil(binding.objectValue?["retainedMetadata"])
    XCTAssertNil(binding.objectValue?["roles"]?.arrayValue?.first?.objectValue?["savedOnly"])
    XCTAssertNotNil(ThreadCrewBinding(wire: binding))
    var unknown = try XCTUnwrap(binding.objectValue)
    unknown["version"] = .number(2)
    XCTAssertNil(ThreadCrewBinding(wire: .object(unknown)))
    unknown["version"] = .number(1); unknown["futureField"] = .bool(true)
    XCTAssertNil(ThreadCrewBinding(wire: .object(unknown)))
  }

  private func roles(_ count: Int, parallel: Int? = nil) -> [CrewRole] {
    (0..<count).map { index in
      CrewRole(id: "role-\(index)", label: "Role \(index)",
        selection: .init(agentKind: "beta", model: "model-mini"), parallel: index == 0 ? parallel : nil)
    }
  }

  func testRuntimeBindingPinsTheLowestVersionThatHoldsItsRolesAndParallelism() throws {
    func version(_ binding: ThreadCrewBinding) -> Int? { binding.wire.objectValue?["version"]?.numberInt }
    XCTAssertEqual(version(.init(roles: roles(1))), 1)
    XCTAssertEqual(version(.init(roles: roles(6))), 1)
    XCTAssertEqual(version(.init(roles: roles(7))), 3)
    XCTAssertEqual(version(.init(roles: roles(64))), 3)
    XCTAssertEqual(version(.init(roles: roles(1, parallel: 4))), 1)
    XCTAssertEqual(version(.init(roles: roles(1, parallel: 5))), 3)
    XCTAssertEqual(version(.init(roles: roles(1, parallel: 64))), 3)
    // A v3 binding trimmed back within the legacy limits is written as v1 again.
    var trimmed = ThreadCrewBinding(roles: roles(7))
    XCTAssertEqual(trimmed.pinnedVersion, 3)
    trimmed.roles.removeLast()
    XCTAssertEqual(trimmed.pinnedVersion, 1)
    XCTAssertEqual(version(trimmed), 1)
    XCTAssertEqual(SavedCrew(id: "wide", name: "Wide", lead: .init(agentKind: "alpha", model: "model-pro"),
      policy: .crewOnly, roles: roles(7)).binding.pinnedVersion, 3)
  }

  func testRuntimeBindingDecodesVersionsOneAndThreeWithUpToSixtyFourRolesAndKeepsVersionTwoInert() throws {
    let ten = ThreadCrewBinding(name: "Ten", roles: roles(10))
    var raw = try XCTUnwrap(ten.wire.objectValue)
    XCTAssertEqual(raw["version"]?.numberInt, 3)
    let decodedTen = try XCTUnwrap(ThreadCrewBinding(wire: .object(raw)))
    XCTAssertEqual(decodedTen.roles.map(\.id), ten.roles.map(\.id))
    XCTAssertEqual(decodedTen.name, "Ten")
    XCTAssertEqual(decodedTen.pinnedVersion, 3)
    raw["version"] = .number(1)
    XCTAssertEqual(ThreadCrewBinding(wire: .object(raw))?.roles.count, 10)
    raw["version"] = .number(2)
    XCTAssertNil(ThreadCrewBinding(wire: .object(raw)))
    raw["version"] = .number(4)
    XCTAssertNil(ThreadCrewBinding(wire: .object(raw)))
    var widest = try XCTUnwrap(ThreadCrewBinding(roles: roles(64)).wire.objectValue)
    XCTAssertEqual(ThreadCrewBinding(wire: .object(widest))?.roles.count, 64)
    widest["roles"] = .array(roles(65).map(\.runtimeWire))
    XCTAssertNil(ThreadCrewBinding(wire: .object(widest)))
    widest["roles"] = .array([])
    XCTAssertNil(ThreadCrewBinding(wire: .object(widest)))
    let wideRole = try XCTUnwrap(ThreadCrewBinding(roles: roles(1, parallel: 64)).wire)
    XCTAssertEqual(ThreadCrewBinding(wire: wideRole)?.roles.first?.parallelCount, 64)
  }

  func testSavedCrewsAcceptUpToSixtyFourRoles() throws {
    func crew(_ count: Int) -> SavedCrew {
      SavedCrew(id: "wide", name: "Wide", lead: .init(agentKind: "alpha", model: "model-pro"),
        policy: .crewOnly, roles: roles(count))
    }
    XCTAssertNotNil(SavedCrew(wire: crew(64).wire))
    XCTAssertTrue(crew(64).isValid)
    XCTAssertFalse(crew(65).isValid)
    XCTAssertNil(SavedCrew(wire: crew(65).wire))
  }

  func testBoundsUseWireUTF16AndRejectFractionalOrOverflowingIntegers() {
    XCTAssertNil(JSONValue.number(Double(Int.max)).numberInt)
    XCTAssertNil(JSONValue.number(.infinity).numberInt)
    XCTAssertNil(JSONValue.number(.nan).numberInt)
    XCTAssertNil(JSONValue.number(1.5).numberInt)
    XCTAssertEqual(JSONValue.number(-1).numberInt, -1)
    var crew = saved()
    crew.name = String(repeating: "😀", count: 20)
    XCTAssertTrue(crew.isValid)
    crew.name += "😀"
    XCTAssertFalse(crew.isValid)
    var role = saved().roles[0]
    role.parallel = 65
    XCTAssertFalse(role.isValid)
    role.parallel = 64
    XCTAssertTrue(role.isValid)
    role.parallel = 0
    XCTAssertFalse(role.isValid)
    role.parallel = 1; role.fallbacks = Array(repeating: role.selection, count: 4)
    XCTAssertFalse(role.isValid)
  }

  func testRoleNormalizationUsesJavaScriptWhitespaceWithoutMergingDistinctStoredLabels() {
    XCTAssertEqual(CrewWire.collapsed("\u{FEFF}A\t\nB\u{00A0}"), "A B")
    XCTAssertEqual(CrewWire.collapsed("A\u{0085}B"), "A\u{0085}B")
    let roles = [CrewRole(id: "a", label: "A\u{0085}B", selection: .init(agentKind: "fixture", model: "mini")),
      CrewRole(id: "b", label: "A B", selection: .init(agentKind: "fixture", model: "mini"))]
    XCTAssertEqual(CrewWire.normalized(roles).count, 2)
  }

  func testMutationsMergeLatestMetadataAndPreserveUnrelatedRecords() throws {
    let baseline = saved()
    var latest = baseline
    latest.favorite = true; latest.lastUsedAt = 9
    var edit = baseline
    edit.name = "Changed"
    let sibling = saved("crew-sibling").wire
    let mutation = CrewMutation.upsert(edit, basedOn: baseline)
    let result = try mutation.applying(to: [latest.wire, sibling], now: 12)
    let changed = try XCTUnwrap(SavedCrew(wire: result[0]))
    XCTAssertEqual(changed.name, "Changed")
    XCTAssertEqual(changed.favorite, true)
    XCTAssertEqual(changed.lastUsedAt, 9)
    XCTAssertEqual(changed.updatedAt, 12)
    XCTAssertEqual(result[1], sibling)
    XCTAssertTrue(mutation.isSatisfied(by: result))
  }

  func testStaleEditsAndDeletesCannotSilentlyOverwriteAnotherClientsCrew() throws {
    let baseline = saved()
    var otherClient = baseline
    otherClient.roles[0].brief = "Updated elsewhere"
    XCTAssertThrowsError(try CrewMutation.upsert(baseline, basedOn: baseline).applying(to: [otherClient.wire], now: 10)) {
      XCTAssertEqual($0 as? CrewMutationFailure, .conflict)
    }
    XCTAssertThrowsError(try CrewMutation.delete(baseline).applying(to: [otherClient.wire], now: 10)) {
      XCTAssertEqual($0 as? CrewMutationFailure, .conflict)
    }
    let full = (0..<500).map { saved("crew-\($0)").wire }
    XCTAssertThrowsError(try CrewMutation.upsert(saved("new"), basedOn: nil).applying(to: full, now: 10)) {
      XCTAssertEqual($0 as? CrewMutationFailure, .limitReached)
    }
    let almostFull = try CrewMutation.upsert(saved("new"), basedOn: nil).applying(to: Array(full.dropLast()), now: 10)
    XCTAssertEqual(almostFull.count, 500)
    XCTAssertEqual(try CrewMutation.delete(baseline).applying(to: [], now: 10), [])
  }

  func testRemoteHelpersUseRootModelsAndExplicitVisibilityRatherThanGuiVariants() throws {
    let models: [JSONValue] = ["root-pro", "root-mini", "hidden", "variant-hidden", "provider-default-hidden"].map {
      .object(["id": .string($0), "label": .string($0)])
    }
    let alpha = try AgentStatusRecord(wire: .object([
      "kind": .string("alpha"), "label": .string("Alpha"), "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object(["models": .array(models), "runtimeLabel": .string("acp"),
        "defaultHiddenModels": .array([.string("provider-default-hidden")]),
        "presentationCapabilities": .object(["gui": .object(["models": .array([.object(["id": .string("gui-model"), "label": .string("GUI")])])])])]),
      "runtimeVariants": .object(["acp": .object(["presentationMode": .string("gui"), "capabilities": .object([
        "models": .array([.object(["id": .string("variant-model"), "label": .string("Variant")])]),
      ])])]),
    ]))
    var settings = SettingsFixtures.settings
    settings["hiddenModels"] = ["alpha": ["hidden"], "alpha-acp": ["variant-hidden"]]
    let document = try JSONDecoding.decode(SettingsDocument.self, from: SettingsFixtures.data(settings))
    let catalog = CrewModelCatalog(statuses: [alpha], document: document)
    XCTAssertEqual(catalog.leads.map(\.model), ["variant-model"])
    XCTAssertEqual(catalog.helpers.map(\.model), ["root-pro", "root-mini", "provider-default-hidden"])
    let helper = catalog.defaultHelper(for: .init(agentKind: "alpha", model: "root-pro"))
    XCTAssertEqual(helper?.model, "root-mini")
    XCTAssertTrue(CrewModelCatalog(statuses: [alpha], document: document, pausedHelpers: ["alpha"]).helpers.isEmpty)
    settings["crossagentHiddenModels"] = ["alpha": ["root-mini"]]
    let hidden = try JSONDecoding.decode(SettingsDocument.self, from: SettingsFixtures.data(settings))
    XCTAssertFalse(CrewModelCatalog(statuses: [alpha], document: hidden).helpers.contains { $0.model == "root-mini" })
    settings["crossagentPausedProviders"] = ["alpha"]
    let paused = try JSONDecoding.decode(SettingsDocument.self, from: SettingsFixtures.data(settings))
    XCTAssertTrue(CrewModelCatalog(statuses: [alpha], document: paused).helpers.isEmpty)
  }

  func testLeadCapabilityUsesDeclaredConfigurationOwnershipAndPresentation() {
    XCTAssertTrue(CrewModelCatalog.canLead([:], presentation: .gui))
    XCTAssertFalse(CrewModelCatalog.canLead([:], presentation: .terminal))
    XCTAssertFalse(CrewModelCatalog.canLead(["mcpConfigSource": .string("agentSettings")], presentation: .gui))
    let owned: [String: JSONValue] = ["mcpConfigSource": .string("agentSettings"), "crossagentMcpRouting": .string("provider-session")]
    XCTAssertTrue(CrewModelCatalog.canLead(owned, presentation: .gui))
    XCTAssertFalse(CrewModelCatalog.canLead(owned, presentation: .terminal))
  }

  func testHelperPreferencesSurviveTheActualSettingsReadCodec() throws {
    var response = SettingsFixtures.settingsResponse
    var settings = SettingsFixtures.settings
    settings["crossagentPausedProviders"] = ["alpha"]
    settings["crossagentHiddenModels"] = ["beta": ["mini"]]
    response["settings"] = settings
    let canonical = try SettingsRemoteV3Contract.settingsReadResponse(SettingsFixtures.data(response))
    let document = try JSONDecoding.decode(SettingsReadResponse.self, from: canonical).settings
    XCTAssertEqual(document.crossagentPausedProviders, ["alpha"])
    XCTAssertEqual(document.crossagentHiddenModels, ["beta": ["mini"]])
  }

  func testHelperCostHintsMatchJavaScriptWholeWordBoundaries() {
    XCTAssertEqual(CrewModelTier.classify(id: "model-MINI", label: ""), .fastCheap)
    XCTAssertEqual(CrewModelTier.classify(id: "gemini", label: ""), .balanced)
    XCTAssertEqual(CrewModelTier.classify(id: "mini_pro", label: ""), .balanced)
    XCTAssertEqual(CrewModelTier.classify(id: "模型mini模型", label: ""), .fastCheap)
    XCTAssertEqual(CrewModelTier.classify(id: "model", label: "ſpark"), .balanced)
    XCTAssertEqual(CrewModelTier.classify(id: "model", label: "Ultra"), .maximum)
  }

  func testBundledProviderPolicyRetainsPaidOptInsAndRefusesFutureFormats() throws {
    let registry = try XCTUnwrap(ProviderUIRegistry.bundled)
    XCTAssertEqual(registry.version, 2)
    let explicitOff = try XCTUnwrap(registry.providers.first { !$0.value.defaultFastEnabled })
    XCTAssertFalse(registry.fast(for: explicitOff.key))
    XCTAssertFalse(registry.fast(for: explicitOff.key + ":work"))
    let previous = Data(#"{"version":1,"defaultFastEnabled":true,"providers":{"fixture":{"order":0,"defaultFastEnabled":false}}}"#.utf8)
    let legacy = try XCTUnwrap(ProviderUIRegistry.decode(previous))
    XCTAssertFalse(legacy.fast(for: "fixture"))
    XCTAssertEqual(legacy.visibilityKey(for: "fixture", mode: .gui, runtime: nil), "fixture")
    let future = Data(#"{"version":3,"defaultFastEnabled":true,"providers":{"fixture":{"order":0,"defaultFastEnabled":false}}}"#.utf8)
    XCTAssertNil(ProviderUIRegistry.decode(future))
  }

  @MainActor
  func testCrewInspectorTreatsFastOffAndNoFastCarrierAsTheSameSelection() {
    let saved = CrewMemberSelection(agentKind: "alpha", model: "model-pro", effort: "high")
    XCTAssertTrue(CrewInspectorCard.same(.init(agentKind: "alpha", model: "model-pro", effort: "high", fast: false), saved))
    XCTAssertTrue(CrewInspectorCard.same(saved, .init(agentKind: "alpha", model: "model-pro", effort: "high", fast: false)))
    XCTAssertFalse(CrewInspectorCard.same(.init(agentKind: "alpha", model: "model-pro", effort: "high", fast: true), saved))
    XCTAssertFalse(CrewInspectorCard.same(saved, .init(agentKind: "alpha", model: "model-pro", effort: "high", fast: true)))
  }

  @MainActor
  func testFreshHomeDraftReconcilesItsRememberedCrewToTheSavedRosterAndLead() {
    let saved = saved()
    let stale = ThreadCrewBinding(crewID: saved.id, name: "Old name", policy: .crewFirst,
      roles: [.init(id: "reviewer", label: "Reviewer",
        selection: .init(agentKind: "alpha", model: "model-old"))])
    let reconciled = HomeCrewRestore.savedCrew(for: stale, in: [saved],
      currentLead: .init(agentKind: "alpha", model: "model-old", effort: "low"),
      hasConfiguredConfiguration: false)
    XCTAssertEqual(reconciled, saved)
  }

  @MainActor
  func testConfiguredHomeDraftNeverOverwritesItsUserEditedSelection() {
    let saved = saved()
    let stale = ThreadCrewBinding(crewID: saved.id, name: "Old name", policy: .crewOnly,
      roles: [.init(id: "reviewer", label: "Reviewer",
        selection: .init(agentKind: "alpha", model: "model-old"))])
    XCTAssertNil(HomeCrewRestore.savedCrew(for: stale, in: [saved],
      currentLead: .init(agentKind: "alpha", model: "model-old"),
      hasConfiguredConfiguration: true))
  }

  @MainActor
  func testMatchingCrewLeadAndBindingNeedNoReconciliationIncludingAbsentFast() {
    let saved = saved()
    // saved.lead carries fast: false; an absent remembered Fast is equivalent.
    let lead = CrewMemberSelection(agentKind: saved.lead.agentKind, model: saved.lead.model,
      effort: saved.lead.effort)
    XCTAssertNil(HomeCrewRestore.savedCrew(for: saved.binding, in: [saved],
      currentLead: lead, hasConfiguredConfiguration: false))
    // A stale roster still adopts the saved binding when the lead already matches.
    let stale = ThreadCrewBinding(crewID: saved.id, name: saved.name, policy: saved.policy,
      roles: [.init(id: "reviewer", label: "Reviewer", selection: lead)])
    XCTAssertEqual(HomeCrewRestore.savedCrew(for: stale, in: [saved],
      currentLead: lead, hasConfiguredConfiguration: false), saved)
    // No remembered binding or no matching saved crew is a no-op.
    XCTAssertNil(HomeCrewRestore.savedCrew(for: nil, in: [saved], currentLead: lead,
      hasConfiguredConfiguration: false))
    XCTAssertNil(HomeCrewRestore.savedCrew(
      for: ThreadCrewBinding(crewID: "missing", roles: saved.roles), in: [saved],
      currentLead: lead, hasConfiguredConfiguration: false))
  }

  @MainActor
  func testFreshCrewBoundDraftHoldsLaunchOnlyWhileCrewsArePending() {
    let binding = ThreadCrewBinding(crewID: "crew-one", roles: [
      .init(id: "reviewer", label: "Reviewer",
        selection: .init(agentKind: "alpha", model: "model-pro")),
    ])
    // A fresh draft waits only while the saved-crews load has not finished.
    XCTAssertTrue(HomeCrewRestore.holdsLaunch(hasConfiguredConfiguration: false,
      crewsLoadPending: true, remembered: binding))
    XCTAssertFalse(HomeCrewRestore.holdsLaunch(hasConfiguredConfiguration: false,
      crewsLoadPending: false, remembered: binding))
    // A user-edited draft never waits, even before the crews load.
    XCTAssertFalse(HomeCrewRestore.holdsLaunch(hasConfiguredConfiguration: true,
      crewsLoadPending: true, remembered: binding))
    // A crew-less remembered selection never waits.
    XCTAssertFalse(HomeCrewRestore.holdsLaunch(hasConfiguredConfiguration: false,
      crewsLoadPending: true, remembered: ThreadCrewBinding(roles: binding.roles)))
    XCTAssertFalse(HomeCrewRestore.holdsLaunch(hasConfiguredConfiguration: false,
      crewsLoadPending: true, remembered: nil))
  }

  @MainActor
  func testDesignerTemplateSitsAfterBuilderAndSharesTheImplementerSlot() {
    let ids = CrewTemplates.roles.map(\.id)
    XCTAssertEqual(ids.firstIndex(of: "designer"), ids.firstIndex(of: "builder").map { $0 + 1 })
    let designer = CrewTemplates.roles.first { $0.id == "designer" }
    XCTAssertEqual(designer?.englishLabel, "Designer")
    XCTAssertEqual(designer?.builder, true)
    XCTAssertEqual(designer?.englishBrief.isEmpty, false)
    // A crew that already has Builder is not offered a second implementer.
    let builder = CrewTemplates.roles.first { $0.id == "builder" }!
    let selection = CrewMemberSelection(agentKind: "alpha", model: "model-pro")
    let binding = ThreadCrewBinding(policy: .crewOnly, roles: [builder.role(selection: selection)])
    let (next, roleID) = CrewTemplates.addingRole(to: binding, selection: selection)
    XCTAssertEqual(roleID, "reviewer")
    XCTAssertEqual(next.roles.map(\.id), ["builder", "reviewer"])
  }

  @MainActor
  func testBackendAndUITemplatesFollowDesignerAsImplementingRoles() {
    let ids = CrewTemplates.roles.map(\.id)
    let designer = ids.firstIndex(of: "designer")
    XCTAssertEqual(ids.firstIndex(of: "backend"), designer.map { $0 + 1 })
    XCTAssertEqual(ids.firstIndex(of: "ui"), designer.map { $0 + 2 })
    let backend = CrewTemplates.roles.first { $0.id == "backend" }
    XCTAssertEqual(backend?.englishLabel, "Backend")
    XCTAssertEqual(backend?.builder, true)
    XCTAssertEqual(backend?.noEdits, false)
    XCTAssertEqual(backend?.englishBrief.isEmpty, false)
    let ui = CrewTemplates.roles.first { $0.id == "ui" }
    XCTAssertEqual(ui?.englishLabel, "UI")
    XCTAssertEqual(ui?.builder, true)
    XCTAssertEqual(ui?.noEdits, false)
    XCTAssertEqual(ui?.englishBrief.isEmpty, false)
    // They share the implementer slot: a crew that chose Backend is offered no Builder, Designer or UI.
    let selection = CrewMemberSelection(agentKind: "alpha", model: "model-pro")
    let binding = ThreadCrewBinding(policy: .crewOnly, roles: [backend!.role(selection: selection)])
    XCTAssertEqual(CrewTemplates.addingRole(to: binding, selection: selection).1, "reviewer")
  }

  func testSwarmTemplateAndRoleExistWithParallelTwentyFour() {
    let swarm = CrewTemplates.all.first { $0.id == "swarm" }
    XCTAssertNotNil(swarm)
    XCTAssertEqual(swarm?.policy, .crewOnly)
    XCTAssertEqual(swarm?.roles.count, 1)
    XCTAssertEqual(swarm?.roles.first?.id, "swarm")
    XCTAssertEqual(swarm?.roles.first?.parallel, 24)
    let role = CrewTemplates.roles.first { $0.id == "swarm" }
    XCTAssertNotNil(role)
    XCTAssertEqual(role?.noEdits, false)
  }

  func testPairTemplateSidekickRunsTwoInParallel() {
    let pair = CrewTemplates.all.first { $0.id == "pair" }
    XCTAssertNotNil(pair)
    XCTAssertEqual(pair?.roles.first?.id, "sidekick")
    XCTAssertEqual(pair?.roles.first?.parallel, 2)
  }

  func testHiddenCrewLeadIsSupportedAndHiddenHelpersReAdmitWithLabels() throws {
    let status = try AgentStatusRecord(wire: .object([
      "kind": .string("alpha"),
      "label": .string("Alpha"),
      "installed": .bool(true),
      "authState": .string("authenticated"),
      "capabilities": .object([
        "models": .array([
          .object(["id": .string("lead-visible"), "label": .string("Lead Visible")]),
          .object(["id": .string("lead-hidden"), "label": .string("Lead Hidden Label")]),
          .object(["id": .string("helper-hidden"), "label": .string("Helper Hidden Label")]),
        ]),
        "defaultHiddenModels": .array([.string("lead-hidden"), .string("helper-hidden")]),
      ]),
    ]))
    var prefs = SettingsFixtures.settings
    prefs["hiddenModels"] = ["alpha": ["lead-hidden", "helper-hidden"]]
    let document = try JSONDecoding.decode(SettingsDocument.self, from: SettingsFixtures.data(prefs))
    let defaultCatalog = CrewModelCatalog(statuses: [status], document: document)
    let hiddenLead = CrewMemberSelection(agentKind: "alpha", model: "lead-hidden")
    let hiddenHelper = CrewMemberSelection(agentKind: "alpha", model: "helper-hidden")
    XCTAssertTrue(defaultCatalog.supportsLead(hiddenLead))
    XCTAssertEqual(defaultCatalog.label(for: hiddenLead), "Lead Hidden Label")
    XCTAssertEqual(defaultCatalog.label(for: hiddenHelper), "Helper Hidden Label")

    let editorCatalog = CrewModelCatalog(
      statuses: [status],
      document: document,
      currentLead: hiddenLead,
      currentHelpers: [hiddenHelper]
    )
    XCTAssertTrue(editorCatalog.leads.contains { $0.model == "lead-hidden" && $0.label == "Lead Hidden Label" })
    XCTAssertTrue(editorCatalog.helpers.contains { $0.model == "helper-hidden" && $0.label == "Helper Hidden Label" })
  }
}
