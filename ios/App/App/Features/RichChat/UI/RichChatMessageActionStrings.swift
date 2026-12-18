import Foundation

enum RichChatMessageActionStrings {
  static let revertLocalOnlyTitle = localized("rich.message.revert.localOnly.title", "Local history reverted")
  static let revertLocalOnlyMessage = localized("rich.message.revert.localOnly.message", "The provider may still use the removed messages.")
  static let forkAction = localized("rich.fork.action", "Fork from here")
  static let forkTitle = localized("rich.fork.title", "Fork thread")
  static let forkCreate = localized("rich.fork.create", "Create fork")
  static let forkExplanation = localized("rich.fork.explanation", "Creates an independent conversation through a completed turn. Files stay in the same checkout.")
  static let forkName = localized("rich.fork.name", "Thread name")
  private static let forkDefaultNameFormat = localized("rich.fork.defaultName", "%@ (fork)")
  static func forkDefaultName(_ title: String) -> String {
    String(format: forkDefaultNameFormat, locale: .current, title)
  }
  static let forkBoundary = localized("rich.fork.boundary", "Inherited history ends here")
  static let sourceUnavailable = localized("rich.fork.sourceUnavailable", "The source conversation is unavailable.")
  private static let forkSourceFormat = localized("rich.fork.source", "Forked from %@")
  static func forkSource(_ title: String) -> String {
    String(format: forkSourceFormat, locale: .current, title)
  }
  static let copy = localized("rich.message.copy", "Copy Message")
  static let copyLink = localized("rich.link.copy", "Copy Link")
  static let openInBrowser = localized("rich.link.openInBrowser", "Open in Browser")
  static let links = localized("rich.links", "Links")
  static let copyCode = localized("rich.code.copy", "Copy code")
  static let wrapLines = localized("rich.code.wrap", "Wrap lines")
  static let copyImage = localized("rich.image.copy", "Copy Image")
  static let shareImage = localized("rich.image.share", "Share Image")
  static let imagePreview = localized("rich.image.preview", "Image Preview")
  static let previousImage = localized("rich.image.previous", "Previous image")
  static let nextImage = localized("rich.image.next", "Next image")
  static let fullResolutionUnavailable = localized(
    "rich.image.fullResolutionUnavailable",
    "Full resolution unavailable"
  )
  private static let imagePositionFormat = localized("rich.image.position", "Image %1$lld of %2$lld")

  static func imagePosition(_ position: Int, of count: Int) -> String {
    String(format: imagePositionFormat, locale: .current, Int64(position), Int64(count))
  }

  static let openImagePreview = localized(
    "rich.image.preview.open",
    "Open Image Preview"
  )
  static let closeImagePreview = localized(
    "rich.image.preview.close",
    "Close Image Preview"
  )
  private static let workedForFormat = localized("rich.turn.workedFor", "Worked for %@")
  static let revertAction = localized(
    "rich.message.revert.action",
    "Revert to This Checkpoint"
  )
  static let revertTitle = localized("rich.message.revert.title", "Revert to checkpoint?")
  static let revertMessage = localized(
    "rich.message.revert.message",
    "This removes later messages and restores files when a checkpoint snapshot is available."
  )
  static let noFileCheckpoint = localized(
    "rich.message.revert.noFiles",
    "No file checkpoint is stored for this message."
  )
  static let sharedTreeOne = localized(
    "rich.message.revert.shared.one",
    "Another chat uses this same tree. File restore could overwrite that chat's changes."
  )
  private static let sharedTreeMany = localized(
    "rich.message.revert.shared.many",
    "%lld other chats use this same tree. File restore could overwrite their changes."
  )
  static let revert = localized("rich.message.revert.confirm", "Revert")

  static func sharedTreeWarning(_ count: Int) -> String {
    guard count != 1 else { return sharedTreeOne }
    return String(format: sharedTreeMany, locale: .current, Int64(count))
  }

  static func workedFor(_ duration: String) -> String {
    String(format: workedForFormat, locale: .current, duration)
  }

  static let visualMode = localized("rich.visual.modeVisual", "Visual")
  static let jsonMode = localized("rich.visual.modeJSON", "JSON")
  static let visualTabsLabel = localized("rich.visual.tabsLabel", "View")
  static let asyncReplyPlaceholder = localized("rich.asyncReply.placeholder", "Additional reply…")
  static let asyncReplySend = localized("rich.asyncReply.send", "Send reply")
  static let promptsTitle = localized("rich.prompts.title", "Prompts")
  static let agentVisionTitle = localized("rich.agentVision.title", "Agent Vision")
  static let agentVisionWaiting = localized(
    "rich.agentVision.waiting",
    "Waiting for live agent screen or browser frames."
  )
  static let agentVisionPause = localized("rich.agentVision.pause", "Pause")
  static let agentVisionResume = localized("rich.agentVision.resume", "Resume")
  static let dismissInspector = localized("rich.inspector.dismiss", "Close inspector")
  private static let toolExitCodeFormat = localized("rich.tool.exitCode", "exit %lld")

  static func toolExitCode(_ code: Int) -> String {
    String(format: toolExitCodeFormat, locale: .current, Int64(code))
  }

  private static func localized(_ key: String, _ fallback: String) -> String {
    Bundle.main.localizedString(forKey: key, value: fallback, table: "RichChatMessageActions")
  }
}
