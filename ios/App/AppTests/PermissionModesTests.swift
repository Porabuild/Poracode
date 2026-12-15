import XCTest

@testable import App

/// Mirrors `src/shared/agents/permissionModes.test.ts` and the desktop
/// composer shaping in `permissionModeControls.test.ts`: Auto/Trusted
/// classification, visible options, the Trusted toggle, and default
/// resolution are all driven by the advertised capabilities.
final class PermissionModesTests: XCTestCase {
  // A provider with restricted modes, an Auto mode, and a full bypass.
  private let withAuto: [String: JSONValue] = [
    "approvalPolicies": permissionPolicies([
      ("default", "Default"), ("auto", "Auto mode"), ("acceptEdits", "Accept Edits"),
      ("dontAsk", "Don't Ask"), ("bypassPermissions", "Bypass Permissions"),
    ]),
    "defaultApprovalPolicy": .string("default"),
    "bypassPermissions": .object(["approvalPolicy": .string("bypassPermissions")]),
    "autoApproval": .object(["approvalPolicy": .string("auto")]),
  ]

  // A provider whose only non-restricted mode is the full bypass.
  private let trustedOnly: [String: JSONValue] = [
    "approvalPolicies": permissionPolicies([
      ("default", "Default"), ("acceptEdits", "Accept Edits"), ("bypassPermissions", "Bypass Permissions"),
    ]),
    "defaultApprovalPolicy": .string("acceptEdits"),
    "bypassPermissions": .object(["approvalPolicy": .string("bypassPermissions")]),
  ]

  private let codexLike: [String: JSONValue] = [
    "approvalPolicies": permissionPolicies([("on-request", "On Request"), ("never", "Never Ask")]),
    "sandboxModes": permissionPolicies([
      ("workspace-write", "Workspace Write"), ("read-only", "Read Only"), ("danger-full-access", "Full Access"),
    ]),
    "defaultApprovalsReviewer": .string("auto_review"),
    "bypassPermissions": .object([
      "approvalPolicy": .string("never"), "sandboxMode": .string("danger-full-access"),
    ]),
    "autoApproval": .object([
      "approvalPolicy": .string("on-request"), "approvalsReviewer": .string("auto_review"),
      "sandboxMode": .string("workspace-write"),
    ]),
  ]

  // MARK: - Classification

  func testClassifiesAutoTrustedAndRestrictedPolicies() {
    XCTAssertEqual(PermissionModes.classify(withAuto, policy: "auto"), .auto)
    XCTAssertEqual(PermissionModes.classify(withAuto, policy: "bypassPermissions"), .trusted)
    // Don't Ask is in the shared bypass vocabulary but is not the provider's bypass.
    XCTAssertEqual(PermissionModes.classify(withAuto, policy: "dontAsk"), .restricted)
    XCTAssertEqual(PermissionModes.classify(withAuto, policy: "default"), .restricted)
    XCTAssertEqual(PermissionModes.classify(withAuto, policy: nil), .restricted)
  }

  func testHonorsADeclaredBypassWhoseIDLooksLikeAnotherProvidersAuto() {
    let declared: [String: JSONValue] = [
      "approvalPolicies": permissionPolicies([("default", "Default"), ("never", "Ask When Needed"), ("auto", "Trusted")]),
      "bypassPermissions": .object([
        "approvalPolicy": .string("auto"), "preferDeclaredApprovalPolicy": .bool(true),
      ]),
      "autoApproval": .object(["approvalPolicy": .string("never")]),
    ]
    XCTAssertEqual(PermissionModes.trustedApprovalPolicy(declared), "auto")
    XCTAssertEqual(PermissionModes.classify(declared, policy: "never"), .auto)
    XCTAssertEqual(PermissionModes.classify(declared, policy: "auto"), .trusted)
  }

  func testIgnoresAnAutoDeclarationTheSurfaceDoesNotAdvertise() {
    var missing = trustedOnly
    missing["autoApproval"] = .object(["approvalPolicy": .string("auto")])
    XCTAssertNil(PermissionModes.autoApproval(missing))
    XCTAssertEqual(PermissionModes.classify(missing, policy: "auto"), .restricted)
  }

