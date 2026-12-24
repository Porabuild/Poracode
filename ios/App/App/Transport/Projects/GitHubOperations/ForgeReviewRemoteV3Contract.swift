import Foundation

enum ForgeReviewOperation: String, CaseIterable, Sendable {
  case forgeClosePr
  case forgeConvertPrToDraft
  case forgeCreatePr
  case forgeDequeuePr
  case forgeEditPr
  case forgeEditPrComment
  case forgeEnqueuePr
  case forgeGetPrChecks
  case forgeGetPrDetails
  case forgeGetPrDiff
  case forgeGetPrFiles
  case forgeGetPrForBranch
  case forgeGetPrReviewComments
  case forgeGetPrReviewGuide
  case forgeGetPrStack
  case forgeGetPrViewedFiles
  case forgeGetRepository
  case forgeLinkPrStack
  case forgeListPrLabelCandidates
  case forgeListPrReviewerCandidates
  case forgeListPrs
  case forgeListPullRequests
  case forgeMarkPrReady
  case forgeMergePr
  case forgeMergePrAtHead
  case forgeMergePrStack
  case forgePostPrComment
  case forgeReopenPr
  case forgeRequestPrReviewers
  case forgeRestackPr
  case forgeSetPrFileViewed
  case forgeSetPrLabels
  case forgeSubmitPrReview
  case forgeUpdatePrBranch
  case forgeWritePrReviewGuide

  var scope: GitHubProcedureScope {
    switch self {
    case .forgeClosePr, .forgeConvertPrToDraft, .forgeCreatePr, .forgeDequeuePr, .forgeEditPr, .forgeEditPrComment, .forgeEnqueuePr, .forgeLinkPrStack, .forgeMarkPrReady, .forgeMergePr, .forgeMergePrAtHead, .forgeMergePrStack, .forgePostPrComment, .forgeReopenPr, .forgeRequestPrReviewers, .forgeRestackPr, .forgeSetPrFileViewed, .forgeSetPrLabels, .forgeSubmitPrReview, .forgeUpdatePrBranch, .forgeWritePrReviewGuide: .operate
    default: .read
    }
  }

  var hasResult: Bool {
    switch self {
    case .forgeClosePr, .forgeConvertPrToDraft, .forgeDequeuePr, .forgeEditPr, .forgeEditPrComment, .forgeEnqueuePr, .forgeMarkPrReady, .forgeMergePr, .forgeMergePrAtHead, .forgeReopenPr, .forgeRequestPrReviewers, .forgeSetPrLabels, .forgeSubmitPrReview, .forgeUpdatePrBranch: false
    default: true
    }
  }
}

/// Application facade over generated roots. No native copy of the wire schemas.
enum ForgeReviewRemoteV3Contract {
  static func checkMetadata(_ operation: ForgeReviewOperation) throws {
    guard let descriptor = RemoteContractMetadata.procedures.first(where: { $0.name == operation.rawValue }),
      descriptor.owner == "projectLocation", descriptor.scope == operation.scope.rawValue,
      descriptor.resultKind == (operation.hasResult ? "json" : "omitted")
    else { throw GitHubOperationsFailure.invalidResponse }
  }

