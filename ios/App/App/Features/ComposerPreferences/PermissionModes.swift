import Foundation

/// Native mirror of `src/shared/agents/permissionModes.ts`: the
/// provider-agnostic classification behind the composer permission picker.
///
/// - `trusted`: the provider's full-bypass approval policy (never asks).
/// - `auto`: the provider's declared `autoApproval` posture.
/// - `restricted`: every other mode.
///
/// With the host's "Show all permission modes" setting off (the default),
/// pickers show only Auto and Trusted, plus the thread's current policy when it
/// is a restricted one, so an existing thread never silently changes posture.
/// Everything is read from the advertised capability payload.
enum PermissionModeKind: Equatable, Sendable {
  case auto, trusted, restricted
}

struct AutoApprovalPosture: Equatable, Sendable {
  let approvalPolicy: String
  let approvalsReviewer: String?
  let sandboxMode: String?
}

enum PermissionModes {
  /// Shared "never ask" vocabulary, most- to least-preferred
  /// (`FULL_BYPASS_APPROVAL_POLICIES` in `unrestrictedPermissions.ts`).
  private static let fullBypassApprovalPolicies = ["bypassPermissions", "yolo", "never", "dontAsk"]

  /// Advertised option ids, accepting both bare-string and `{ id }` entries.
  static func optionIDs(_ value: JSONValue?) -> [String] {
    value?.arrayValue?.compactMap { entry in
      let id = entry.stringValue ?? entry.objectValue?["id"]?.stringValue
      return id.flatMap { $0.isEmpty ? nil : $0 }
    } ?? []
  }

  private static func advertises(_ capabilities: [String: JSONValue], _ id: String?) -> Bool {
    guard let id else { return false }
    return optionIDs(capabilities["approvalPolicies"]).contains(id)
  }

  static func supportsSandboxMode(_ capabilities: [String: JSONValue], _ mode: String?) -> Bool {
    guard let mode, !mode.isEmpty else { return true }
    let modes = optionIDs(capabilities["sandboxModes"])
    return modes.isEmpty || modes.contains(mode)
  }

  /// The advertised full-bypass ("Trusted") approval-policy id, if any.
  static func trustedApprovalPolicy(_ capabilities: [String: JSONValue]) -> String? {
    if let trustedSandbox = trustedSandboxMode(capabilities), !supportsSandboxMode(capabilities, trustedSandbox) {
      return nil
    }
    let policies = optionIDs(capabilities["approvalPolicies"])
    guard !policies.isEmpty else { return nil }
    let bypass = capabilities["bypassPermissions"]?.objectValue
    let declared = bypass?["approvalPolicy"]?.stringValue.flatMap { policies.contains($0) ? $0 : nil }
    if bypass?["preferDeclaredApprovalPolicy"]?.boolValue == true {
      return declared
    }
    return fullBypassApprovalPolicies.first(where: policies.contains) ?? declared
  }

  /// The declared sandbox that completes the Trusted posture, if any.
  static func trustedSandboxMode(_ capabilities: [String: JSONValue]) -> String? {
    capabilities["bypassPermissions"]?.objectValue?["sandboxMode"]?.stringValue
  }