  func testClassifiesCompleteConfigsAgainstDeclaredReviewerAndSandboxLayers() {
    func kind(_ policy: String, reviewer: String? = nil, sandbox: String?) -> PermissionModeKind {
      PermissionModes.classify(codexLike, approvalPolicy: policy, approvalsReviewer: reviewer, sandboxMode: sandbox)
    }
    XCTAssertEqual(kind("on-request", reviewer: "auto_review", sandbox: "workspace-write"), .auto)
    // An absent reviewer is the provider's default reviewer.
    XCTAssertEqual(kind("on-request", sandbox: "workspace-write"), .auto)
    XCTAssertEqual(kind("on-request", reviewer: "user", sandbox: "workspace-write"), .restricted)
    XCTAssertEqual(kind("on-request", sandbox: "read-only"), .restricted)
    XCTAssertEqual(kind("never", sandbox: "danger-full-access"), .trusted)
    XCTAssertEqual(kind("never", sandbox: "read-only"), .restricted)
    // An omitted sandboxModes list accepts any declared sandbox, so declared
    // Auto/Trusted sandboxes still have to match.
    var withoutSandboxList = codexLike
    withoutSandboxList.removeValue(forKey: "sandboxModes")
    XCTAssertEqual(
      PermissionModes.classify(withoutSandboxList, approvalPolicy: "never", approvalsReviewer: nil,
        sandboxMode: "danger-full-access"), .trusted)
    XCTAssertEqual(
      PermissionModes.classify(withoutSandboxList, approvalPolicy: "never", approvalsReviewer: nil,
        sandboxMode: "read-only"), .restricted)
    XCTAssertEqual(
      PermissionModes.classify(withoutSandboxList, approvalPolicy: "on-request", approvalsReviewer: "auto_review",
        sandboxMode: "read-only"), .restricted)
  }

  // MARK: - Visible options

  func testShowsOnlyAutoAndTrustedByDefaultKeepingAdvertisedOrder() {
    XCTAssertEqual(visible(withAuto, current: "auto", showAll: false), ["auto", "bypassPermissions"])
  }

  func testKeepsTheThreadsCurrentRestrictedPolicySoItsPostureStaysVisible() {
    XCTAssertEqual(visible(withAuto, current: "acceptEdits", showAll: false),
      ["auto", "acceptEdits", "bypassPermissions"])
  }

  func testShowsEveryModeWhenTheSettingIsOn() {
    XCTAssertEqual(visible(withAuto, current: "auto", showAll: true),
      ["default", "auto", "acceptEdits", "dontAsk", "bypassPermissions"])
  }

  func testNeverEmptiesAPickerForAProviderWithoutAutoOrTrusted() {
    let neither: [String: JSONValue] = [
      "approvalPolicies": permissionPolicies([("default", "Default"), ("acceptEdits", "Accept Edits")]),
    ]
    XCTAssertEqual(visible(neither, current: "default", showAll: false), ["default", "acceptEdits"])
  }

  // MARK: - Composer default

  func testMovesAHiddenDefaultToTrustedElseAuto() {
    XCTAssertEqual(PermissionModes.composerDefaultApprovalPolicy(withAuto, showAll: false), "bypassPermissions")
    var autoOnly = withAuto
    autoOnly.removeValue(forKey: "bypassPermissions")
    autoOnly["approvalPolicies"] = permissionPolicies([("default", "Default"), ("auto", "Auto mode")])
    XCTAssertEqual(PermissionModes.composerDefaultApprovalPolicy(autoOnly, showAll: false), "auto")
  }

  func testMovesAHiddenDefaultToTrustedWhenThereIsNoAuto() {
    XCTAssertEqual(PermissionModes.composerDefaultApprovalPolicy(trustedOnly, showAll: false), "bypassPermissions")
  }

  func testKeepsTheProviderDefaultWhenVisibleOrTheSettingIsOn() {
    XCTAssertEqual(PermissionModes.composerDefaultApprovalPolicy(withAuto, showAll: true), "default")
    var autoDefault = withAuto
    autoDefault["defaultApprovalPolicy"] = .string("auto")
    XCTAssertEqual(PermissionModes.composerDefaultApprovalPolicy(autoDefault, showAll: false), "auto")
    var trustedDefault = withAuto
    trustedDefault["defaultApprovalPolicy"] = .string("bypassPermissions")
    XCTAssertEqual(PermissionModes.composerDefaultApprovalPolicy(trustedDefault, showAll: false), "bypassPermissions")
  }

