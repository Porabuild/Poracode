import Foundation
import XCTest
import UIKit

@testable import App

final class RichChatComposerParityTests: XCTestCase {
  @MainActor
  func testBoundedEditorKeepsItsFinalCaretVisible() async throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let previous = scene.windows.first(where: \.isKeyWindow)
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIViewController()
    let editor = RichChatComposerTextInput.makeEditor(pointSize: 17)
    editor.frame = CGRect(x: 20, y: 80, width: 300, height: 100)
    editor.text = (1...7).map { "Line \($0)" }.joined(separator: "\n")
    editor.selectedRange = NSRange(location: editor.text.utf16.count, length: 0)
    XCTAssertGreaterThan(editor.sizeThatFits(CGSize(width: 300, height: CGFloat.greatestFiniteMagnitude)).height, 100,
      "Measuring must retain the complete document height even when its viewport is bounded")
    window.rootViewController?.view.addSubview(editor)
    window.makeKeyAndVisible()
    defer {
      editor.resignFirstResponder()
      window.isHidden = true
      previous?.makeKey()
    }
    editor.becomeFirstResponder()
    editor.setNeedsLayout()
    editor.layoutIfNeeded()
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while ContinuousClock.now < deadline {
      let caret = editor.caretRect(for: editor.endOfDocument)
      let insertionPoint = CGPoint(x: caret.midX, y: caret.midY)
      if editor.isScrollEnabled, editor.bounds.contains(insertionPoint) { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("Caret did not enter viewport: scroll=\(editor.isScrollEnabled), size=\(editor.contentSize), bounds=\(editor.bounds), caret=\(editor.caretRect(for: editor.endOfDocument)), offset=\(editor.contentOffset), selection=\(editor.selectedRange)")
  }

  func testModeActionsUseDeclaredChoicesAndNormalizeOnlyLegacyPlanDefaults() {
    let modes: [RichChatComposerOption] = [
      .init(id: "autopilot", label: "Autopilot"), .init(id: "plan", label: "Plan"),
    ]
    XCTAssertEqual(RichChatComposerControlCatalog.nonPlanMode(in: modes), "autopilot")
    XCTAssertEqual(RichChatComposerControlCatalog.modeAfterToggling("plan", current: "autopilot", options: modes), "plan")
    XCTAssertEqual(RichChatComposerControlCatalog.modeAfterToggling("plan", current: "plan", options: modes), "autopilot")
    XCTAssertEqual(RichChatComposerControlCatalog.modeAfterToggling("unknown", current: "plan", options: modes), "plan")
    let capabilities: [String: JSONValue] = ["modes": .array([.string("autopilot"), .string("plan")])]
    XCTAssertEqual(RichChatComposerControlCatalog.restoredDraftMode("plan", capabilities: capabilities), "autopilot")
    XCTAssertEqual(RichChatComposerControlCatalog.restoredDraftMode("autopilot", capabilities: capabilities), "autopilot")
    XCTAssertEqual(RichChatComposerControlCatalog.restoredDraftMode("plan", capabilities: [:]), "agent")
    XCTAssertNil(RichChatComposerControlCatalog.restoredDraftMode(nil, capabilities: capabilities))
  }

  @MainActor
  func testNativeSelectionCallbackPublishesItsCurrentTextBeforeTheCaret() {
    var text = "Before", selection: NSRange? = NSRange(location: 6, length: 0)
    var textAtCaretPublication: String?
    let input = RichChatComposerTextInput(
      text: .init(get: { text }, set: { text = $0 }),
      selection: .init(get: { selection }, set: {
        selection = $0
        textAtCaretPublication = text
      }),
      focused: .constant(true), lineLimit: 1...2, placeholder: "Message"
    )
    let coordinator = input.makeCoordinator()
    let view = RichChatComposerTextView()
    view.text = "Before!"
    view.selectedRange = NSRange(location: 7, length: 0)
    // UIKit can report selection while its native text storage already holds
    // the edit. A render must not pair that caret with the previous text.
    coordinator.textViewDidChangeSelection(view)
    XCTAssertEqual(text, "Before!")
    XCTAssertEqual(selection, NSRange(location: 7, length: 0))
    XCTAssertEqual(textAtCaretPublication, "Before!")
  }

  @MainActor
  func testNativeSelectionEchoDoesNotPublishWhileUpdatingOrAfterDismantling() {
    var text = "Model", selection: NSRange? = NSRange(location: 5, length: 0)
    var focused = true
    let input = RichChatComposerTextInput(
      text: .init(get: { text }, set: { text = $0 }),
      selection: .init(get: { selection }, set: { selection = $0 }),
      focused: .init(get: { focused }, set: { focused = $0 }),
      lineLimit: 1...2, placeholder: "Message"
    )
    let coordinator = input.makeCoordinator()
    let view = RichChatComposerTextView()
    view.text = "Native"
    view.selectedRange = NSRange(location: 6, length: 0)
    coordinator.updating = true
    coordinator.textViewDidChangeSelection(view)
    coordinator.textViewDidChange(view)
    XCTAssertEqual(text, "Model")
    XCTAssertEqual(selection, NSRange(location: 5, length: 0))
    coordinator.updating = false
    RichChatComposerTextInput.dismantleUIView(view, coordinator: coordinator)
    coordinator.textViewDidChangeSelection(view)
    coordinator.textViewDidChange(view)
    coordinator.textViewDidEndEditing(view)
    XCTAssertEqual(text, "Model")
    XCTAssertEqual(selection, NSRange(location: 5, length: 0))
    XCTAssertTrue(focused)
  }

  @MainActor
  func testNativeCaretIsCapturedBeforePublishingTextCanRefreshTheView() {
    var text = "Before", selection: NSRange? = NSRange(location: 6, length: 0)
    let view = RichChatComposerTextView()
    view.text = "Before!"
    view.selectedRange = NSRange(location: 7, length: 0)
    let input = RichChatComposerTextInput(
      text: .init(get: { text }, set: {
        text = $0
        // A binding observer may synchronously refresh UIKit's selection.
        view.selectedRange = NSRange(location: 0, length: 0)
      }),
      selection: .init(get: { selection }, set: { selection = $0 }),
      focused: .constant(true), lineLimit: 1...2, placeholder: "Message"
    )
    input.makeCoordinator().textViewDidChangeSelection(view)
    XCTAssertEqual(text, "Before!")
    XCTAssertEqual(selection, NSRange(location: 7, length: 0))
  }

  @MainActor
  func testDeferredEditorRefreshReadsLatestBindingsAndRespectsDismantling() async {
    var text = "Before", selection: NSRange? = NSRange(location: 6, length: 0)
    let input = RichChatComposerTextInput(
      text: .init(get: { text }, set: { text = $0 }),
      selection: .init(get: { selection }, set: { selection = $0 }),
      focused: .constant(false), lineLimit: 1...2, placeholder: "Message"
    )
    let coordinator = input.makeCoordinator()
    let view = RichChatComposerTextView()
    view.text = "Before!"
    view.selectedRange = NSRange(location: 7, length: 0)
    coordinator.scheduleViewUpdate(view)
    text = "Before!"
    selection = NSRange(location: 7, length: 0)
    await withCheckedContinuation { continuation in
      DispatchQueue.main.async { continuation.resume() }
    }
    XCTAssertEqual(view.text, "Before!")
    XCTAssertEqual(view.selectedRange, NSRange(location: 7, length: 0))

    text = "Programmatic replacement"
    selection = NSRange(location: 0, length: 0)
    coordinator.scheduleViewUpdate(view)
    await withCheckedContinuation { continuation in
      DispatchQueue.main.async { continuation.resume() }
    }
    XCTAssertEqual(view.text, text)
    XCTAssertEqual(view.selectedRange, NSRange(location: 0, length: 0))

    coordinator.scheduleViewUpdate(view)
    RichChatComposerTextInput.dismantleUIView(view, coordinator: coordinator)
    text = "Different owner"
    await withCheckedContinuation { continuation in
      DispatchQueue.main.async { continuation.resume() }
    }
    XCTAssertEqual(view.text, "Programmatic replacement")
  }

  func testComposerPermissionsHonorAnExplicitCompoundProviderBypass() throws {
    let agent = try AgentStatusRecord(wire: .object([
      "kind": .string("fixture"), "label": .string("Fixture"),
      "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object([
        "defaultApprovalPolicy": .string("review"),
        "approvalPolicies": .array([
          .object(["id": .string("review"), "label": .string("Review")]),
          .object(["id": .string("auto"), "label": .string("Automatic")]),
        ]),
        "bypassPermissions": .object([
          "approvalPolicy": .string("auto"), "sandboxMode": .string("all-files"),
          "preferDeclaredApprovalPolicy": .bool(true),
        ]),
      ]),
    ]))
    var configuration = ThreadConfig(model: "model")
    let catalog = RichChatComposerControlCatalog(agentStatus: agent, presentationMode: .gui, configuration: configuration)
    XCTAssertEqual(catalog.effectivePermissionPolicy(configuration), "review")
    catalog.applyPermissionPolicy("auto", to: &configuration)
    XCTAssertEqual(configuration.approvalPolicy, "auto")
    XCTAssertEqual(configuration.sandboxMode, "all-files")
    XCTAssertEqual(catalog.permissionSelectionLabel(configuration), RichChatStrings.trustedPermission)
  }

  func testGuiPermissionsUseThePresentationOverride() throws {
    let agent = try AgentStatusRecord(wire: .object([
      "kind": .string("fixture"), "label": .string("Fixture"),
      "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object([
        "approvalPolicies": .array([.object(["id": .string("yolo"), "label": .string("Ask When Needed")])]),
        "presentationCapabilities": .object(["gui": .object([
          "approvalPolicies": .array([.object(["id": .string("never"), "label": .string("Ask When Needed")])]),
        ])]),
      ]),
    ]))
    let catalog = RichChatComposerControlCatalog(agentStatus: agent, presentationMode: .gui, configuration: ThreadConfig(model: "model"))
    XCTAssertEqual(catalog.permissionOptions.map(\.id), ["never"])
  }

  func testContextReloadConfirmationUsesDeclaredCapabilitiesAndStartedSession() throws {
    let previous = ThreadConfig(model: "wide")
    let next = ThreadConfig(model: "wide", contextSize: "400k")
    let capabilities: [String: JSONValue] = [
      "models": .array([.object(["id": .string("wide"), "label": .string("Wide")])]),
      "contextSizes": .array(["1m", "400k"].map { .object(["id": .string($0), "label": .string($0)]) }),
      "contextSizeChangeReloadsSession": .bool(true), "contextSizeReloadStopsSubagents": .bool(true),
    ]
    func catalog(_ capabilities: [String: JSONValue]) throws -> RichChatComposerControlCatalog {
      let agent = try AgentStatusRecord(wire: .object([
        "kind": .string("provider"), "label": .string("Provider"),
        "installed": .bool(true), "authState": .string("authenticated"),
        "capabilities": .object(capabilities),
      ]))
      return RichChatComposerControlCatalog(agentStatus: agent, presentationMode: .gui, configuration: previous)
    }
    let reload = try catalog(capabilities)
    XCTAssertTrue(reload.confirmsContextChange(from: previous, to: next, hasStartedSession: true))
    XCTAssertFalse(reload.confirmsContextChange(from: previous, to: next, hasStartedSession: false))
    XCTAssertTrue(reload.confirmsContextChange(from: previous, to: ThreadConfig(model: "wide", contextSize: "1m"), hasStartedSession: true))
    XCTAssertFalse(reload.confirmsContextChange(from: next, to: next, hasStartedSession: true))
    XCTAssertTrue(reload.contextSizeReloadStopsSubagents)
    let plain = try catalog(capabilities.filter { !["contextSizeChangeReloadsSession", "contextSizeReloadStopsSubagents"].contains($0.key) })
    XCTAssertFalse(plain.confirmsContextChange(from: previous, to: next, hasStartedSession: true))
    XCTAssertFalse(plain.contextSizeReloadStopsSubagents)
  }

  func testContextWindowsKeepTheModelDefaultAndSavedSelection() throws {
    let agent = try AgentStatusRecord(wire: .object([
      "kind": .string("provider"), "label": .string("Provider"),
      "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object([
        "models": .array([.object(["id": .string("wide"), "label": .string("Wide")])]),
        "contextSizes": .array(["200k", "400k", "512k", "1m"].map { .object(["id": .string($0), "label": .string($0)]) }),
        "modelContextSizes": .object(["wide": .array(["1m", "400k", "512k"].map { .string($0) })]),
        "defaultContextSize": .string("200k"),
      ]),
    ]))
    let catalog = RichChatComposerControlCatalog(agentStatus: agent, presentationMode: .gui, configuration: ThreadConfig(model: "wide"))
    XCTAssertEqual(catalog.contextOptions(for: "wide").map(\.id), ["1m", "400k", "512k"])
    XCTAssertEqual(catalog.contextOptions(for: "wide").first?.id, "1m")
    var configuration = ThreadConfig(model: "wide", contextSize: "400k")
    catalog.applyModel("wide", to: &configuration)
    XCTAssertEqual(configuration.contextSize, "400k")
    configuration.contextSize = "512k"
    catalog.applyModel("wide", to: &configuration)
    XCTAssertEqual(configuration.contextSize, "512k")
  }

  func testCapabilityCatalogScopesOptionsToTheSelectedModel() throws {
    let agent = try agentStatus()
    let configuration = ThreadConfig(
      model: "model-a",
      effort: "high",
      contextSize: "128k",
      fast: true,
      thinking: true,
      mode: "agent",
      approvalPolicy: "default"
    )
    let catalog = RichChatComposerControlCatalog(
      agentStatus: agent,
      presentationMode: .gui,
      configuration: configuration
    )

    XCTAssertEqual(catalog.models.map(\.id), ["model-a", "model-b"])
    XCTAssertEqual(catalog.effortOptions(for: "model-a").map(\.id), ["low", "high"])
    XCTAssertEqual(catalog.contextOptions(for: "model-a").map(\.id), ["64k", "128k"])
    XCTAssertTrue(catalog.supportsFast("model-a"))
    XCTAssertTrue(catalog.supportsThinking("model-a"))
    XCTAssertEqual(catalog.modeOptions(for: "model-a").map(\.id), ["agent", "plan"])
    XCTAssertEqual(catalog.permissionOptions.map(\.id), ["default", "never"])
  }

  func testSlashCommandSuggestionsUseAdvertisedGUICommandsAndSkillDisplayNames() throws {
    let catalog = RichChatComposerControlCatalog(
      agentStatus: try agentStatus(),
      presentationMode: .gui,
      configuration: ThreadConfig(model: "model-a")
    )

    XCTAssertEqual(catalog.slashSuggestions(for: "/").map(\.displayID), ["review", "audit"])
    XCTAssertEqual(catalog.slashSuggestions(for: "/re").map(\.displayID), ["review"])
    XCTAssertTrue(catalog.slashSuggestions(for: "/review later").isEmpty)
    XCTAssertEqual(catalog.slashSuggestions(for: "/audit").first?.skill?.name, "audit")
    XCTAssertEqual(catalog.slashSuggestions(for: "Please $au").map(\.displayID), ["audit"])
    XCTAssertEqual(catalog.slashSuggestions(for: "Please $").map(\.displayID), ["audit"])
    XCTAssertEqual(
      catalog.slashSuggestions(for: "Please $au after", selection: NSRange(location: 10, length: 0)).map(\.displayID),
      ["audit"]
    )
    XCTAssertTrue(catalog.slashSuggestions(for: "Please $au after").isEmpty)
    XCTAssertTrue(catalog.slashSuggestions(for: "price$au").isEmpty)
    XCTAssertTrue(catalog.slashSuggestions(for: "Please $au", selection: NSRange(location: 7, length: 3)).isEmpty)

    let liveCatalog = RichChatComposerControlCatalog(
      agentStatus: try agentStatus(),
      presentationMode: .gui,
      configuration: ThreadConfig(model: "model-a"),
      threadSlashCommands: [RemoteSlashCommand(id: "live", label: "Live command")]
    )
    XCTAssertEqual(liveCatalog.slashSuggestions(for: "/").map(\.displayID), ["live"])
  }

  func testDollarSkillsReplaceOnlyTheTokenAtTheCaret() throws {
    for prefix in ["", "Please ", "Please\n", "😀 "] {
      let draft = "\(prefix)$rev suffix"
      let reference = try XCTUnwrap(RichChatSkillReference.atCaret(
        in: draft, selection: NSRange(location: prefix.utf16.count + 4, length: 0)
      ))
      XCTAssertEqual(reference.query, "rev")
      XCTAssertEqual(reference.removingToken(from: draft), "\(prefix) suffix")
      XCTAssertEqual(reference.range.location, prefix.utf16.count)
    }
    XCTAssertNil(RichChatSkillReference.atCaret(in: "cost$rev"))
    XCTAssertNil(RichChatSkillReference.atCaret(in: "$rev "))
    XCTAssertNil(RichChatSkillReference.atCaret(in: "$rev", selection: NSRange(location: 0, length: 4)))
    XCTAssertEqual(RichChatSkillReference.atCaret(in: "$")?.removingToken(from: "$"), "")
  }

  @MainActor
  func testComposerHardwareSubmitKeepsMultilineInputAvailable() throws {
    let editor = RichChatComposerTextView()
    var submitted = false
    editor.submit = { submitted = true }
    let command = try XCTUnwrap(editor.keyCommands?.first { $0.input == "\r" && $0.modifierFlags.isEmpty })
    XCTAssertTrue(command.wantsPriorityOverSystemBehavior)
    editor.perform(command.action)
    XCTAssertTrue(submitted)
    editor.insertText("first\nsecond")
    XCTAssertEqual(editor.text, "first\nsecond")
  }

  func testRemoteThreadRetainsOptionalSessionScopedSlashCommands() throws {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "thread-1",
      "projectId": "project-1",
      "title": "Thread",
      "agentKind": "provider",
      "config": ["model": "model-a"],
      "status": "idle",
      "attention": "none",
      "createdAt": "2026-08-22T00:00:00Z",
      "updatedAt": "2026-08-22T00:00:00Z",
      "slashCommands": [["id": "live", "label": "Live command"]],
    ])

    let thread = try JSONDecoder().decode(RemoteThread.self, from: data)
    XCTAssertEqual(thread.slashCommands, [RemoteSlashCommand(id: "live", label: "Live command")])
  }

  func testMCPMentionsEnableTheMatchingConfigAndCreateStructuredSegments() throws {
    let browser = try XCTUnwrap(
      RichChatMCPMentionCatalog.suggestions(for: "@bro").first
    )
    var configuration = ThreadConfig(model: "model-a")

    RichChatMCPMentionCatalog.enable(browser.configKey, in: &configuration)
    XCTAssertEqual(configuration.browserMcp, true)
    XCTAssertEqual(browser.selection.segment, .mcp(id: "browser", name: HomeStrings.browser))
    XCTAssertEqual(
      RichChatMCPMentionCatalog.suggestions(for: "Please inspect @bro").first?.id,
      "browser"
    )
    XCTAssertTrue(RichChatMCPMentionCatalog.suggestions(for: "@browser later").isEmpty)

    RichChatMCPMentionCatalog.disable(browser.id, in: &configuration)
    XCTAssertEqual(configuration.browserMcp, false)
  }

  func testTrailingMentionTriggerMatchesCompactComposerBoundaries() throws {
    let root = try XCTUnwrap(RichChatMentionTrigger.trailing(in: "@"))
    XCTAssertEqual(root.query, "")
    XCTAssertEqual(root.removingToken(from: "@"), "")

    let inline = try XCTUnwrap(RichChatMentionTrigger.trailing(in: "Inspect @src/main"))
    XCTAssertEqual(inline.query, "src/main")
    XCTAssertEqual(inline.removingToken(from: "Inspect @src/main"), "Inspect ")

    XCTAssertNil(RichChatMentionTrigger.trailing(in: "me@example.com"))
    XCTAssertNil(RichChatMentionTrigger.trailing(in: "Inspect @src/main now"))
    XCTAssertNil(RichChatMentionTrigger.trailing(in: "Inspect @src@main"))
  }

  func testModelChangeResetsOnlyCapabilitiesTheNextModelCannotUse() throws {
    let agent = try agentStatus()
    var configuration = ThreadConfig(
      model: "model-a",
      effort: "high",
      contextSize: "128k",
      fast: true,
      thinking: true
    )
    let catalog = RichChatComposerControlCatalog(
      agentStatus: agent,
      presentationMode: .gui,
      configuration: configuration
    )

    catalog.applyModel("model-b", to: &configuration)

    XCTAssertEqual(configuration.model, "model-b")
    XCTAssertEqual(configuration.effort, "low")
    XCTAssertEqual(configuration.contextSize, "64k")
    XCTAssertEqual(configuration.fast, false)
    XCTAssertEqual(configuration.thinking, false)
  }

  func testWorkflowToggleIsOfferedOnlyForAdvertisedModelsWithProviderOrFallbackLabel() throws {
    let configuration = ThreadConfig(model: "model-a")
    let generic = try workflowCatalog(configuration: configuration)
    XCTAssertTrue(generic.supportsWorkflows("model-a"))
    XCTAssertFalse(generic.supportsWorkflows("model-b"))
    XCTAssertFalse(generic.supportsWorkflows("unknown"))
    XCTAssertEqual(generic.workflowsLabel, RichChatStrings.workflows)

    let named = try workflowCatalog(configuration: configuration, label: .string("Provider Flows"))
    XCTAssertEqual(named.workflowsLabel, "Provider Flows")
    let blank = try workflowCatalog(configuration: configuration, label: .string("  "))
    XCTAssertEqual(blank.workflowsLabel, RichChatStrings.workflows)

    // A catalog whose provider advertises nothing never offers the toggle.
    let none = RichChatComposerControlCatalog(
      agentStatus: try agentStatus(), presentationMode: .gui, configuration: configuration)
    XCTAssertFalse(none.supportsWorkflows("model-a"))
  }

  func testPresentationOverridesScopeTheWorkflowCapabilities() throws {
    let agent = try AgentStatusRecord(wire: .object([
      "kind": .string("provider"), "label": .string("Provider"),
      "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object([
        "models": .array([.object(["id": .string("model-a"), "label": .string("Model A")])]),
        "workflowModels": .array([.string("model-a")]),
        "workflowLabel": .string("Root Flows"),
        "presentationCapabilities": .object([
          "gui": .object([
            "models": .array([.object(["id": .string("model-a"), "label": .string("Model A")])]),
            "workflowModels": .array([.string("model-a")]),
            "workflowLabel": .string("GUI Flows"),
          ]),
          "terminal": .object([
            "models": .array([.object(["id": .string("model-a"), "label": .string("Model A")])])
          ]),
        ]),
      ]),
    ]))

    let gui = HomeComposerCatalog.capabilities(for: agent, presentationMode: .gui)
    XCTAssertTrue(HomeComposerCatalog.supportsWorkflows(capabilities: gui, modelID: "model-a"))
    XCTAssertEqual(HomeComposerCatalog.workflowLabel(capabilities: gui), "GUI Flows")
    let terminal = HomeComposerCatalog.capabilities(for: agent, presentationMode: .terminal)
    XCTAssertFalse(
      HomeComposerCatalog.supportsWorkflows(capabilities: terminal, modelID: "model-a"),
      "a surface override that omits the capability never inherits the root list")
    XCTAssertNil(HomeComposerCatalog.workflowLabel(capabilities: terminal))
  }

  func testModelChangeClearsWorkflowsOnUnsupportedModelsAndNeverDefaultsThemOn() throws {
    var configuration = ThreadConfig(model: "model-a", workflows: true)
    let catalog = try workflowCatalog(configuration: configuration)

    catalog.applyModel("model-a", to: &configuration)
    XCTAssertEqual(configuration.workflows, true, "a supported model keeps the choice")

    catalog.applyModel("model-b", to: &configuration)
    XCTAssertEqual(configuration.model, "model-b")
    XCTAssertEqual(configuration.workflows, false)

    catalog.applyModel("model-a", to: &configuration)
    XCTAssertEqual(configuration.workflows, false, "switching back never turns the mode on")

    var absent = ThreadConfig(model: "model-a")
    catalog.applyModel("model-b", to: &absent)
    XCTAssertNil(absent.workflows, "an absent choice stays absent")
    catalog.applyModel("model-a", to: &absent)
    XCTAssertNil(absent.workflows)

    var exact = ThreadConfig(model: "model-a", workflows: true)
    catalog.applyExactModelSelection("model-b", to: &exact)
    XCTAssertEqual(exact.workflows, false)
  }

  func testWorkflowsRoundTripThroughThreadConfigAndLaunchBridges() throws {
    let configuration = ThreadConfig(model: "model-a", workflows: true)
    XCTAssertEqual(configuration.richChatObject["workflows"], .bool(true))
    XCTAssertEqual(ThreadLaunchConfiguration(configuration).workflows, true)
    XCTAssertEqual(ThreadConfig(ThreadLaunchConfiguration(configuration)), configuration)
    XCTAssertEqual(configuration.lifecycleLaunchConfiguration.workflows, true)

    let decoded = try JSONDecoder().decode(
      ThreadConfig.self, from: Data(#"{"model":"model-a","workflows":true}"#.utf8))
    XCTAssertEqual(decoded.workflows, true)
    let legacy = try JSONDecoder().decode(
      ThreadConfig.self, from: Data(#"{"model":"model-a","thinking":true}"#.utf8))
    XCTAssertNil(legacy.workflows, "a config written before the toggle decodes as absent")
    XCTAssertNil(ThreadConfig(model: "model-a").richChatObject["workflows"])

    let launch = try JSONEncoder().encode(ThreadLaunchConfiguration(model: "model-a"))
    XCTAssertFalse(String(decoding: launch, as: UTF8.self).contains("workflows"))
  }

  func testThreadConfigProjectsLosslesslyIntoTheNextSend() {
    let configuration = ThreadConfig(
      model: "model-a",
      effort: "high",
      contextSize: "128k",
      fast: true,
      thinking: true,
      mode: "plan",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxMode: "workspace-write",
      browserMcp: true,
      crossagentMcp: false,
      computerUse: true,
      chromeMcp: false
    )

    XCTAssertEqual(configuration.richChatObject["model"], .string("model-a"))
    XCTAssertEqual(configuration.richChatObject["effort"], .string("high"))
    XCTAssertEqual(configuration.richChatObject["contextSize"], .string("128k"))
    XCTAssertEqual(configuration.richChatObject["fast"], .bool(true))
    XCTAssertEqual(configuration.richChatObject["thinking"], .bool(true))
    XCTAssertEqual(configuration.richChatObject["mode"], .string("plan"))
    XCTAssertEqual(configuration.richChatObject["approvalPolicy"], .string("never"))
    XCTAssertEqual(configuration.richChatObject["sandboxMode"], .string("workspace-write"))
    XCTAssertEqual(configuration.richChatObject["browserMcp"], .bool(true))
    XCTAssertEqual(configuration.richChatObject["computerUse"], .bool(true))
  }

  func testHomeComposerConfigurationBridgePreservesEveryProviderField() {
    let launch = ThreadLaunchConfiguration(
      model: "model-a",
      effort: "high",
      contextSize: "128k",
      fast: true,
      thinking: true,
      mode: "plan",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxMode: "workspace-write",
      browserMcp: true,
      crossagentMcp: false,
      computerUse: true,
      chromeMcp: false
    )

    let composer = ThreadConfig(launch)
    XCTAssertEqual(ThreadLaunchConfiguration(composer), launch)
  }

  func testHomeComposerOffersTheSharedCapabilityDrivenControls() throws {
    let composer = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")
    let actions = try Self.source("App/Features/Home/HomeComposerActions.swift")
    let mentions = try Self.source("App/Features/Home/HomeComposerMentions.swift")
    let selectors = try Self.source("App/Features/Home/HomeComposerSelectorSheets.swift")
    let support = try Self.source("App/Features/Home/HomeComposerSupport.swift")
      + Self.source("App/Models/Threads/ThreadConfigurationConversions.swift")

    let fields = try Self.source("App/Features/Home/QuickCompose/HomeQuickComposeControls.swift")
    XCTAssertTrue(fields.contains("RichChatComposerConfigurationFields("))
    XCTAssertTrue(composer.contains("effectiveConfiguration.map { ThreadConfig($0) }"))
    XCTAssertTrue(selectors.contains("RichChatStrings.composerControls"))
    XCTAssertTrue(support.contains("configuredConfiguration = ThreadLaunchConfiguration"))
    XCTAssertTrue(support.contains("contextSize: configuration.contextSize"))
    XCTAssertTrue(support.contains("thinking: configuration.thinking"))
    XCTAssertTrue(support.contains("workflows: configuration.workflows"))
    XCTAssertTrue(support.contains("mode: configuration.mode"))
    XCTAssertTrue(support.contains("approvalPolicy: configuration.approvalPolicy"))
    XCTAssertTrue(support.contains("approvalsReviewer: configuration.approvalsReviewer"))
    XCTAssertTrue(support.contains("sandboxMode: configuration.sandboxMode"))
    XCTAssertTrue(mentions.contains("RichChatMentionSuggestionsView("))
    XCTAssertTrue(mentions.contains("fileMentionController.selectProject(selectedProject)"))
    XCTAssertTrue(mentions.contains("fileMentions.append(entry.path)"))
    XCTAssertTrue(mentions.contains("mentionedMCPs.append(selection)"))
    XCTAssertTrue(actions.contains("ThreadPromptSegment.file(path:"))
    XCTAssertTrue(actions.contains(".mcp(id: $0.id, name: $0.name)"))
  }

  /// Workflow mode is a per-draft choice on quick compose: it starts off, is
  /// never restored from a saved draft or an earlier thread, is reset with the
  /// other per-draft toggles, and reaches the launch config only while the
  /// selected model offers it.
  func testHomeComposerKeepsWorkflowModePerDraftAndGatedByTheModel() throws {
    let composer = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")
    let state = try Self.source("App/Features/Home/QuickCompose/HomeQuickComposeState.swift")
    let support = try Self.source("App/Features/Home/HomeComposerSupport.swift")
      + Self.source("App/Models/Threads/ThreadConfigurationConversions.swift")

    XCTAssertTrue(state.contains("var configuredConfiguration: ThreadLaunchConfiguration?"))
    XCTAssertTrue((composer + state).contains("configuredConfiguration = nil"))
    XCTAssertTrue(support.contains("HomeComposerCatalog.supportsWorkflows("))
    XCTAssertTrue(support.contains("configuration.workflows = nil"))
    XCTAssertTrue(support.contains(#""workflowModels", "workflowLabel""#))
  }

  func testComposerSurfaceOffersNativeControlsAndAllAttachmentSources() throws {
    let composer = try Self.source("App/Features/RichChat/UI/RichChatComposerView.swift")
    let mentions = try Self.source("App/Features/RichChat/UI/RichChatComposerMentions.swift")
    let controls = try [
      "App/Features/RichChat/UI/RichChatComposerConfiguration.swift",
      "App/Features/RichChat/UI/RichChatComposerConfigurationFields.swift",
    ].map(Self.source).joined(separator: "\n")
    let attachments = try Self.source(
      "App/Features/RichChat/UI/RichChatComposerAttachments.swift"
    )
    let context = try Self.source("App/Features/RichChat/UI/RichChatComposerContextBar.swift")

    let sheets = try Self.source("App/Features/RichChat/UI/RichChatComposerSheets.swift")
    XCTAssertTrue(composer.contains("composerControlsSheet(presentation)"))
    XCTAssertTrue(sheets.contains("RichChatComposerControlsSheet("))
    XCTAssertTrue(composer.contains("configuration.richChatObject"))
    XCTAssertTrue(composer.contains("slashCommandPanel"))
    XCTAssertTrue(composer.contains(#"draft = "/\(command.displayID) ""#))
    XCTAssertTrue(composer.contains("skills.append(skill)"))
    XCTAssertTrue(mentions.contains("queuedSegments.append(.file(path: entry.path))"))
    XCTAssertTrue(context.contains("case .file(let path): \"@\\(path)\""))
    XCTAssertTrue(composer.contains("!skills.isEmpty || !mcps.isEmpty"))
    XCTAssertTrue(controls.contains("capabilities[\"slashCommands\"]"))
    XCTAssertTrue(controls.contains("if let threadSlashCommands"))
    XCTAssertTrue(controls.contains("Picker(HomeStrings.model"))
    XCTAssertTrue(controls.contains("Toggle(HomeStrings.fast"))
    XCTAssertTrue(controls.contains("Toggle(RichChatStrings.thinking"))
    XCTAssertTrue(controls.contains("Toggle(catalog.workflowsLabel"))
    XCTAssertTrue(controls.contains("optionalBooleanBinding(\\.workflows)"))
    XCTAssertTrue(controls.contains("optionalBooleanBinding(\\.browserMcp)"))
    XCTAssertTrue(controls.contains("optionalBooleanBinding(\\.crossagentMcp)"))
    XCTAssertTrue(controls.contains("optionalBooleanBinding(\\.chromeMcp)"))
    XCTAssertTrue(controls.contains("optionalBooleanBinding(\\.computerUse)"))
    for source in [
      "HomeStrings.photos", "HomeStrings.screenshots", "HomeStrings.camera", "HomeStrings.files",
    ] {
      XCTAssertTrue(attachments.contains(source), source)
    }
  }

  func testActiveTurnComposerQueuesSteerAndOnlyShowsStopWhileEmpty() throws {
    let composer = try Self.source("App/Features/RichChat/UI/RichChatComposerView.swift")
    let inlineControls = try Self.source(
      "App/Features/RichChat/UI/RichChatComposerInlineControls.swift"
    )
    let thread = try Self.source("App/Features/RichChat/UI/Pages/RichChatThreadView.swift")
    let threadResume = try Self.source("App/Features/RichChat/UI/Pages/RichChatThreadResume.swift")
    let resume = try Self.source("App/Features/RichChat/UI/RichChatComposerResume.swift")

    XCTAssertTrue(
      inlineControls.contains("(isTurnActive || isSending || canInterruptSettledWork) && !hasPrompt")
    )
    XCTAssertTrue(
      inlineControls.contains("hasTrailingAction || canInterruptSettledWork"),
      "The collapsed pill keeps the trailing slot for settled foreground work"
    )
    XCTAssertTrue(threadResume.contains("var canInterruptSettledWork"))
    XCTAssertTrue(
      thread.contains(
        ".environment(\\.richChatCanInterruptSettledWork, canInterruptSettledWork)")
    )
    // Steer stays the default while a turn is active; the queue path is the
    // explicit long-press alternative on the send button.
    XCTAssertTrue(composer.contains("let queuesSteer = turnActive && !queueInsteadOfSteer"))
    XCTAssertTrue(composer.contains("let queuesFollowUp = turnActive && queueInsteadOfSteer"))
    XCTAssertTrue(composer.contains("controller.queueFollowUp("))
    XCTAssertTrue(composer.contains("controller.setPendingSteer("))
    XCTAssertTrue(composer.contains("RichSetPendingSteerInput("))
    // Typed and resume sends decline a pending approval through one helper.
    XCTAssertTrue(composer.contains("guard await declinePendingApproval()"))
    XCTAssertTrue(resume.contains("RichChatPresentation.composerDenyResolution"))
    XCTAssertTrue(resume.contains("requestController.resolve(denial"))
    XCTAssertTrue(thread.contains("thread?.status == \"working\""))
    XCTAssertFalse(thread.contains("\"needs_reply\"].contains(status)"))
  }

  func testAttachmentOnlyComposerSubmitsWithAnEmptyPrompt() throws {
    let composer = try Self.source("App/Features/RichChat/UI/RichChatComposerView.swift")
    let home = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")
    let actions = try Self.source("App/Features/Home/HomeComposerActions.swift")
    let pendingSteer = try Self.source("App/Features/RichChat/RichPendingSteer.swift")

    // Attachments alone arm the send affordance and let the submission
    // through as prompt "" plus attachment segments (host sendable-input rule).
    XCTAssertTrue(composer.contains("let canSend = hasPrompt || !attachments.isEmpty"))
    XCTAssertTrue(
      composer.contains("hasTrailingAction: canSend || isTurnActive || controller.state.isSending")
    )
    XCTAssertTrue(composer.contains("hasPrompt: canSend,"))
    XCTAssertTrue(composer.contains("guard !text.isEmpty || !attachmentSegments.isEmpty"))
    XCTAssertTrue(home.contains("|| !draft.attachments.isEmpty"))
    XCTAssertTrue(home.contains("draft.attachments.map(\\.name).joined(separator: \" \")"))
    XCTAssertTrue(home.contains("guard ownsCurrentConnection, !draft.starting, !draft.importing"))
    XCTAssertTrue(actions.contains("guard canStart, RichPromptSegment.isSendable(prompt: text, segments: draft.additionalSegments) || !draft.attachments.isEmpty"))
    XCTAssertTrue(
      pendingSteer.contains(
        "static func isSendable(prompt: String, segments: [RichPromptSegment]?) -> Bool"
      )
    )
  }

  func testNewComposerStringsAreTranslatedInEveryLocale() throws {
    let locales: Set<String> = [
      "en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "tr", "uk", "vi", "zh-Hans",
    ]
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("App/Resources/Localizable.xcstrings")
    let root = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    )
    let strings = try XCTUnwrap(root["strings"] as? [String: Any])

    for key in [
      "rich_chat_composer_controls", "rich_chat_thinking", "rich_chat_remove_skill_action",
      "rich_chat_remove_file_action",
    ] {
      let entry = try XCTUnwrap(strings[key] as? [String: Any], key)
      let localizations = try XCTUnwrap(entry["localizations"] as? [String: Any], key)
      XCTAssertEqual(Set(localizations.keys), locales, key)
      for (locale, raw) in localizations {
        let localization = try XCTUnwrap(raw as? [String: Any], "\(key):\(locale)")
        let unit = try XCTUnwrap(
          localization["stringUnit"] as? [String: Any], "\(key):\(locale)"
        )
        XCTAssertFalse(
          (unit["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ?? true,
          "\(key):\(locale)"
        )
      }
    }
  }

  func testCompactConversationKeepsTranscriptPrimaryAndDocksActionsAtTheComposer() throws {
    let thread = try Self.source("App/Features/RichChat/UI/Pages/RichChatThreadView.swift")
    let layout = try Self.source(
      "App/Features/RichChat/UI/Components/RichChatResponsiveLayout.swift"
    )
    let transcript = try Self.source(
      "App/Features/RichChat/UI/Views/RichChatTranscriptSurface.swift"
    )
    let timeline = try Self.source("App/Features/RichChat/UI/RichChatTimelineView.swift")
    let jumpControl = try Self.source("App/Features/RichChat/UI/RichChatTimelineJumpControl.swift")
    let pageState = try Self.source(
      "App/Features/RichChat/UI/Pages/RichChatThreadPageState.swift"
    )
    let dock = try Self.source("App/Features/RichChat/UI/RichChatCompactControlDock.swift")
    let infoControls = try Self.source(
      "App/Features/RichChat/UI/RichChatCompactInfoControls.swift"
    )
    let inspector = try Self.source("App/Features/RichChat/UI/RichChatRightPanelView.swift")
    let providerUsage = try Self.source("App/Features/RichChat/UI/RichChatProviderUsage.swift")
    let checkpoints = try Self.source("App/Features/RichChat/UI/RichChatCheckpointView.swift")
    let poracodeGlass = try Self.source("App/Features/Components/PoracodeGlass.swift")

    XCTAssertTrue(thread.contains("RichChatResponsiveLayout"))
    let navigation = try Self.source("App/Features/SideChat/RichChatSideChatPresentation.swift")
    XCTAssertTrue(thread.contains("RichChatNavigationChrome("))
    XCTAssertTrue(navigation.contains("poracodeNavigationBarChrome"))
    XCTAssertFalse(thread.contains(".toolbarBackground(.ultraThinMaterial"))
    XCTAssertTrue(poracodeGlass.contains("toolbarBackground(.hidden, for: .navigationBar)"))
    XCTAssertTrue(poracodeGlass.contains("if #available(iOS 26.0, *)"))
    XCTAssertTrue(thread.contains("PoracodeToolbarTitle {"))
    XCTAssertTrue(layout.contains("size.width >= RichChatInspectorGeometry.minimumOverlayWidth"))
    XCTAssertTrue(layout.contains("poracodeInspectorOverlaySurface(enabled:"))
    XCTAssertTrue(layout.contains("VStack(spacing: 0)"))
    XCTAssertTrue(layout.contains("RichChatCompactOverlayHeightPreferenceKey"))
    XCTAssertTrue(layout.contains("availableHeight >= 500"))
    XCTAssertTrue(layout.contains("\\.richChatCompactOverlayClearance"))
    XCTAssertFalse(layout.contains("showsInspector ? 0 : compactOverlayHeight"))
    XCTAssertTrue(timeline.contains("@Environment(\\.richChatCompactOverlayClearance)"))
    XCTAssertTrue(timeline.contains("guard find.isPresented, keyboardTop > 0 else { return compactOverlayClearance }"))
    XCTAssertTrue(timeline.contains("bottomClearance: bottomClearance"))
    XCTAssertTrue(jumpControl.contains(".padding(.bottom, bottomClearance + 12)"))
    XCTAssertTrue(thread.contains("RichChatCompactControlDock("))
    XCTAssertFalse(thread.contains(".frame(maxHeight: 250)"))
    XCTAssertTrue(thread.contains("RichChatThreadInspector("))
    XCTAssertEqual(inspector.components(separatedBy: "RichChatControlPanel(").count - 1, 1)
    XCTAssertTrue(transcript.contains("RichChatTimelineView("))
    XCTAssertLessThan(thread.split(separator: "\n").count, 300)
    XCTAssertTrue(dock.contains("prefix(1)"), "Only the first actionable request is docked")
    XCTAssertTrue(dock.contains("suite.conversation.clearPendingSteer()"))
    for destination in [
      "destination: .plan", "destination: .backgroundTasks", "destination: .media",
      "destination: .errors", "destination: .goal",
      "destination: .git(projectLocation)",
    ] {
      XCTAssertTrue(dock.contains(destination), destination)
    }
    XCTAssertTrue(dock.contains(".sheet(item: $destination, onDismiss: { workflowPresenter?.presentPending() })"),
      "A roster must finish dismissing before the window opens its pending workflow viewer")
    XCTAssertTrue(infoControls.contains("PoracodeCompactControlGroup"))
    XCTAssertTrue(infoControls.contains(".buttonStyle(.plain)"))
    XCTAssertTrue(layout.contains(".overlay(alignment: .bottom)"))
    XCTAssertFalse(layout.contains("safeAreaBar("))
    XCTAssertTrue(layout.contains("PoracodeGlassGroup(spacing: 2)"))
    XCTAssertEqual(layout.components(separatedBy: "\n              composer\n").count - 1, 1,
      "Panel toggles must retain one composer and its keyboard focus")
    XCTAssertTrue(dock.contains("poracodeZoomTransition(sourceID: destination.id"))
    XCTAssertTrue(infoControls.contains("poracodeZoomSource(id:"))
    XCTAssertFalse(layout.contains("compactScrimPresented"))
    XCTAssertFalse(layout.contains("Color.black.opacity(0.22)"))
    XCTAssertTrue(infoControls.contains("Image(systemName: control.systemImage)"))
    XCTAssertTrue(infoControls.contains("RichChatGitChanges"))
    XCTAssertTrue(dock.contains("gitSummary.totalInsertions"))
    XCTAssertTrue(dock.contains("gitSummary.totalDeletions"))
    XCTAssertTrue(dock.contains("thread?.worktreePath?.isEmpty == false"))
    XCTAssertTrue(dock.contains("point.3.connected.trianglepath.dotted"))
    XCTAssertTrue(infoControls.contains(".frame(minWidth: 44, minHeight: 44)"))
    XCTAssertTrue(infoControls.contains(".fixedSize(horizontal: true, vertical: false)"))
    // Desktop keeps these secondary destinations in its panel/menu. Native
    // header actions must still reach the same sheets after removing bubbles.
    XCTAssertFalse(dock.contains("destination: .context"))
    XCTAssertFalse(dock.contains("destination: .usage"))
    XCTAssertFalse(dock.contains("destination: .threadInfo"))
    XCTAssertTrue(thread.contains("RichChatThreadInformationMenu("))
    XCTAssertTrue(thread.contains("destination: $compactControlDestination"))
    XCTAssertTrue(infoControls.contains("HomeStrings.threadInfo"))
    XCTAssertTrue(infoControls.contains("select(.context)"))
    XCTAssertTrue(infoControls.contains("select(.usage)"))
    XCTAssertTrue(dock.contains("case .context:"))
    XCTAssertTrue(dock.contains("case .usage:"))
    XCTAssertFalse(infoControls.contains(".poracodeGlassBackground(in: Circle())"))
    XCTAssertTrue(infoControls.contains(".accessibilityLabel(control.accessibilityLabel)"))
    XCTAssertTrue(checkpoints.contains("struct RichChatCheckpointSheet"))
    XCTAssertTrue(checkpoints.contains("@Environment(\\.dismiss)"))
    XCTAssertTrue(checkpoints.contains(".sheet(item: $presentation)"))
    XCTAssertTrue(pageState.contains("SettingsHostInformationController"))
    XCTAssertTrue(pageState.contains("activateGitInterest()"))
    XCTAssertTrue(pageState.contains("releaseGitInterest()"))
    XCTAssertTrue(pageState.contains("providerUsageController.refresh(.usage)"))
    XCTAssertTrue(providerUsage.contains("SettingsMoreRouteView(session: session, route: .usage)"))
    XCTAssertTrue(providerUsage.contains("snapshot.windows"))
  }

  func testCompactComposerUsesNativeNeutralIconControlsOnOneBottomRow() throws {
    let composer = try Self.source("App/Features/RichChat/UI/RichChatComposerView.swift")
    let status = try Self.source("App/Features/RichChat/UI/RichChatControlPanel.swift")
    let actions = try Self.source("App/Features/Components/ActionComponents.swift")
    let attachments = try Self.source(
      "App/Features/RichChat/UI/RichChatComposerAttachments.swift"
    )
    let context = try Self.source("App/Features/RichChat/UI/RichChatComposerContextBar.swift")
    let glass = try Self.source("App/Features/Components/PoracodeBottomBars.swift")
    let homeActions = try Self.source("App/Features/Home/HomeComposerActions.swift")
    let homeComposer = try Self.source("App/Features/Home/Views/HomeQuickComposeContent.swift")
    let home = try Self.source("App/Features/Home/HomeView.swift")

    XCTAssertTrue(composer.contains("let canOpenControls = agentStatus != nil && canConfigure"))
    XCTAssertTrue(composer.contains("RichChatAdaptiveComposer("))
    XCTAssertTrue(composer.contains("PoracodeStatusBubble {"))
    XCTAssertTrue(actions.contains("struct PoracodeStatusBubble<Content: View>"))
    XCTAssertTrue(actions.contains("struct PoracodeToolbarTitle<Content: View>"))
    XCTAssertTrue(actions.contains("func poracodeNativeBubbleSurface"))
    XCTAssertTrue(actions.contains("glassEffect(.regular.interactive(), in: shape)"))
    XCTAssertTrue(actions.contains("glassEffect(.regular, in: shape)"))
    XCTAssertTrue(actions.contains("func poracodeNativeComposerSurface"))
    XCTAssertTrue(actions.contains("if #available(iOS 26.0, *), interactive"))
    XCTAssertTrue(actions.contains("content.poracodeInputSurface(in: shape, fill:"))
    XCTAssertTrue(
      actions.contains(".poracodeNativeBubbleSurface(in: Capsule(), interactive: true)")
    )
    XCTAssertFalse(status.contains("RichChatStrings.readOnly"))
    XCTAssertTrue(attachments.contains("PoracodeCircleMenu {"))
    XCTAssertTrue(
      attachments.contains(
        "Button(RichChatStrings.composerControls, systemImage: \"slider.horizontal.3\")"
      )
    )
    XCTAssertTrue(context.contains("struct RichChatComposerContextBar: View"))
    XCTAssertTrue(glass.contains("color: Color = .secondary"))
    XCTAssertTrue(homeComposer.contains("collapseComposer()"))
    let homeCrewControls = try Self.source("App/Features/Crews/HomeCrewComposer.swift")
    XCTAssertTrue(homeComposer.contains("homeCrewAwareSelectors"))
    XCTAssertTrue(homeCrewControls.contains("RichChatComposerSelectors("))
    let common = try Self.source("App/Features/RichChat/UI/RichChatComposerSelectors.swift")
    let effortIndex = try XCTUnwrap(common.range(of: "{ effortMenu }")?.lowerBound)
    let fastIndex = try XCTUnwrap(common.range(of: "if catalog.supportsFast(configuration.model) { fastButton }")?.lowerBound)
    XCTAssertLessThan(effortIndex, fastIndex)
    XCTAssertTrue(homeActions.contains("promptFocused = false"))
    XCTAssertTrue(homeActions.contains("window.endEditing(true)"))
    XCTAssertTrue(homeActions.contains("#selector(UIResponder.resignFirstResponder)"))
    XCTAssertTrue(homeActions.contains("DispatchQueue.main.async"))
    XCTAssertTrue(home.contains("if path.isEmpty"))
    XCTAssertTrue(home.contains("dismissComposer(animated: false)"))
    XCTAssertLessThan(composer.split(separator: "\n").count, 300)
  }

  func testHomeComposerUsesComponentViewPageLayers() throws {
    let page = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")
    let content = try Self.source("App/Features/Home/Views/HomeQuickComposeContent.swift")
    let components = try Self.source("App/Features/Home/Components/HomeComposerComponents.swift")
    let sharedControls = try Self.source("App/Features/Components/PoracodeComposerControls.swift")
    let threadComposer = try Self.source("App/Features/RichChat/UI/RichChatComposerInlineControls.swift")

    XCTAssertTrue(page.contains("composerSurface"))
    XCTAssertTrue(content.contains("HomeComposerSurface(isExpanded: isExpanded)"))
    XCTAssertTrue(components.contains(".poracodeNativeComposerSurface(in: shape"))
    XCTAssertTrue(content.contains("HomeComposerCompactSurface("))
    XCTAssertTrue(content.contains("HomeComposerExpandedSurface"))
    XCTAssertTrue(content.contains("PoracodeComposerControls"))
    XCTAssertTrue(threadComposer.contains("PoracodeComposerControls"))
    XCTAssertTrue(sharedControls.contains("ComposerControlsLayout"))
    XCTAssertTrue(content.contains("HomeComposerStartButton("))
    XCTAssertTrue(components.contains("struct HomeComposerSurface<Content: View>: View"))
    XCTAssertTrue(components.contains("struct HomeComposerStartButton: View"))
    XCTAssertLessThan(page.split(separator: "\n").count, 300)
  }

  func testCompactThreadHeaderShowsNativeStatusWithoutDuplicateWorkspaceBar() throws {
    let thread = try Self.source("App/Features/RichChat/UI/Pages/RichChatThreadView.swift")
    let title = try Self.source("App/Features/Threads/ThreadDetailTitleView.swift")
    let workspace = try Self.source("App/Features/Threads/ThreadWorkspaceBar.swift")

    let navigation = try Self.source("App/Features/SideChat/RichChatSideChatPresentation.swift")
    XCTAssertTrue(thread.contains("RichChatNavigationChrome("))
    XCTAssertTrue(navigation.contains(".toolbarRole(.editor)"))
    XCTAssertTrue(thread.contains("ThreadDetailTitleView("))
    XCTAssertTrue(title.contains("HomeProviderIcon(kind: thread.agentKind)"))
    XCTAssertTrue(title.contains("ThreadLifecycleStrings.status(resolvedStatus, hasSessionRef: thread.sessionRef != nil)"))
    XCTAssertTrue(title.contains("ThreadLifecycleStrings.supportSource(thread.threadStatusSource)"))
    XCTAssertTrue(
      title.contains("ThreadLifecycleStrings.supportDescription(thread.threadStatusSource)")
    )
    XCTAssertTrue(title.contains(".poracodeDrawerListStyle()"))
    XCTAssertTrue(thread.contains("hasBackgroundActivity: suite.transcript.state.transcript"))
    XCTAssertTrue(title.contains("HomeStrings.projectOnHost(project.name, hostLabel)"))
    XCTAssertTrue(title.contains(".popover(isPresented: $showsStatus"))
    XCTAssertTrue(title.contains(".presentationCompactAdaptation(.sheet)"))
    XCTAssertFalse(thread.contains("ThreadWorkspaceBar("))
    XCTAssertFalse(thread.contains("compactWorkspaceHeader"))
    XCTAssertTrue(workspace.contains("isRepository ? .git : .files"))
    XCTAssertTrue(workspace.contains("pullRequest.state != .closed"))
  }

  func testThreadHeaderTreatsLiveBackgroundWorkAsWorking() {
    for status in ["working", "idle", "finished"] {
      XCTAssertEqual(
        ThreadStatusPresentation.resolvedStatus(
          status: status, attention: "needs_reply", hasBackgroundActivity: false
        ),
        "needs_reply"
      )
    }
    XCTAssertEqual(
      ThreadStatusPresentation.resolvedStatus(
        status: "error", attention: "needs_reply", hasBackgroundActivity: false
      ),
      "error"
    )
    XCTAssertEqual(
      ThreadStatusPresentation.resolvedStatus(
        status: "finished",
        attention: "none",
        hasBackgroundActivity: true
      ),
      "working"
    )
    XCTAssertEqual(
      ThreadStatusPresentation.resolvedStatus(
        status: "idle",
        attention: "needs_approval",
        hasBackgroundActivity: true
      ),
      "needs_approval"
    )
    XCTAssertEqual(
      ThreadStatusPresentation.resolvedStatus(
        status: "finished",
        attention: "none",
        hasBackgroundActivity: false
      ),
      "finished"
    )
  }

  @MainActor
  func testComposerDraftStoreIsolatesMatchingThreadIDsByHostAndConsumesRestores() throws {
    let hostA = ClientConnectionID(UUID(uuidString: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")!)
    let hostB = ClientConnectionID(UUID(uuidString: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")!)
    let keyA = RichChatComposerDraftKey(connectionID: hostA, threadID: "shared-thread")
    let keyB = RichChatComposerDraftKey(connectionID: hostB, threadID: "shared-thread")
    let attachment = RichChatUploadedAttachment(
      name: "reference.png",
      mimeType: "image/png",
      remotePath: "/remote/reference.png"
    )
    let store = RichChatComposerDraftStore()

    store.save(RichChatComposerDraft(text: "host A", attachments: [attachment]), for: keyA)
    store.save(RichChatComposerDraft(text: "host B", attachments: []), for: keyB)

    XCTAssertTrue(store.hasDraft(for: keyA))
    XCTAssertTrue(store.hasDraft(for: keyB))
    XCTAssertEqual(store.take(for: keyA)?.text, "host A")
    XCTAssertFalse(store.hasDraft(for: keyA))
    XCTAssertNil(store.take(for: keyA), "Restore must consume the parked entry")
    XCTAssertTrue(store.hasDraft(for: keyB), "A matching thread id on another host stays isolated")
    XCTAssertEqual(store.take(for: keyB)?.text, "host B")
  }

  @MainActor
  func testComposerDraftStoreDropsEmptyAndRemovedHostContent() {
    let hostA = ClientConnectionID(UUID(uuidString: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")!)
    let hostB = ClientConnectionID(UUID(uuidString: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")!)
    let keyA = RichChatComposerDraftKey(connectionID: hostA, threadID: "thread-a")
    let keyB = RichChatComposerDraftKey(connectionID: hostB, threadID: "thread-b")
    let store = RichChatComposerDraftStore()

    store.save(RichChatComposerDraft(text: "keep", attachments: []), for: keyA)
    store.save(RichChatComposerDraft(text: "other", attachments: []), for: keyB)
    store.save(RichChatComposerDraft(text: "", attachments: []), for: keyA)
    XCTAssertFalse(store.hasDraft(for: keyA))
    XCTAssertNil(store.take(for: keyA))

    store.save(RichChatComposerDraft(text: "remove", attachments: []), for: keyA)
    store.clear(connectionID: hostA)
    XCTAssertNil(store.take(for: keyA))
    XCTAssertEqual(store.take(for: keyB)?.text, "other")
  }

  @MainActor
  func testRevertRestoresRichContentAndKeepsThePreviousDraftThroughReopening() throws {
    let key = RichChatComposerDraftKey(connectionID: ClientConnectionID(), threadID: "same")
    let other = RichChatComposerDraftKey(connectionID: ClientConnectionID(), threadID: "same")
    let store = RichChatComposerDraftStore()
    let origin = RichChatThreadDraftState(store: store)
    origin.prepare(for: key, baseConfiguration: nil)
    origin.text = "Unsent work"
    let attachment = RichChatUploadedAttachment(name: "draft.pdf", mimeType: "application/pdf", remotePath: "/draft.pdf")
    origin.attachments = [attachment]
    let review = RichChatSelectedSkill(name: "review", path: "/skills/review/SKILL.md", invocation: "/review",
      provider: "fixture", scope: .project, pluginID: "reviewer", pluginName: "Reviewer")
    let content: [RichJSON] = [
      .object(["kind": .string("text"), "text": .string("Please ")]),
      .object(["kind": .string("skill"), "name": .string("review"), "invocation": .string("/review"),
        "pluginId": .string("reviewer")]),
      .object(["kind": .string("text"), "text": .string(" here ")]),
      .object(["kind": .string("file"), "path": .string("Sources/App.swift"), "source": .string("mention")]),
      .object(["kind": .string("mcp"), "name": .string("docs")]),
      .object(["kind": .string("image"), "dataUrl": .string(""), "path": .string("/captures/shot"),
        "name": .string("shot.png"), "mimeType": .string("image/png"), "source": .string("attachment")]),
      .object(["kind": .string("skill"), "name": .string("review"), "invocation": .string("/other-review"),
        "pluginId": .string("different")]),
    ]
    let prompt = try XCTUnwrap(RichChatRevertedPrompt(item: .init(id: "message", type: RichItemType.userMessage,
      state: .completed, payload: .object(["content": .array(content)]), streams: [:], parentItemID: nil)))
    store.enqueueRevertedPrompt(prompt, for: key)

    let foreign = RichChatThreadDraftState(store: store)
    foreign.prepare(for: other, baseConfiguration: nil)
    XCTAssertFalse(foreign.restoreRevertedPrompt(availableSkills: [review]))
    XCTAssertTrue(origin.restoreRevertedPrompt(availableSkills: [review]))
    XCTAssertNil(origin.pendingRevertedPromptID)
    XCTAssertEqual(origin.text, "Please  here `/other-review`")
    XCTAssertEqual(origin.attachments.map(\.name), ["shot.png"])
    XCTAssertEqual(origin.skills, [review])
    XCTAssertEqual(origin.mcps, [.init(id: "docs", name: "docs")])
    let context = origin.segments + origin.skills.map(\.segment) + origin.mcps.map(\.segment)
    XCTAssertEqual(origin.restoredPromptOrder?.unchangedSegments(text: origin.text,
      context: context, attachments: origin.attachments.map(\.segment)), [
        .text(content: "Please "), review.segment, .text(content: " here "),
        .file(path: "Sources/App.swift"), .mcp(id: "docs", name: "docs"),
        .attachment(path: "/captures/shot", mimeType: "image/png"), .text(content: "`/other-review`"),
      ])
    XCTAssertNil(origin.restoredPromptOrder?.unchangedSegments(text: "Edited",
      context: context, attachments: origin.attachments.map(\.segment)))
    origin.park()

    let reopened = RichChatThreadDraftState(store: store)
    reopened.prepare(for: key, baseConfiguration: nil)
    XCTAssertEqual(reopened.alternateDraftIsRevertedPrompt, false)
    reopened.switchRestoredDraft()
    XCTAssertEqual(reopened.text, "Unsent work")
    XCTAssertEqual(reopened.attachments, [attachment])
    XCTAssertEqual(reopened.alternateDraftIsRevertedPrompt, true)
    reopened.switchRestoredDraft()
    XCTAssertEqual(reopened.attachments.map(\.name), ["shot.png"])
    XCTAssertNotNil(reopened.restoredPromptOrder)
    store.clear(connectionID: key.connectionID)
    XCTAssertNil(reopened.alternateDraftIsRevertedPrompt)
  }

  @MainActor
  func testRevertWaitsForInFlightSubmissionAndAcceptsLegacyPrompt() throws {
    let key = RichChatComposerDraftKey(connectionID: ClientConnectionID(), threadID: "thread")
    let store = RichChatComposerDraftStore()
    let draft = RichChatThreadDraftState(store: store)
    draft.prepare(for: key, baseConfiguration: nil)
    draft.beginSubmission()
    let prompt = try XCTUnwrap(RichChatRevertedPrompt(item: .init(id: "legacy", type: RichItemType.userMessage,
      state: .completed, payload: .object(["prompt": .string("Earlier message")]), streams: [:], parentItemID: nil)))
    store.enqueueRevertedPrompt(prompt, for: key)
    XCTAssertNil(draft.pendingRevertedPromptID)
    XCTAssertFalse(draft.restoreRevertedPrompt(availableSkills: []))
    draft.finishSubmission(succeeded: true)
    XCTAssertNotNil(draft.pendingRevertedPromptID)
    XCTAssertTrue(draft.restoreRevertedPrompt(availableSkills: []))
    XCTAssertEqual(draft.text, "Earlier message")
    XCTAssertNil(draft.alternateDraftIsRevertedPrompt)
  }

  @MainActor
  func testReviewCommentCanBeQueuedIntoAnExistingThreadDraft() {
    let host = ClientConnectionID(UUID(uuidString: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")!)
    let key = RichChatComposerDraftKey(connectionID: host, threadID: "thread-a")
    let store = RichChatComposerDraftStore()
    let segment = RichPromptSegment.diffComment(
      path: "Sources/App.swift",
      lineNumber: 42,
      side: .new,
      staged: false,
      body: "Handle the nil case"
    )

    store.enqueue(segment, for: key)

    XCTAssertTrue(store.hasDraft(for: key))
    XCTAssertEqual(store.take(for: key)?.segments, [segment])
  }

  func testThreadComposerParksNavigationDraftsAndTracksConfirmedSubmission() throws {
    let pageState = try Self.source(
      "App/Features/RichChat/UI/Pages/RichChatThreadPageState.swift"
    )
    let draftState = try Self.source(
      "App/Features/RichChat/UI/Pages/RichChatThreadDraftState.swift"
    )
    let surface = try Self.source(
      "App/Features/RichChat/UI/Views/RichChatThreadComposerSurface.swift"
    )
    let composer = try Self.source("App/Features/RichChat/UI/RichChatComposerView.swift")
    let store = try Self.source("App/Features/RichChat/RichChatComposerDraftStore.swift")

    XCTAssertTrue(pageState.contains("RichChatComposerDraftKey("))
    XCTAssertTrue(pageState.contains("releaseState(draft, for: heldDraftKey)"))
    XCTAssertTrue(draftState.contains("submittingKey == nil"))
    XCTAssertTrue(surface.contains("onSubmissionStarted: state.beginSubmission"))
    XCTAssertTrue(surface.contains("state.finishSubmission(succeeded: $0)"))
    XCTAssertTrue(composer.contains("succeeded = await controller.send("))
    XCTAssertTrue(composer.contains("onSubmissionFinished(succeeded)"))
    XCTAssertTrue(store.contains("connectionID: ClientConnectionID"))
    XCTAssertTrue(store.contains("@Observable"))
    XCTAssertTrue(store.contains("func hasDraft(for key:"))
  }

  @MainActor
  func testThreadDraftStateRestoresAndIsolatesSubmissionLifecycle() throws {
    let host = ClientConnectionID(UUID(uuidString: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")!)
    let key = RichChatComposerDraftKey(connectionID: host, threadID: "thread-a")
    let store = RichChatComposerDraftStore()
    let state = RichChatThreadDraftState(store: store)

    state.prepare(for: key, baseConfiguration: .empty)
    state.text = "park me"
    state.segments = [.file(path: "README.md")]
    state.park()

    let restored = RichChatThreadDraftState(store: store)
    restored.prepare(for: key, baseConfiguration: .empty)
    XCTAssertEqual(restored.text, "park me")
    XCTAssertEqual(restored.segments, [.file(path: "README.md")])

    restored.beginSubmission()
    restored.text = "retry me"
    restored.finishSubmission(succeeded: false)
    let retry = RichChatThreadDraftState(store: store)
    retry.prepare(for: key, baseConfiguration: .empty)
    XCTAssertEqual(retry.text, "retry me")

    retry.beginSubmission()
    retry.finishSubmission(succeeded: true)
    XCTAssertFalse(store.hasDraft(for: key))
  }

  @MainActor
  func testOverlappingThreadPagesShareDraftThroughLayoutTransition() {
    let host = ClientConnectionID(UUID(uuidString: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")!)
    let key = RichChatComposerDraftKey(connectionID: host, threadID: "thread-a")
    let otherKey = RichChatComposerDraftKey(connectionID: host, threadID: "thread-b")
    let store = RichChatComposerDraftStore()
    let outgoing = store.acquireState(for: key)
    outgoing.prepare(for: key, baseConfiguration: .empty)
    outgoing.text = "unsent prompt"
    outgoing.segments = [.file(path: "README.md")]

    let incoming = store.acquireState(for: key)
    incoming.prepare(for: key, baseConfiguration: .empty)
    XCTAssertTrue(outgoing === incoming)
    store.releaseState(outgoing, for: key)
    XCTAssertFalse(store.hasDraft(for: key))
    XCTAssertEqual(incoming.text, "unsent prompt")
    XCTAssertEqual(incoming.segments, [.file(path: "README.md")])

    incoming.text += " continued"
    let other = store.acquireState(for: otherKey)
    XCTAssertFalse(other === incoming)
    store.releaseState(other, for: otherKey)
    store.releaseState(incoming, for: key)
    XCTAssertEqual(store.take(for: key)?.text, "unsent prompt continued")
  }

  @MainActor
  func testThreadDraftSurvivesEitherTransitionOrderAndFailedSubmission() {
    let host = ClientConnectionID(UUID(uuidString: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")!)
    let key = RichChatComposerDraftKey(connectionID: host, threadID: "thread-a")
    let store = RichChatComposerDraftStore()
    let outgoing = store.acquireState(for: key)
    outgoing.prepare(for: key, baseConfiguration: .empty)
    outgoing.text = "retry after rotation"

    // The old page can disappear before the new page starts.
    store.releaseState(outgoing, for: key)
    XCTAssertTrue(store.hasDraft(for: key))
    let incoming = store.acquireState(for: key)
    incoming.prepare(for: key, baseConfiguration: .empty)
    XCTAssertEqual(incoming.text, "retry after rotation")
    XCTAssertFalse(store.hasDraft(for: key))

    // A send can also finish after the old page leaves the hierarchy.
    incoming.beginSubmission()
    store.releaseState(incoming, for: key)
    let next = store.acquireState(for: key)
    next.prepare(for: key, baseConfiguration: .empty)
    incoming.finishSubmission(succeeded: false)
    XCTAssertTrue(incoming === next)
    XCTAssertEqual(next.text, "retry after rotation")
    store.releaseState(next, for: key)
    XCTAssertEqual(store.take(for: key)?.text, "retry after rotation")
  }

  func testComposerSkillSelectionUsesTheProviderInvocationAndWireMetadata() {
    let skill = SettingsSkillEntry(
      id: "project:review",
      name: "review",
      descriptionText: "Review the current changes",
      folderName: "review",
      absolutePath: "/repo/.agents/skills/review",
      skillFilePath: "/repo/.agents/skills/review/SKILL.md",
      rootPath: "/repo/.agents/skills",
      providerID: "codex",
      providerLabel: "Codex",
      providerGroupID: nil,
      providerGroupLabel: nil,
      providerGroupOrder: nil,
      scope: .project,
      scopeLabel: "Project",
      availability: .poracode,
      origin: .plugin,
      pluginID: "review-plugin",
      pluginName: "Review Plugin",
      enabled: true,
      mutable: true,
      valid: true,
      portable: true,
      linked: false,
      importState: nil,
      sourcePath: nil,
      invalidReason: nil
    )

    let selected = RichChatSkillSelectionFactory.make(
      skill: skill,
      invocationKind: "dollar"
    )

    XCTAssertEqual(selected.invocation, "$review")
    XCTAssertEqual(selected.provider, "Review Plugin")
    XCTAssertEqual(selected.scope, .project)
    XCTAssertEqual(
      selected.segment,
      .skill(
        name: "review",
        path: "/repo/.agents/skills/review/SKILL.md",
        invocation: "$review",
        provider: "Review Plugin",
        scope: "project",
        pluginID: "review-plugin",
        pluginName: nil
      )
    )
  }

  func testComposerExposesEffectiveSkillsAndPersistsThemWithDraftContext() throws {
    let composer = try Self.source("App/Features/RichChat/UI/RichChatComposerView.swift")
    let mentions = try Self.source("App/Features/RichChat/UI/RichChatComposerMentions.swift")
    let picker = try Self.source("App/Features/RichChat/UI/RichChatComposerSkills.swift")
    let controller = try Self.source("App/Features/SettingsIntegrations/SkillsController.swift")
    let draftStore = try Self.source("App/Features/RichChat/RichChatComposerDraftStore.swift")

    let sheets = try Self.source("App/Features/RichChat/UI/RichChatComposerSheets.swift")
    XCTAssertTrue(composer.contains("composerSkillsSheet"))
    XCTAssertTrue(sheets.contains("RichChatComposerSkillPicker("))
    XCTAssertTrue(
      composer.contains(
        "queuedSegments + skills.map(\\.segment) + mcps.map(\\.segment)"
      )
    )
    XCTAssertTrue(composer.contains("let segments = contextSegments + textSegments + attachmentSegments"))
    XCTAssertTrue(composer.contains("mcps.map(\\.segment)"))
    XCTAssertTrue(composer.contains("mentionSuggestionsPanel"))
    XCTAssertTrue(mentions.contains("RichPromptSegment { .mcp(id: id, name: name) }"))
    XCTAssertTrue(picker.contains("controller.effectiveSkillIDs.contains($0.id)"))
    XCTAssertTrue(controller.contains("self.invocation = result.invocation"))
    XCTAssertTrue(draftStore.contains("var skills: [RichChatSelectedSkill] = []"))
    XCTAssertTrue(draftStore.contains("var mcps: [RichChatSelectedMCP] = []"))
    XCTAssertTrue(draftStore.contains("var configuration: ThreadConfig? = nil"))
  }

  func testHomeComposerSelectsAndLaunchesWithEffectiveSkills() throws {
    let home = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")
    let state = try Self.source("App/Features/Home/QuickCompose/HomeQuickComposeState.swift")
    let selectors = try Self.source("App/Features/Home/HomeComposerSelectorSheets.swift")
    let navigation = try Self.source("App/Features/Home/QuickCompose/HomeQuickComposeNavigation.swift")
    let actions = try Self.source("App/Features/Home/HomeComposerActions.swift")
    let picker = try Self.source("App/Features/RichChat/UI/RichChatComposerSkills.swift")

    XCTAssertTrue(state.contains("var skills: [RichChatSelectedSkill] = []"))
    XCTAssertTrue(home.contains("var skillPickerContext: RichChatSkillPickerContext?"))
    XCTAssertTrue(selectors.contains("NavigationLink(value: HomeComposerDestination.skills)"))
    XCTAssertTrue(navigation.contains("RichChatComposerSkillPicker("))
    XCTAssertTrue(navigation.contains("embeddedInNavigationStack: true"))
    XCTAssertTrue(actions.contains("+ draft.skills.map(\\.threadSegment)"))
    XCTAssertTrue(picker.contains("var threadSegment: ThreadPromptSegment"))
  }

  func testThreadWorktreeActionOpensTheFullComposerWithItsExistingWorktreePinned() throws {
    let actionMenu = try Self.source("App/Features/Threads/ThreadDetailActionMenu.swift")
    let menuContent = try Self.source(
      "App/Features/Threads/Components/ThreadDetailActionMenuContent.swift"
    )
    let worktreeSheet = try Self.source(
      "App/Features/Threads/Views/ThreadWorktreeComposeSheet.swift"
    )
    let composer = try Self.source("App/Features/Home/QuickCompose/HomeQuickComposeState.swift")
    let launchSeed = try Self.source("App/Features/Home/Pages/HomeThreadLaunchSeed.swift")

    XCTAssertTrue(menuContent.contains("ThreadLifecycleStrings.newInWorktree"))
    XCTAssertTrue(actionMenu.contains("ThreadWorktreeComposeSheet("))
    XCTAssertTrue(worktreeSheet.contains("worktreePath: worktreePath"))
    XCTAssertTrue(actionMenu.contains("openedThreadID = threadID"))
    XCTAssertTrue(launchSeed.contains("initialWorktree: HomeComposerBranchSelection? = nil"))
    XCTAssertTrue(composer.contains("branchSelection = seededWorktree"))
  }

  func testHomeComposerFiltersPresentationModesAtTheProviderBoundary() throws {
    let guiOnly = try AgentStatusRecord(
      wire: .object([
        "kind": .string("gui"),
        "label": .string("GUI"),
        "installed": .bool(true),
        "authState": .string("authenticated"),
        "capabilities": .object([
          "presentationModes": .array([.string("gui")]),
          "models": .array([.object(["id": .string("model"), "label": .string("Model")])]),
        ]),
      ])
    )

    XCTAssertTrue(HomeComposerCatalog.supportsPresentation(guiOnly, mode: .gui))
    XCTAssertFalse(HomeComposerCatalog.supportsPresentation(guiOnly, mode: .terminal))
    XCTAssertEqual(
      HomeComposerCatalog.availableAgents(from: [guiOnly], presentationMode: .gui).map(\.kind),
      ["gui"]
    )
    XCTAssertTrue(
      HomeComposerCatalog.availableAgents(from: [guiOnly], presentationMode: .terminal).isEmpty
    )
    XCTAssertEqual(HomeComposerCatalog.preferredPresentationMode(from: [guiOnly]), .gui)

    let terminalOnly = try AgentStatusRecord(
      wire: .object([
        "kind": .string("terminal"),
        "label": .string("Terminal"),
        "installed": .bool(true),
        "authState": .string("authenticated"),
        "capabilities": .object([
          "presentationModes": .array([.string("terminal")]),
          "models": .array([.object(["id": .string("model"), "label": .string("Model")])]),
        ]),
      ])
    )
    XCTAssertEqual(HomeComposerCatalog.preferredPresentationMode(from: [terminalOnly]), .terminal)

    let legacy = try AgentStatusRecord(
      wire: .object([
        "kind": .string("legacy"),
        "label": .string("Legacy"),
        "installed": .bool(true),
        "authState": .string("authenticated"),
        "capabilities": .object([:]),
      ])
    )
    XCTAssertEqual(
      HomeComposerCatalog.availableAgents(from: [legacy], presentationMode: .gui).map(\.kind),
      ["legacy"]
    )
  }

  func testHomeComposerFallsBackToACompatibleAgentForFreshProjectsAndModeChanges() throws {
    let home = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")
    let support = try Self.source("App/Features/Home/HomeComposerSupport.swift")
      + Self.source("App/Models/Threads/ThreadConfigurationConversions.swift")
    let actions = try Self.source("App/Features/Home/HomeComposerActions.swift")

    XCTAssertTrue(
      home.contains("availableAgents.first { $0.kind == kind } ?? availableAgents.first")
    )
    XCTAssertTrue(support.contains("guard let agent = availableAgents.first"))
    // Preference restoration now shares this helper across Home extensions;
    // its access level is not part of the compatible-provider behavior.
    XCTAssertTrue(support.contains("func launchModel("))
    XCTAssertTrue(support.contains("presentationMode: presentationMode"))
    XCTAssertTrue(actions.contains("let launchAgent = selectedAgent"))
    XCTAssertTrue(actions.contains("let launchAgentKind = launchAgent.kind"))
    XCTAssertTrue(actions.contains("agentKind: launchAgentKind"))
  }

  /// v9: quick-compose config edits round-trip through
  /// `ThreadLaunchConfiguration(ThreadConfig)` → field overrides →
  /// `ThreadConfig(ThreadLaunchConfiguration)`. A pinned WSL execution
  /// environment must survive, including model/effort/fast overrides.
  func testHomeComposerConfigEditRoundTripPreservesPinnedExecutionEnvironment() throws {
    let config = try JSONDecoding.decode(
      ThreadConfig.self,
      from: try remoteFixtureData("thread-config-execution-environment.json")
    )
    let applied = ThreadLaunchConfiguration(config)
    var target = applied
    target.model = "next-model"
    target.fast = true
    let controls = ThreadConfig(target)

    XCTAssertEqual(
      controls.executionEnvironment,
      RemoteExecutionEnvironment(kind: "wsl", distro: "Ubuntu-22.04"))
    XCTAssertEqual(controls.model, "next-model")
    XCTAssertEqual(controls.fast, true)
  }

  /// Saved drafts now decode the complete config rather than rebuilding its
  /// fields. Both conversion wrappers still need to carry the v9 environment.
  func testHomeComposerSourceForwardsExecutionEnvironmentThroughEveryConfigCopy() throws {
    let support = try Self.source("App/Features/Home/HomeComposerSupport.swift")
      + Self.source("App/Models/Threads/ThreadConfigurationConversions.swift")
    XCTAssertTrue(
      support.contains("JSONDecoding.decode(ThreadConfig.self, from: data)"),
      "saved draft configs must restore the pinned execution environment")
    XCTAssertTrue(
      support.contains("ThreadLaunchConfiguration(config)"))
    XCTAssertEqual(
      support.components(
        separatedBy: "executionEnvironment: configuration.executionEnvironment"
      ).count - 1,
      2,
      "both config wrappers must forward the execution environment")
  }

  func testProviderHandoffIsReachableThroughTheNativeThreadMenu() throws {
    let actionMenu = try Self.source("App/Features/Threads/ThreadDetailActionMenu.swift")
    let menuContent = try Self.source(
      "App/Features/Threads/Components/ThreadDetailActionMenuContent.swift"
    )
    let handoff = try Self.source("App/Features/Threads/ThreadProviderHandoff.swift")
    let composer = try Self.source("App/Features/Home/Pages/HomeQuickComposeView.swift")

    XCTAssertTrue(menuContent.contains("RichChatStrings.continueInProvider"))
    XCTAssertTrue(actionMenu.contains("prepareHandoff(.fork)"))
    XCTAssertTrue(actionMenu.contains("prepareHandoff(.move)"))
    XCTAssertTrue(handoff.contains("static func transcriptSummary("))
    XCTAssertTrue(
      handoff.contains("excludedAgentKind:") && handoff.contains("thread.agentKind"))
    XCTAssertTrue(composer.contains("launchSeed?.defaultPrompt"))
  }

  func testThreadLifecycleParityCopyIsTranslatedInEveryLocale() throws {
    let locales: Set<String> = [
      "en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "tr", "uk", "vi", "zh-Hans",
    ]
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("App/Resources/ThreadLifecycle.xcstrings")
    let root = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    )
    let strings = try XCTUnwrap(root["strings"] as? [String: Any])
    for key in [
      "thread.lifecycle.newInWorktree",
      "thread.status.support.title",
      "thread.status.support.hooks.description",
      "thread.status.support.cli.description",
      "thread.status.support.acp.description",
      "thread.status.support.pending.description",
    ] {
      let entry = try XCTUnwrap(strings[key] as? [String: Any], key)
      let localizations = try XCTUnwrap(entry["localizations"] as? [String: Any], key)
      XCTAssertEqual(Set(localizations.keys), locales, key)
      for (locale, raw) in localizations {
        let localization = try XCTUnwrap(raw as? [String: Any], "\(key):\(locale)")
        let unit = try XCTUnwrap(
          localization["stringUnit"] as? [String: Any], "\(key):\(locale)")
        XCTAssertFalse(
          (unit["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ?? true,
          "\(key):\(locale)"
        )
      }
    }
  }

  /// A provider that offers workflow mode on `model-a` only; `label` is the
  /// provider's own name for it when it advertises one.
  private func workflowCatalog(
    configuration: ThreadConfig,
    label: JSONValue? = nil
  ) throws -> RichChatComposerControlCatalog {
    var capabilities: [String: JSONValue] = [
      "models": .array([
        .object(["id": .string("model-a"), "label": .string("Model A")]),
        .object(["id": .string("model-b"), "label": .string("Model B")]),
      ]),
      "workflowModels": .array([.string("model-a")]),
    ]
    if let label { capabilities["workflowLabel"] = label }
    let agent = try AgentStatusRecord(wire: .object([
      "kind": .string("provider"), "label": .string("Provider"),
      "installed": .bool(true), "authState": .string("authenticated"),
      "capabilities": .object(capabilities),
    ]))
    return RichChatComposerControlCatalog(
      agentStatus: agent, presentationMode: .gui, configuration: configuration)
  }

  private func agentStatus() throws -> AgentStatusRecord {
    try AgentStatusRecord(
      wire: .object([
        "kind": .string("provider"),
        "label": .string("Provider"),
        "installed": .bool(true),
        "authState": .string("authenticated"),
        "capabilities": .object([
          "models": .array([
            .object(["id": .string("model-a"), "label": .string("Model A")]),
            .object(["id": .string("model-b"), "label": .string("Model B")]),
          ]),
          "efforts": .array([.string("low"), .string("high")]),
          "modelEfforts": .object([
            "model-a": .array([.string("low"), .string("high")]),
            "model-b": .array([.string("low")]),
          ]),
          "modelDefaultEfforts": .object([
            "model-a": .string("high"), "model-b": .string("low"),
          ]),
          "contextSizes": .array([
            .object(["id": .string("64k"), "label": .string("64K")]),
            .object(["id": .string("128k"), "label": .string("128K")]),
          ]),
          "modelContextSizes": .object([
            "model-a": .array([.string("64k"), .string("128k")]),
            "model-b": .array([.string("64k")]),
          ]),
          "fastModels": .array([.string("model-a")]),
          "thinkingModels": .array([.string("model-a")]),
          "modes": .array([.string("agent"), .string("plan")]),
          "approvalPolicies": .array([
            .object(["id": .string("default"), "label": .string("Default")]),
            .object(["id": .string("never"), "label": .string("Full Access")]),
          ]),
          "slashCommands": .array([
            .object([
              "id": .string("review"),
              "label": .string("Review changes"),
              "description": .string("Review the current changes"),
            ]),
            .object([
              "id": .string("plugin:audit"),
              "label": .string("Audit"),
              "section": .string("skills"),
              "skillName": .string("audit"),
              "skillInvocation": .string("$audit"),
              "skillProvider": .string("Audit Plugin"),
              "skillScope": .string("project"),
            ]),
          ]),
        ]),
      ])
    )
  }

  private static func source(_ relativePath: String) throws -> String {
    let root = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    return try String(contentsOf: root.appendingPathComponent(relativePath), encoding: .utf8)
  }
}
