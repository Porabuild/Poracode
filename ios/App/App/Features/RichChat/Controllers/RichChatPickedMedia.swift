import CoreTransferable
import Foundation
import UniformTypeIdentifiers

/// A Photos-picker selection copied to a private temporary file.
///
/// `PhotosPickerItem.loadTransferable(type: Data.self)` materialises the whole asset in
/// memory, which freezes the UI and can exhaust memory for a large video. A file
/// representation lets the system hand over a file URL instead; the import closure below runs
/// off the main actor and uses a filesystem copy (a clone on APFS), so no payload bytes pass
/// through the app heap. The caller owns `directory` and removes it with `discard()`.
struct RichChatPickedMediaFile: Transferable, Sendable {
  let url: URL
  let directory: URL

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .item) { received in
      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("poracode-picked-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(
        at: directory, withIntermediateDirectories: true)
      let destination = directory.appendingPathComponent(
        received.file.lastPathComponent.isEmpty ? "media" : received.file.lastPathComponent)
      do {
        try FileManager.default.copyItem(at: received.file, to: destination)
      } catch {
        try? FileManager.default.removeItem(at: directory)
        throw error
      }
      return RichChatPickedMediaFile(url: destination, directory: directory)
    }
  }

  func discard() {
    try? FileManager.default.removeItem(at: directory)
  }
}

enum RichChatAttachmentFileIO {
  /// Reads a small attachment away from the main actor. A security-scoped or iCloud-backed
  /// URL can block on a coordinated read, so the call never runs on the caller's actor.
  /// Pass `mapped: false` when the bytes must outlive the file (a copy is made up front).
  static func readData(at url: URL, mapped: Bool = true) async throws -> Data {
    try await Task.detached(priority: .userInitiated) {
      try Data(contentsOf: url, options: mapped ? [.mappedIfSafe] : [])
    }.value
  }

  /// Size, name, and MIME type of a file URL, resolved off the main actor.
  static func describe(_ url: URL) async -> (name: String, mimeType: String, byteCount: Int64?) {
    await Task.detached(priority: .userInitiated) {
      let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey, .nameKey])
      return (
        values?.name ?? url.lastPathComponent,
        values?.contentType?.preferredMIMEType ?? "application/octet-stream",
        values?.fileSize.map(Int64.init)
      )
    }.value
  }
}