  func testAppliesTrustedElseAutoCompanionsWithoutLeakingRestrictedReviewer() {
    var layered = codexLike
    layered["defaultApprovalPolicy"] = .string("untrusted")
    layered["defaultApprovalsReviewer"] = .string("user")
    layered["defaultSandboxMode"] = .string("read-only")
    let trustedComposer = PermissionModes.composerCapabilities(layered, showAll: false)
    XCTAssertEqual(trustedComposer["defaultApprovalPolicy"], .string("never"))
    XCTAssertNil(trustedComposer["defaultApprovalsReviewer"])
    XCTAssertEqual(trustedComposer["defaultSandboxMode"], .string("danger-full-access"))
    XCTAssertEqual(PermissionModes.composerCapabilities(layered, showAll: true), layered)

    var enterprise = layered
    enterprise["sandboxModes"] = permissionPolicies([
      ("workspace-write", "Workspace Write"), ("read-only", "Read Only"),
    ])
    XCTAssertNil(PermissionModes.trustedApprovalPolicy(enterprise))
    let autoComposer = PermissionModes.composerCapabilities(enterprise, showAll: false)
    XCTAssertEqual(autoComposer["defaultApprovalPolicy"], .string("on-request"))
    XCTAssertEqual(autoComposer["defaultApprovalsReviewer"], .string("auto_review"))
    XCTAssertEqual(autoComposer["defaultSandboxMode"], .string("workspace-write"))
  }

  func testNewDraftsStartOnTrustedElseAutoUnlessAllModesAreShown() {
    let base = ThreadLaunchConfiguration(model: "model")
    XCTAssertEqual(
      HomeQuickComposePermissionDefaults.resolve(base, saved: false, capabilities: withAuto).approvalPolicy,
      "bypassPermissions")
    XCTAssertEqual(
      HomeQuickComposePermissionDefaults.resolve(base, saved: false, capabilities: trustedOnly).approvalPolicy,
      "bypassPermissions")
    XCTAssertEqual(
      HomeQuickComposePermissionDefaults.resolve(base, saved: false, capabilities: withAuto,
        showAllPermissionModes: true).approvalPolicy, "default")
    // A saved restricted choice is the user's own and is kept.
    let saved = ThreadLaunchConfiguration(model: "model", approvalPolicy: "acceptEdits")
    XCTAssertEqual(
      HomeQuickComposePermissionDefaults.resolve(saved, saved: true, capabilities: withAuto).approvalPolicy,
      "acceptEdits")
  }

  // MARK: - Composer controls

  func testComposerOffersAutoAndTrustedWithUnifiedLabels() throws {
    let catalog = try makeCatalog(withAuto)
    let configuration = ThreadConfig(model: "model", approvalPolicy: "auto")
    XCTAssertEqual(catalog.permissionControl, .picker)
    let options = catalog.visiblePermissionOptions(configuration)
    XCTAssertEqual(options.map(\.id), ["auto", "bypassPermissions"])
    XCTAssertEqual(options.map(catalog.permissionOptionLabel),
      [RichChatStrings.autoPermission, RichChatStrings.trustedPermission])
    XCTAssertEqual(catalog.permissionSelectionLabel(configuration), RichChatStrings.autoPermission)
    // Restricted modes keep the provider's label.
    let restricted = ThreadConfig(model: "model", approvalPolicy: "acceptEdits")
    XCTAssertEqual(catalog.visiblePermissionOptions(restricted).map(\.id), ["auto", "acceptEdits", "bypassPermissions"])
    XCTAssertEqual(catalog.permissionSelectionLabel(restricted), "Accept Edits")
  }

  func testComposerShowsEveryModeWhenTheSettingIsOn() throws {
    let catalog = try makeCatalog(withAuto, showAll: true)
    let options = catalog.visiblePermissionOptions(ThreadConfig(model: "model", approvalPolicy: "auto"))
    XCTAssertEqual(options.map(\.id), ["default", "auto", "acceptEdits", "dontAsk", "bypassPermissions"])
    XCTAssertEqual(options.map(catalog.permissionOptionLabel).last, RichChatStrings.trustedPermission)
  }

