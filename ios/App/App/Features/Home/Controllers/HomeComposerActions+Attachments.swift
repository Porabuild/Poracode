import Foundation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

extension HomeQuickComposeView {
  func launchAttachments(_ attachments: [HomeComposerAttachment], target: ThreadLifecycleTarget) async -> [ThreadPromptSegment]? {
    do {
      let media = draft.mediaSuite.media
      if attachments.contains(where: { $0.path(for: target.threadID) == nil }) {
        guard session.currentThreadHostLease == target.lease,
          let access = session.currentRichChatAccess else { throw CancellationError() }
        // Select once: re-activating while uploads run would stale the in-flight ones.
        draft.mediaSuite.select(access: access, threadID: target.threadID)
      }
      let session = session
      return try await draft.materializeAttachments(attachments, for: target.threadID) { attachment in
        guard session.currentThreadHostLease == target.lease, let data = attachment.data else {
          throw CancellationError()
        }
        let uploaded = try await media.uploadConcurrently(RichChatMediaController.attachmentPlan(
          name: attachment.name, contentType: attachment.mimeType, data: data
        ))
        guard session.currentThreadHostLease == target.lease else { throw CancellationError() }
        return uploaded
      }
    } catch is CancellationError {
      return nil
    } catch {
      draft.failureMessage = (error as? RichChatControllerFailure).map(RichChatStrings.failure) ?? RichChatStrings.uploadFailed
      return nil
    }
  }

  func upload(_ url: URL) async {
    draft.importing = true
    draft.failureMessage = nil
    defer { draft.importing = false }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let described = await RichChatAttachmentFileIO.describe(url)
    await uploadFile(
      at: url, name: described.name, mimeType: described.mimeType, byteCount: described.byteCount)
  }

  func upload(_ item: PhotosPickerItem, kind: HomeComposerPhotoKind) async {
    draft.importing = true
    draft.failureMessage = nil
    defer { draft.importing = false }
    do {
      // File representation: copied to disk off the main actor, never held in memory.
      guard let picked = try await item.loadTransferable(type: RichChatPickedMediaFile.self) else {
        draft.failureMessage = RichChatStrings.uploadFailed
        return
      }
      defer { picked.discard() }
      let type = item.supportedContentTypes.first ?? .jpeg
      let suffix = type.preferredFilenameExtension ?? "jpg"
      await uploadFile(
        at: picked.url,
        name: "\(kind.filenamePrefix)-\(UUID().uuidString.lowercased()).\(suffix)",
        mimeType: type.preferredMIMEType ?? "image/jpeg"
      )
      if draft.failureMessage == nil { draft.selector = nil }
    } catch {
      draft.failureMessage = RichChatStrings.uploadFailed
    }
  }

  /// Small files go up in one request; larger ones stream in chunks from disk.
  private func uploadFile(
    at url: URL, name: String, mimeType mime: String, byteCount knownByteCount: Int64? = nil
  ) async {
    do {
      let resolvedByteCount: Int64?
      if let knownByteCount {
        resolvedByteCount = knownByteCount
      } else {
        resolvedByteCount = await RichChatAttachmentFileIO.describe(url).byteCount
      }
      guard let byteCount = resolvedByteCount else {
        draft.failureMessage = RichChatStrings.invalidAttachment
        return
      }
      if byteCount <= RichAttachmentPolicy.maximumBytes {
        guard RichAttachmentPolicy.evaluate(name: name, byteCount: byteCount).accepted else {
          draft.failureMessage = RichChatStrings.invalidAttachment
          return
        }
        let data = try await RichChatAttachmentFileIO.readData(
          at: url, mapped: launchSeed?.providerSwitchSource == nil)
        await uploadAttachment(data: data, name: name, mimeType: mime)
        return
      }
      let capability = session.state.chunkedAttachmentUpload
      guard launchSeed?.providerSwitchSource == nil,
        !mime.isEmpty, mime.utf8.count <= 255,
        RichAttachmentPolicy.evaluate(
          name: name,
          byteCount: byteCount,
          fileLimit: RichAttachmentPolicy.maximumFileBytes(capability)
        ).accepted
      else {
        draft.failureMessage = RichChatStrings.invalidAttachment
        return
      }
      await uploadChunkedAttachment(
        url: url, name: name, mimeType: mime, byteCount: byteCount, capability: capability)
    } catch {
      draft.failureMessage = RichChatStrings.uploadFailed
    }
  }

  func uploadCapturedPhoto(_ data: Data) async {
    draft.importing = true
    draft.failureMessage = nil
    defer { draft.importing = false }
    await uploadAttachment(
      data: data,
      name: "photo-\(UUID().uuidString.lowercased()).jpg",
      mimeType: "image/jpeg"
    )
  }

  private func uploadAttachment(data: Data, name: String, mimeType: String) async {
    guard !draft.starting, ownsCurrentConnection else { return }
    let plan = RichChatMediaController.attachmentPlan(name: name, contentType: mimeType, data: data)
    guard plan.decision.accepted else {
      draft.failureMessage = RichChatStrings.invalidAttachment
      return
    }
    if launchSeed?.providerSwitchSource != nil {
      draft.attachments.append(HomeComposerAttachment(name: name, mimeType: mimeType, data: data))
      return
    }
    await draft.mediaSuite.media.upload(plan)
    guard draft.mediaSuite.media.state.failure == nil,
      let path = draft.mediaSuite.media.state.uploadedAttachmentPath
    else {
      draft.failureMessage =
        draft.mediaSuite.media.state.failure.map(RichChatStrings.failure)
        ?? RichChatStrings.uploadFailed
      return
    }
    draft.attachments.append(
      HomeComposerAttachment(name: name, mimeType: mimeType, remotePath: path)
    )
  }

  private func uploadChunkedAttachment(
    url: URL,
    name: String,
    mimeType: String,
    byteCount: Int64,
    capability: ChunkedAttachmentUploadCapability?
  ) async {
    guard !draft.starting, ownsCurrentConnection else { return }
    await draft.mediaSuite.media.uploadFile(
      at: url, name: name, contentType: mimeType, byteCount: byteCount, capability: capability)
    guard draft.mediaSuite.media.state.failure == nil,
      let path = draft.mediaSuite.media.state.uploadedAttachmentPath
    else {
      draft.failureMessage =
        draft.mediaSuite.media.state.failure.map(RichChatStrings.failure)
        ?? RichChatStrings.uploadFailed
      return
    }
    draft.attachments.append(
      HomeComposerAttachment(name: name, mimeType: mimeType, remotePath: path)
    )
  }
}
