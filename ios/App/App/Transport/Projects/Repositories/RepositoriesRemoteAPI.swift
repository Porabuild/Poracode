import Foundation

/// The host's repository procedures, as the repository features use them.
protocol RepositoriesRemoteAPI: Sendable {
  func listProjectRepositories(projectID: String, refresh: Bool) async throws -> ProjectRepositoryList
  func updateProjectRepository(
    projectID: String, repositoryID: String, patch: ProjectRepositoryPatch
  ) async throws -> ProjectRepositoryList
  func listWorktreeRepositories(projectID: String, worktreePath: String) async throws
    -> [WorktreeRepository]
  func inspectWorktreeRemoval(projectID: String, worktreePath: String) async throws
    -> [WorktreeRemovalRepository]
  func createRepositoryWorktree(_ request: CreateRepositoryWorktreeRequest) async throws
    -> RepositoryWorktree
  func addWorktreeRepositories(_ request: AddWorktreeRepositoriesRequest) async throws
    -> [WorktreeRepository]
  func moveThreadToRepositoryWorktree(_ request: MoveThreadToRepositoryWorktreeRequest) async throws
    -> MovedThread
  func restoreRepositoryBranch(projectID: String, worktreePath: String, repositoryID: String)
    async throws -> WorktreeRepository
}

private struct ProjectScope: Encodable {
  let projectId: String
  var refresh: Bool?
}

private struct WorktreeScope: Encodable {
  let projectId: String
  let worktreePath: String
  var repositoryId: String?
}

private struct RepositoryUpdate: Encodable {
  let projectId: String
  let repositoryId: String
  let patch: ProjectRepositoryPatch
}

extension RemoteAPIClient: RepositoriesRemoteAPI {
  func listProjectRepositories(projectID: String, refresh: Bool) async throws
    -> ProjectRepositoryList
  {
    try await repositoryCall(
      "listProjectRepositories",
      ProjectScope(projectId: projectID, refresh: refresh ? true : nil),
      RemoteRootCodecs.procedureU2EListProjectRepositoriesU2ERequest,
      RemoteRootCodecs.procedureU2EListProjectRepositoriesU2EResult)
  }

  func updateProjectRepository(
    projectID: String, repositoryID: String, patch: ProjectRepositoryPatch
  ) async throws -> ProjectRepositoryList {
    try await repositoryCall(
      "updateProjectRepository",
      RepositoryUpdate(projectId: projectID, repositoryId: repositoryID, patch: patch),
      RemoteRootCodecs.procedureU2EUpdateProjectRepositoryU2ERequest,
      RemoteRootCodecs.procedureU2EUpdateProjectRepositoryU2EResult)
  }

  func listWorktreeRepositories(projectID: String, worktreePath: String) async throws
    -> [WorktreeRepository]
  {
    try await repositoryCall(
      "listWorktreeRepositories",
      WorktreeScope(projectId: projectID, worktreePath: worktreePath),
      RemoteRootCodecs.procedureU2EListWorktreeRepositoriesU2ERequest,
      RemoteRootCodecs.procedureU2EListWorktreeRepositoriesU2EResult)
  }

  func inspectWorktreeRemoval(projectID: String, worktreePath: String) async throws
    -> [WorktreeRemovalRepository]
  {
    try await repositoryCall(
      "inspectWorktreeRemoval",
      WorktreeScope(projectId: projectID, worktreePath: worktreePath),
      RemoteRootCodecs.procedureU2EInspectWorktreeRemovalU2ERequest,
      RemoteRootCodecs.procedureU2EInspectWorktreeRemovalU2EResult)
  }

  func createRepositoryWorktree(_ request: CreateRepositoryWorktreeRequest) async throws
    -> RepositoryWorktree
  {
    try await repositoryCall(
      "createRepositoryWorktree", request,
      RemoteRootCodecs.procedureU2ECreateRepositoryWorktreeU2ERequest,
      RemoteRootCodecs.procedureU2ECreateRepositoryWorktreeU2EResult,
      timeout: Self.repositoryWorktreeTimeout)
  }

  func addWorktreeRepositories(_ request: AddWorktreeRepositoriesRequest) async throws
    -> [WorktreeRepository]
  {
    try await repositoryCall(
      "addWorktreeRepositories", request,
      RemoteRootCodecs.procedureU2EAddWorktreeRepositoriesU2ERequest,
      RemoteRootCodecs.procedureU2EAddWorktreeRepositoriesU2EResult,
      timeout: Self.repositoryWorktreeTimeout)
  }

  func moveThreadToRepositoryWorktree(_ request: MoveThreadToRepositoryWorktreeRequest) async throws
    -> MovedThread
  {
    try await repositoryCall(
      "moveThreadToRepositoryWorktree", request,
      RemoteRootCodecs.procedureU2EMoveThreadToRepositoryWorktreeU2ERequest,
      RemoteRootCodecs.procedureU2EMoveThreadToRepositoryWorktreeU2EResult,
      timeout: Self.repositoryWorktreeTimeout)
  }

  func restoreRepositoryBranch(projectID: String, worktreePath: String, repositoryID: String)
    async throws -> WorktreeRepository
  {
    try await repositoryCall(
      "restoreRepositoryBranch",
      WorktreeScope(projectId: projectID, worktreePath: worktreePath, repositoryId: repositoryID),
      RemoteRootCodecs.procedureU2ERestoreRepositoryBranchU2ERequest,
      RemoteRootCodecs.procedureU2ERestoreRepositoryBranchU2EResult)
  }

  /// Several checkouts are made in one call, so it gets the time of a large one.
  static let repositoryWorktreeTimeout: TimeInterval = 660

  func repositoryCall<Request: Encodable, Wire: Codable & Sendable, Answer: Codable & Sendable, Value: Decodable>(
    _ name: String,
    _ request: Request,
    _ requestCodec: RemoteRootCodec<Wire>,
    _ resultCodec: RemoteRootCodec<Answer>,
    timeout: TimeInterval? = nil
  ) async throws -> Value {
    let body = try RepositoriesRemoteV3Contract.request(name, request, codec: requestCodec)
    let response = try await requestData(
      path: RepositoriesRemoteV3Contract.procedurePath, method: "POST", jsonBody: body,
      timeout: timeout)
    return try RepositoriesRemoteV3Contract.result(name, response, codec: resultCodec)
  }
}

/// Bridges the repository models and the generated remote-v3 codecs.
enum RepositoriesRemoteV3Contract {
  static let procedurePath = "/api/git/call"

  static func request<Request: Encodable, Wire: Codable & Sendable>(
    _ name: String, _ request: Request, codec: RemoteRootCodec<Wire>
  ) throws -> Data {
    let payload = try GeneratedRemoteV3Contract.canonicalData(
      JSONDecoding.encoder.encode(request), codec: codec, boundary: "\(name) request")
    return try GeneratedRemoteV3Contract.procedureEnvelope(name: name, payload: payload)
  }

  static func result<Wire: Codable & Sendable, Value: Decodable>(
    _ name: String, _ response: Data, codec: RemoteRootCodec<Wire>
  ) throws -> Value {
    guard let envelope = try? JSONSerialization.jsonObject(with: response) as? [String: Any],
      let value = envelope["result"],
      let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
    else { throw RemoteClientError.invalidResponse("Invalid \(name) response.") }
    let canonical = try GeneratedRemoteV3Contract.canonicalData(
      data, codec: codec, boundary: "\(name) response")
    return try JSONDecoding.decode(Value.self, from: canonical)
  }
}