  func testAutolessProviderCollapsesToATrustedToggle() throws {
    let catalog = try makeCatalog(trustedOnly)
    // The off state falls back to the provider's restricted default.
    XCTAssertEqual(catalog.permissionControl, .trustedToggle(trustedPolicy: "bypassPermissions", fallbackPolicy: "acceptEdits"))
    var configuration = ThreadConfig(model: "model", approvalPolicy: "default")
    XCTAssertFalse(catalog.isTrustedPermissionSelected(configuration))
    XCTAssertTrue(catalog.offersPermissionChoice(configuration))
    catalog.applyTrustedPermission(true, to: &configuration)
    XCTAssertEqual(configuration.approvalPolicy, "bypassPermissions")
    XCTAssertTrue(catalog.isTrustedPermissionSelected(configuration))
    XCTAssertEqual(catalog.permissionSelectionLabel(configuration), RichChatStrings.trustedPermission)
    catalog.applyTrustedPermission(false, to: &configuration)
    XCTAssertEqual(configuration.approvalPolicy, "acceptEdits")
    // The keyboard command toggles the same way.
    let toggled = try XCTUnwrap(NativeComposerConfigCommand.permission.applying(to: configuration, catalog: catalog))
    XCTAssertEqual(toggled.approvalPolicy, "bypassPermissions")
    XCTAssertEqual(try makeCatalog(trustedOnly, showAll: true).permissionControl, .picker)
  }

  func testAutoSelectionAppliesItsDeclaredReviewerAndSandbox() throws {
    var capabilities = codexLike
    capabilities["defaultApprovalsReviewer"] = .string("user")
    capabilities["defaultSandboxMode"] = .string("read-only")
    let catalog = try makeCatalog(capabilities)
    var configuration = ThreadConfig(model: "model", approvalPolicy: "never")
    catalog.applyPermissionPolicy("on-request", to: &configuration)
    XCTAssertEqual(configuration.approvalsReviewer, "auto_review")
    XCTAssertEqual(configuration.sandboxMode, "workspace-write")
    XCTAssertEqual(catalog.permissionSelectionLabel(configuration), RichChatStrings.autoPermission)
    // The same policy with another reviewer is a restricted posture.
    configuration.approvalsReviewer = "user"
    XCTAssertEqual(catalog.permissionSelectionLabel(configuration), "On Request · User")

    // Switching Auto -> Trusted -> Restricted when defaultApprovalsReviewer is absent clears auto_review
    // and never applies danger-full-access sandbox to restricted modes.
    var trustedDefaultCodex = codexLike
    trustedDefaultCodex.removeValue(forKey: "defaultApprovalsReviewer")
    trustedDefaultCodex["approvalPolicies"] = permissionPolicies([
      ("on-request", "On Request"), ("untrusted", "Untrusted"), ("never", "Never Ask"),
    ])
    trustedDefaultCodex["defaultApprovalPolicy"] = .string("never")
    trustedDefaultCodex["defaultSandboxMode"] = .string("danger-full-access")
    let codexCatalog = try makeCatalog(trustedDefaultCodex, showAll: true)
    var next = ThreadConfig(model: "model", approvalPolicy: "never", sandboxMode: "danger-full-access")
    codexCatalog.applyPermissionPolicy("on-request", to: &next)
    XCTAssertEqual(next.approvalsReviewer, "auto_review")
    XCTAssertEqual(next.sandboxMode, "workspace-write")
    codexCatalog.applyPermissionPolicy("never", to: &next)
    XCTAssertEqual(next.approvalsReviewer, "")
    XCTAssertEqual(next.sandboxMode, "danger-full-access")
    codexCatalog.applyPermissionPolicy("on-request", to: &next)
    codexCatalog.applyPermissionPolicy("untrusted", to: &next)
    XCTAssertEqual(next.approvalsReviewer, "")
    XCTAssertNotEqual(next.sandboxMode, "danger-full-access")
  }

  // MARK: - Fixtures

  private func visible(_ capabilities: [String: JSONValue], current: String?, showAll: Bool) -> [String] {
    PermissionModes.visibleApprovalPolicies(capabilities, options: PermissionModes.optionIDs(capabilities["approvalPolicies"]),
      id: { $0 }, currentPolicy: current, showAll: showAll)
  }

  private func makeCatalog(_ capabilities: [String: JSONValue], showAll: Bool = false) throws -> RichChatComposerControlCatalog {
    var capabilities = capabilities
    capabilities["models"] = .array([.object(["id": .string("model"), "label": .string("Model")])])
    let status = try AgentStatusRecord(wire: .object([
      "kind": .string("fixture"), "label": .string("Fixture"),
      "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object(capabilities),
    ]))
    return RichChatComposerControlCatalog(agentStatus: status, presentationMode: .gui,
      configuration: ThreadConfig(model: "model"), showAllPermissionModes: showAll)
  }
}

private func permissionPolicies(_ entries: [(String, String)]) -> JSONValue {
  .array(entries.map { .object(["id": .string($0.0), "label": .string($0.1)]) })
}