  /// The provider's declared Auto posture when its approval policy is advertised.
  static func autoApproval(_ capabilities: [String: JSONValue]) -> AutoApprovalPosture? {
    guard let object = capabilities["autoApproval"]?.objectValue,
      let policy = object["approvalPolicy"]?.stringValue, !policy.isEmpty,
      advertises(capabilities, policy),
      // A provider that declares the same id for both postures keeps it Trusted.
      policy != trustedApprovalPolicy(capabilities)
    else { return nil }
    return AutoApprovalPosture(
      approvalPolicy: policy,
      approvalsReviewer: object["approvalsReviewer"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 },
      sandboxMode: object["sandboxMode"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
    )
  }

  /// Classify one approval-policy id.
  static func classify(_ capabilities: [String: JSONValue], policy: String?) -> PermissionModeKind {
    guard let policy else { return .restricted }
    if policy == trustedApprovalPolicy(capabilities) { return .trusted }
    if policy == autoApproval(capabilities)?.approvalPolicy { return .auto }
    return .restricted
  }

  /// Classify a complete permission config. Declared Auto/Trusted companion
  /// fields must match; an absent reviewer counts as the provider default.
  /// As everywhere in the native composer, an empty `sandboxModes` list
  /// accepts any declared sandbox, so a Trusted sandbox must then match too.
  static func classify(
    _ capabilities: [String: JSONValue],
    approvalPolicy: String?, approvalsReviewer: String?, sandboxMode: String?
  ) -> PermissionModeKind {
    let effectiveSandbox = sandboxMode.flatMap { $0.isEmpty ? nil : $0 }
      ?? capabilities["defaultSandboxMode"]?.stringValue
    if let trusted = trustedApprovalPolicy(capabilities), approvalPolicy == trusted {
      let sandbox = trustedSandboxMode(capabilities)
      if sandbox == nil || effectiveSandbox == sandbox {
        return .trusted
      }
    }
    if let auto = autoApproval(capabilities), approvalPolicy == auto.approvalPolicy {
      let reviewer = approvalsReviewer.flatMap { $0.isEmpty ? nil : $0 }
        ?? capabilities["defaultApprovalsReviewer"]?.stringValue
      let reviewerMatches = auto.approvalsReviewer == nil || reviewer == auto.approvalsReviewer
      let sandboxMatches = auto.sandboxMode == nil || effectiveSandbox == auto.sandboxMode
      if reviewerMatches, sandboxMatches { return .auto }
    }
    return .restricted
  }

  /// Auto and Trusted always stay visible; a restricted option only when the
  /// user shows all modes or it is the thread's current choice.
  static func isVisible(_ kind: PermissionModeKind, isCurrent: Bool, showAll: Bool) -> Bool {
    showAll || isCurrent || kind != .restricted
  }

  /// Approval policies a picker offers, in advertised order. A provider with
  /// neither Auto nor Trusted keeps its full list.
  static func visibleApprovalPolicies<Option>(
    _ capabilities: [String: JSONValue], options: [Option], id: (Option) -> String,
    currentPolicy: String?, showAll: Bool
  ) -> [Option] {
    if showAll { return options }
    let kinds = options.map { classify(capabilities, policy: id($0)) }
    guard kinds.contains(where: { $0 != .restricted }) else { return options }
    return zip(options, kinds).compactMap { option, kind in
      isVisible(kind, isCurrent: id(option) == currentPolicy, showAll: false) ? option : nil
    }
  }

  /// The approval policy a new composer starts with: with the setting off, a
  /// provider default the picker would hide becomes Trusted, else Auto.
  static func composerDefaultApprovalPolicy(_ capabilities: [String: JSONValue], showAll: Bool) -> String? {
    let declared = capabilities["defaultApprovalPolicy"]?.stringValue
    if showAll || optionIDs(capabilities["approvalPolicies"]).isEmpty { return declared }
    if declared != nil, classify(capabilities, policy: declared) != .restricted { return declared }
    return trustedApprovalPolicy(capabilities) ?? autoApproval(capabilities)?.approvalPolicy ?? declared
  }

  /// Capabilities as a new composer should see them: the default approval
  /// policy follows `composerDefaultApprovalPolicy`, and its declared Auto or
  /// Trusted companions become the reviewer/sandbox defaults too.
  static func composerCapabilities(_ capabilities: [String: JSONValue], showAll: Bool) -> [String: JSONValue] {
    let policy = composerDefaultApprovalPolicy(capabilities, showAll: showAll)
    let declared = capabilities["defaultApprovalPolicy"]?.stringValue
    let companionsMatch = showAll || classify(
      capabilities,
      approvalPolicy: declared,
      approvalsReviewer: capabilities["defaultApprovalsReviewer"]?.stringValue,
      sandboxMode: capabilities["defaultSandboxMode"]?.stringValue
    ) != .restricted
    guard policy != declared || !companionsMatch else { return capabilities }
    var result = capabilities
    if let policy { result["defaultApprovalPolicy"] = .string(policy) }
    if let auto = autoApproval(capabilities), policy == auto.approvalPolicy {
      if let reviewer = auto.approvalsReviewer { result["defaultApprovalsReviewer"] = .string(reviewer) }
      if let sandbox = auto.sandboxMode, supportsSandboxMode(capabilities, sandbox) {
        result["defaultSandboxMode"] = .string(sandbox)
      }
    }
    if policy != nil, policy == trustedApprovalPolicy(capabilities) {
      result.removeValue(forKey: "defaultApprovalsReviewer")
      if let sandbox = trustedSandboxMode(capabilities) {
        result["defaultSandboxMode"] = .string(sandbox)
      }
    }
    return result
  }

  /// The restricted policy a Trusted toggle falls back to when switched off:
  /// the provider's restricted default, then `default`, then the first
  /// restricted option on offer.
  static func restrictedFallback(_ capabilities: [String: JSONValue], options: [String]) -> String? {
    let restricted = options.filter { classify(capabilities, policy: $0) == .restricted }
    let declared = capabilities["defaultApprovalPolicy"]?.stringValue
    return restricted.first { $0 == declared } ?? restricted.first { $0 == "default" } ?? restricted.first
  }
}