  static func request(_ operation: ForgeReviewOperation, payload: GitHubDocument) throws -> Data {
    try checkMetadata(operation)
    let input = try JSONEncoder().encode(payload.value)
    let canonical: Data
    switch operation {
    case .forgeClosePr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeClosePrU2ERequest)
    case .forgeConvertPrToDraft: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeConvertPrToDraftU2ERequest)
    case .forgeCreatePr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeCreatePrU2ERequest)
    case .forgeDequeuePr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeDequeuePrU2ERequest)
    case .forgeEditPr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeEditPrU2ERequest)
    case .forgeEditPrComment: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeEditPrCommentU2ERequest)
    case .forgeEnqueuePr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeEnqueuePrU2ERequest)
    case .forgeGetPrChecks: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrChecksU2ERequest)
    case .forgeGetPrDetails: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrDetailsU2ERequest)
    case .forgeGetPrDiff: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrDiffU2ERequest)
    case .forgeGetPrFiles: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrFilesU2ERequest)
    case .forgeGetPrForBranch: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrForBranchU2ERequest)
    case .forgeGetPrReviewComments: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrReviewCommentsU2ERequest)
    case .forgeGetPrReviewGuide: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrReviewGuideU2ERequest)
    case .forgeGetPrStack: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrStackU2ERequest)
    case .forgeGetPrViewedFiles: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetPrViewedFilesU2ERequest)
    case .forgeGetRepository: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeGetRepositoryU2ERequest)
    case .forgeLinkPrStack: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeLinkPrStackU2ERequest)
    case .forgeListPrLabelCandidates: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeListPrLabelCandidatesU2ERequest)
    case .forgeListPrReviewerCandidates: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeListPrReviewerCandidatesU2ERequest)
    case .forgeListPrs: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeListPrsU2ERequest)
    case .forgeListPullRequests: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeListPullRequestsU2ERequest)
    case .forgeMarkPrReady: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeMarkPrReadyU2ERequest)
    case .forgeMergePr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeMergePrU2ERequest)
    case .forgeMergePrAtHead: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeMergePrAtHeadU2ERequest)
    case .forgeMergePrStack: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeMergePrStackU2ERequest)
    case .forgePostPrComment: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgePostPrCommentU2ERequest)
    case .forgeReopenPr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeReopenPrU2ERequest)
    case .forgeRequestPrReviewers: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeRequestPrReviewersU2ERequest)
    case .forgeRestackPr: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeRestackPrU2ERequest)
    case .forgeSetPrFileViewed: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeSetPrFileViewedU2ERequest)
    case .forgeSetPrLabels: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeSetPrLabelsU2ERequest)
    case .forgeSubmitPrReview: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeSubmitPrReviewU2ERequest)
    case .forgeUpdatePrBranch: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeUpdatePrBranchU2ERequest)
    case .forgeWritePrReviewGuide: canonical = try checked(input, RemoteRootCodecs.procedureU2EForgeWritePrReviewGuideU2ERequest)
    }
    let value = try JSONSerialization.jsonObject(with: canonical)
    return try checked(JSONSerialization.data(withJSONObject: ["procedure": operation.rawValue, "payload": value]), RemoteRootCodecs.routeU2EProcedureU2DCallU2ERequest)
  }

  static func result(_ operation: ForgeReviewOperation, response: Data) throws -> GitHubDocument {
    try checkMetadata(operation)
    guard let envelope = try JSONDecoder().decode(GitHubJSONValue.self, from: response).objectValue else { throw GitHubOperationsFailure.invalidResponse }
    if !operation.hasResult {
      guard envelope.isEmpty else { throw GitHubOperationsFailure.invalidResponse }
      return GitHubDocument(value: .null)
    }
    guard Set(envelope.keys) == ["result"], let value = envelope["result"] else { throw GitHubOperationsFailure.invalidResponse }
    let raw = try JSONEncoder().encode(value)
    let canonical: Data
    switch operation {
    case .forgeCreatePr: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeCreatePrU2EResult)
    case .forgeGetPrChecks: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrChecksU2EResult)
    case .forgeGetPrDetails: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrDetailsU2EResult)
    case .forgeGetPrDiff: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrDiffU2EResult)
    case .forgeGetPrFiles: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrFilesU2EResult)
    case .forgeGetPrForBranch: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrForBranchU2EResult)
    case .forgeGetPrReviewComments: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrReviewCommentsU2EResult)
    case .forgeGetPrReviewGuide: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrReviewGuideU2EResult)
    case .forgeGetPrStack: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrStackU2EResult)
    case .forgeGetPrViewedFiles: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetPrViewedFilesU2EResult)
    case .forgeGetRepository: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeGetRepositoryU2EResult)
    case .forgeLinkPrStack: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeLinkPrStackU2EResult)
    case .forgeListPrLabelCandidates: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeListPrLabelCandidatesU2EResult)
    case .forgeListPrReviewerCandidates: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeListPrReviewerCandidatesU2EResult)
    case .forgeListPrs: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeListPrsU2EResult)
    case .forgeListPullRequests: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeListPullRequestsU2EResult)
    case .forgeMergePrStack: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeMergePrStackU2EResult)
    case .forgePostPrComment: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgePostPrCommentU2EResult)
    case .forgeRestackPr: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeRestackPrU2EResult)
    case .forgeSetPrFileViewed: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeSetPrFileViewedU2EResult)
    case .forgeWritePrReviewGuide: canonical = try checked(raw, RemoteRootCodecs.procedureU2EForgeWritePrReviewGuideU2EResult)
    default: throw GitHubOperationsFailure.invalidResponse
    }
    return GitHubDocument(value: try JSONDecoder().decode(GitHubJSONValue.self, from: canonical))
  }

  private static func checked<Value: Codable & Sendable>(_ raw: Data, _ codec: RemoteRootCodec<Value>) throws -> Data {
    try GitHubOperationsRemoteV3Contract.canonical(raw, codec: codec, boundary: "Source review procedure")
  }
}
