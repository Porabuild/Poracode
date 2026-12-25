import Foundation

struct RichCheckpointChangedFile: Sendable, Equatable {
  let path: String
  let oldPath: String?
  let status: String
  /// The project repository `path` is relative to. Absent for the one at the project folder.
  var repositoryID: String?
}

struct RichCheckpoint: Sendable, Equatable, Identifiable {
  var id: String { checkpointItemID }
  let threadID: String
  let checkpointItemID: String
  let ref: String
  let commit: String
  let capturedAt: String
  let baseCheckpointItemID: String?
  let baseRef: String?
  let changedFiles: [RichCheckpointChangedFile]?
  /// Repositories saved at `baseCheckpointItemID`, the root as "". A rewind to it
  /// leaves the others alone. Absent from hosts that do not report it.
  var baseRepositoryIDs: [String]?

  var isTurn: Bool { baseCheckpointItemID != nil }
}

enum RichCheckpointDecoder {
  static func decode(_ value: RichJSON) throws -> RichCheckpoint {
    guard let object = value.objectValue,
      let threadID = RichDecoding.requiredString(object, "threadId", allowEmpty: false),
      let itemID = RichDecoding.requiredString(object, "checkpointItemId", allowEmpty: false),
      let ref = RichDecoding.requiredString(object, "ref", allowEmpty: false),
      let commit = RichDecoding.requiredString(object, "commit", allowEmpty: false),
      let capturedAt = RichDecoding.requiredString(object, "capturedAt", allowEmpty: false)
    else { throw RichDomainDecodeError.invalidCheckpoint }

    let baseID = RichDecoding.optionalString(object, "baseCheckpointItemId", allowEmpty: false)
    let baseRef = RichDecoding.optionalString(object, "baseRef", allowEmpty: false)
    let files = RichDecoding.optionalArray(object, "changedFiles")
    guard baseID != .invalid, baseRef != .invalid, files != .invalid else {
      throw RichDomainDecodeError.invalidCheckpoint
    }
    let hasAnyTurnField = baseID.value != nil || baseRef.value != nil || files.value != nil
    let hasEveryTurnField = baseID.value != nil && baseRef.value != nil && files.value != nil
    guard hasAnyTurnField == hasEveryTurnField else {
      throw RichDomainDecodeError.invalidCheckpoint
    }
    let changedFiles = try files.value?.map(decodeChangedFile)
    let repositories = RichDecoding.optionalArray(object, "baseRepositoryIds")
    let baseRepositoryIDs = repositories.value?.compactMap(\.stringValue)
    guard repositories != .invalid, baseRepositoryIDs?.count == repositories.value?.count else {
      throw RichDomainDecodeError.invalidCheckpoint
    }
    return RichCheckpoint(
      threadID: threadID,
      checkpointItemID: itemID,
      ref: ref,
      commit: commit,
      capturedAt: capturedAt,
      baseCheckpointItemID: baseID.value,
      baseRef: baseRef.value,
      changedFiles: changedFiles,
      baseRepositoryIDs: baseRepositoryIDs
    )
  }

  static func decodeList(_ value: RichJSON) throws -> [RichCheckpoint] {
    guard let values = value.arrayValue else { throw RichDomainDecodeError.invalidCheckpoint }
    return try values.map(decode)
  }

  private static func decodeChangedFile(_ value: RichJSON) throws -> RichCheckpointChangedFile {
    guard let object = value.objectValue,
      let path = RichDecoding.requiredString(object, "path", allowEmpty: false),
      let status = RichDecoding.requiredString(object, "status", allowEmpty: false)
    else { throw RichDomainDecodeError.invalidCheckpoint }
    let oldPath = RichDecoding.optionalString(object, "oldPath", allowEmpty: false)
    let repositoryID = RichDecoding.optionalString(object, "repositoryId", allowEmpty: false)
    guard oldPath != .invalid, repositoryID != .invalid else { throw RichDomainDecodeError.invalidCheckpoint }
    return RichCheckpointChangedFile(
      path: path, oldPath: oldPath.value, status: status, repositoryID: repositoryID.value)
  }
}
