// GENERATED FILE. Do not edit by hand.
import Foundation
public struct ProceduregitGetWorktreeOwnerResult_3a27703aea: Codable, Sendable, RemoteModelMetadata {
  public var ownerToken: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b>
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "ownerToken", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: true, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case ownerToken = "ownerToken"
  }
}

public struct ProceduregitGetWorktreeSourceBranchRequest_6900ba2bd9: Codable, Sendable, RemoteModelMetadata {
  public var branch: String
  public var projectLocation: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public var sourceBranchOverride: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "branch", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "projectLocation", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sourceBranchOverride", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case branch = "branch"
    case projectLocation = "projectLocation"
    case sourceBranchOverride = "sourceBranchOverride"
  }
}

public struct ProceduregitGetWorktreeSourceBranchResult_4864c5f65a: Codable, Sendable, RemoteModelMetadata {
  public var commitsAhead: Int64
  public var sourceAhead: Int64
  public var sourceBranch: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b>
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "commitsAhead", typeName: "Int64", required: true, nullable: false, minimum: -9007199254740991, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sourceAhead", typeName: "Int64", required: true, nullable: false, minimum: -9007199254740991, maximum: 9007199254740991, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sourceBranch", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: true, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case commitsAhead = "commitsAhead"
    case sourceAhead = "sourceAhead"
    case sourceBranch = "sourceBranch"
  }
}

public struct ProceduregitListBranchesRequest_632568cf23: Codable, Sendable, RemoteModelMetadata {
  public var includeRemote: RemoteField<Bool> = .missing
  public var projectLocation: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "includeRemote", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "projectLocation", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case includeRemote = "includeRemote"
    case projectLocation = "projectLocation"
  }
}

public struct ProceduregitListBranchesResultU2DBranchesU2DItem_6602e9e9c3: Codable, Sendable, RemoteModelMetadata {
  public var commit: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var current: Bool
  public var isRemote: Bool
  public var name: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var remote: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "commit", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "current", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "isRemote", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "name", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "remote", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case commit = "commit"
    case current = "current"
    case isRemote = "isRemote"
    case name = "name"
    case remote = "remote"
  }
}

public struct ProceduregitListBranchesResult_cbe0ba2411: Codable, Sendable, RemoteModelMetadata {
  public var branches: [ProceduregitListBranchesResultU2DBranchesU2DItem_6602e9e9c3]
  public var current: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var defaultBranch: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "branches", typeName: "[ProceduregitListBranchesResultU2DBranchesU2DItem_6602e9e9c3]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "current", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "defaultBranch", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case branches = "branches"
    case current = "current"
    case defaultBranch = "defaultBranch"
  }
}

public struct ProceduregitListWorktreesResultU2DWorktreesU2DItem_0288aefad6: Codable, Sendable, RemoteModelMetadata {
  public var branch: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var commit: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public var isMain: Bool
  public var path: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "branch", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "commit", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "isMain", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "path", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case branch = "branch"
    case commit = "commit"
    case isMain = "isMain"
    case path = "path"
  }
}

public struct ProceduregitListWorktreesResult_70e5b904af: Codable, Sendable, RemoteModelMetadata {
  public var worktrees: [ProceduregitListWorktreesResultU2DWorktreesU2DItem_0288aefad6]
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "worktrees", typeName: "[ProceduregitListWorktreesResultU2DWorktreesU2DItem_0288aefad6]", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case worktrees = "worktrees"
  }
}

public struct ProceduregitMergeToSourceRequest_e41b25797e: Codable, Sendable, RemoteModelMetadata {
  public var expectedWorktreeCommit: RemoteField<String> = .missing
  public var projectLocation: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public var sourceBranch: String
  public var worktreeBranch: String
  public var worktreeLocation: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "expectedWorktreeCommit", typeName: "String", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$", format: nil, semanticValidatorIds: []),
    .init(wireName: "projectLocation", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "sourceBranch", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "worktreeBranch", typeName: "String", required: true, nullable: false, minimum: nil, maximum: nil, minLength: 1, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "worktreeLocation", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case expectedWorktreeCommit = "expectedWorktreeCommit"
    case projectLocation = "projectLocation"
    case sourceBranch = "sourceBranch"
    case worktreeBranch = "worktreeBranch"
    case worktreeLocation = "worktreeLocation"
  }
}

public struct ProceduregitMergeToSourceResult_0bd6eab0e2: Codable, Sendable, RemoteModelMetadata {
  public var conflictFiles: RemoteField<[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]> = .missing
  public var error: RemoteField<ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b> = .missing
  public var fastForward: Bool
  public var merged: Bool
  public var newSourceCommit: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "conflictFiles", typeName: "[ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b]", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "error", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "fastForward", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "merged", typeName: "Bool", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "newSourceCommit", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DBaseBranch_bf0b727f7b", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case conflictFiles = "conflictFiles"
    case error = "error"
    case fastForward = "fastForward"
    case merged = "merged"
    case newSourceCommit = "newSourceCommit"
  }
}

public struct ProceduregitProjectSnapshotRequest_7e2ac4b648: Codable, Sendable, RemoteModelMetadata {
  public var includeGhCheck: RemoteField<Bool> = .missing
  public var projectLocation: ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "includeGhCheck", typeName: "Bool", required: false, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "projectLocation", typeName: "ProcedureaddProjectRepositoryResultU2DRepositoriesU2DItemU2DLocation_080f9cc154", required: true, nullable: false, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case includeGhCheck = "includeGhCheck"
    case projectLocation = "projectLocation"
  }
}

public typealias ProceduregitProjectSnapshotResultU2DBranches_86a79adde4 = ProceduregitListBranchesResult_cbe0ba2411?

public typealias ProceduregitProjectSnapshotResultU2DGhAvailable_78c0e367e5 = Bool?

public typealias ProceduregitProjectSnapshotResultU2DStatus_cd80dffa45 = ProceduregetGitStatusResult_36928746a0?

public typealias ProceduregitProjectSnapshotResultU2DWorktrees_694e88722e = [ProceduregitListWorktreesResultU2DWorktreesU2DItem_0288aefad6]?

public struct ProceduregitProjectSnapshotResult_2e2d4ffd28: Codable, Sendable, RemoteModelMetadata {
  public var branches: RemoteField<ProceduregitListBranchesResult_cbe0ba2411>
  public var ghAvailable: RemoteField<Bool>
  public var status: RemoteField<ProceduregetGitStatusResult_36928746a0>
  public var worktrees: RemoteField<[ProceduregitListWorktreesResultU2DWorktreesU2DItem_0288aefad6]>
  public static let unknownFieldPolicy: RemoteUnknownFieldPolicy = .strip
  public static let fields: [RemoteFieldDescriptor] = [
    .init(wireName: "branches", typeName: "ProceduregitListBranchesResult_cbe0ba2411", required: true, nullable: true, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "ghAvailable", typeName: "Bool", required: true, nullable: true, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "status", typeName: "ProceduregetGitStatusResult_36928746a0", required: true, nullable: true, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
    .init(wireName: "worktrees", typeName: "[ProceduregitListWorktreesResultU2DWorktreesU2DItem_0288aefad6]", required: true, nullable: true, minimum: nil, maximum: nil, minLength: nil, maxLength: nil, minItems: nil, maxItems: nil, pattern: nil, format: nil, semanticValidatorIds: []),
  ]
  public static let semanticValidatorIds: [String] = []
  private enum CodingKeys: String, CodingKey {
    case branches = "branches"
    case ghAvailable = "ghAvailable"
    case status = "status"
    case worktrees = "worktrees"
  }
}
