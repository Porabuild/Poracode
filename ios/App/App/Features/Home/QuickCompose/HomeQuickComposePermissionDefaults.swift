import Foundation

/// The PWA restores an explicit project draft's supported permission choices.
/// A previous conversation is only a model fallback, not a saved permission
/// preference. Empty catalogs retain only defaults/bypass values the host names.
/// Unless the host shows all permission modes, a provider default the picker
/// would hide starts the draft on Trusted (else Auto) with its declared
/// reviewer and sandbox (`PermissionModes.composerCapabilities`).
enum HomeQuickComposePermissionDefaults {
  static func resolve(
    _ configuration: ThreadLaunchConfiguration,
    saved: Bool,
    capabilities advertised: [String: JSONValue],
    showAllPermissionModes: Bool = false
  ) -> ThreadLaunchConfiguration {
    let capabilities = PermissionModes.composerCapabilities(advertised, showAll: showAllPermissionModes)
    var result = configuration
    let preferredPolicy = saved ? configuration.approvalPolicy : nil
    let preferredSandbox = saved ? configuration.sandboxMode : nil
    let policies = ids(capabilities["approvalPolicies"])
    let sandboxes = ids(capabilities["sandboxModes"])
    let bypass = capabilities["bypassPermissions"]?.objectValue
    let defaultPolicy = capabilities["defaultApprovalPolicy"]?.stringValue
    let defaultSandbox = capabilities["defaultSandboxMode"]?.stringValue
    if policies.isEmpty {
      result.approvalPolicy = declared(preferredPolicy, default: defaultPolicy,
        bypass: bypass?["approvalPolicy"]?.stringValue)
    } else if let preferredPolicy, policies.contains(preferredPolicy) {
      result.approvalPolicy = preferredPolicy
    } else {
      result.approvalPolicy = defaultPolicy.flatMap { policies.contains($0) ? $0 : nil } ?? policies.first
    }
    if sandboxes.isEmpty {
      // The composer posture (Auto or Trusted) carries its own sandbox even
      // when the provider lists no sandbox choices.
      let postureSandbox = result.approvalPolicy == defaultPolicy
        && defaultSandbox != advertised["defaultSandboxMode"]?.stringValue ? defaultSandbox : nil
      result.sandboxMode = declared(preferredSandbox, default: defaultSandbox,
        bypass: bypass?["sandboxMode"]?.stringValue) ?? postureSandbox
    } else if let preferredSandbox {
      result.sandboxMode = sandboxes.contains(preferredSandbox) ? preferredSandbox : nil
    } else {
      result.sandboxMode = defaultSandbox.flatMap { sandboxes.contains($0) ? $0 : nil } ?? sandboxes.first
    }
    result.approvalsReviewer = (saved ? configuration.approvalsReviewer : nil)
      ?? capabilities["defaultApprovalsReviewer"]?.stringValue
    return result
  }

  private static func ids(_ value: JSONValue?) -> [String] {
    value?.arrayValue?.compactMap { $0.objectValue?["id"]?.stringValue } ?? []
  }

  private static func declared(_ value: String?, default defaultValue: String?, bypass: String?) -> String? {
    guard let value, value == defaultValue || value == bypass else { return nil }
    return value
  }
}
