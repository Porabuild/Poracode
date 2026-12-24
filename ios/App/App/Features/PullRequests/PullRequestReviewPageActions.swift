import SwiftUI

extension PullRequestReviewPageView {
  @ToolbarContentBuilder
  var toolbarContent: some ToolbarContent {
    ToolbarItem(placement: .topBarTrailing) {
      Menu {
        Button(PullRequestsStrings.refresh, systemImage: "arrow.clockwise") {
          Task { await load() }
        }
        .disabled(context?.isUsable != true || isLoading)

        Divider()

        Group {
        Button {
          sheet = .review
        } label: {
          Label(
            GitHubOperationsStrings.action(.ghSubmitPrReview),
            systemImage: "checkmark.bubble"
          )
        }
        .disabled(isScoped && (forge.capabilities["reviewDecisions"]?.arrayValue?.isEmpty != false))
        Button {
          sheet = .comment
        } label: {
          Label(
            GitHubOperationsStrings.action(.ghPostPrComment),
            systemImage: "bubble.left"
          )
        }
        if details?.isInMergeQueue != true {
          Button {
            submitDirect(
              .ghUpdatePrBranch(
                .init(
                  projectLocation: context?.lease.location ?? route.location,
                  prNumber: activeNumber,
                  rebase: isScoped && forge.capabilities["updateBranch"]?.boolValue != true
                )
              )
            )
          } label: {
            Label(
              GitHubOperationsStrings.action(.ghUpdatePrBranch),
              systemImage: "arrow.triangle.2.circlepath"
            )
          }
          .disabled(isScoped && forge.capabilities["updateBranch"]?.boolValue != true && forge.capabilities["rebaseBranch"]?.boolValue != true)
        }

        if presentedAsDraft {
          Button {
            submitDirect(prRequest(.ghMarkPrReady))
          } label: {
            Label(
              GitHubOperationsStrings.action(.ghMarkPrReady),
              systemImage: "checkmark.seal"
            )
          }
        }

        if isScoped, presentedState == "open", !presentedAsDraft, forge.offers("convertToDraft") {
          Button {
            Task {
              if await forge.convertToDraft() {
                presentedAsDraft = true
                presentedState = "draft"
              }
            }
          } label: {
            Label(PullRequestsStrings.convertToDraft, systemImage: "pencil.circle")
          }
        }

        if isScoped, presentedState == "open" || presentedState == "draft" {
          if let target = forgeTarget, forge.offers("labels") {
            Button {
              metadataSheet = .labels(PullRequestLabelsDraft(target: target, current: details?.labels ?? []))
            } label: {
              Label(PullRequestsStrings.editLabels, systemImage: "tag")
            }
            .accessibilityIdentifier("native-e2e.pull-requests.open-labels")
          }
          if let target = forgeTarget, forge.offers("reviewRequests") {
            Button {
              metadataSheet = .reviewers(PullRequestReviewersDraft(target: target, requested: details?.requestedReviewers ?? []))
            } label: {
              Label(PullRequestsStrings.requestReview, systemImage: "person.crop.circle.badge.plus")
            }
            .accessibilityIdentifier("native-e2e.pull-requests.open-reviewers")
          }
        }

        if presentedState == "open" || presentedState == "draft" {
          if isScoped && presentedState == "open" && !presentedAsDraft && forge.offers("mergeQueue") {
            if details?.isInMergeQueue == true {
              Button(role: .destructive) {
                let target = forgeTarget
                Task { await forge.dequeuePr(expectedTarget: target) }
              } label: {
                Label(PullRequestsStrings.removeFromMergeQueue, systemImage: "clock.badge.xmark")
              }
            } else if details?.isMergeQueueEnabled == true {
              Button {
                let target = forgeTarget
                let sha = details?.headSha
                Task { await forge.enqueuePr(expectedHeadSha: sha, expectedTarget: target) }
              } label: {
                Label(PullRequestsStrings.addToMergeQueue, systemImage: "clock")
              }
            }
          }
          Button {
            sheet = .merge
          } label: {
            Label(
              GitHubOperationsStrings.action(.ghMergePr),
              systemImage: "arrow.triangle.merge"
            )
          }
          .disabled(isScoped && (forge.capabilities["mergeMethods"]?.arrayValue?.isEmpty != false))
          if isScoped && presentedState == "open" && !presentedAsDraft && forge.offers("mergeQueue")
            && details?.isInMergeQueue != true && details?.isMergeQueueEnabled != true {
            Button {
              let target = forgeTarget
              let sha = details?.headSha
              Task { await forge.enqueuePr(expectedHeadSha: sha, expectedTarget: target) }
            } label: {
              Label(PullRequestsStrings.addToMergeQueue, systemImage: "clock")
            }
          }
          Button(role: .destructive) {
            submitDirect(prRequest(.ghClosePr))
          } label: {
            Label(
              GitHubOperationsStrings.action(.ghClosePr),
              systemImage: "xmark.circle"
            )
          }
        } else if presentedState == "closed" {
          Button {
            submitDirect(prRequest(.ghReopenPr))
          } label: {
            Label(
              GitHubOperationsStrings.action(.ghReopenPr),
              systemImage: "arrow.uturn.backward.circle"
            )
          }
          .disabled(isScoped && forge.capabilities["reopen"]?.boolValue != true)
        }
        }
        .disabled(presentedState == nil && details?.number != activeNumber)
        .disabled(isScoped ? forgeTarget == nil || !forge.canMutate : context?.permits(.operate) != true || mutations.state.activeMutation != nil)

        if let url = route.url.flatMap(URL.init(string:)) {
          Divider()
          Button {
            openURL(url)
          } label: {
            Label(PullRequestsStrings.openExternally, systemImage: "safari")
          }
        }
      } label: {
        Label(PullRequestsStrings.actions, systemImage: "ellipsis")
          .symbolRenderingMode(.monochrome)
      }
      .tint(.primary)
      .accessibilityIdentifier("native-e2e.pull-requests.review-actions")
      .disabled(context == nil)
    }
  }

  @discardableResult
  func submit(_ request: GitHubOperationRequest) async -> Bool {
    dismissedFailure = nil
    if isScoped {
      if request.procedure.requiresConfirmation { pendingForgeRequest = request; return true }
      return await submitScoped(request)
    }
    await mutations.submit(request)
    if mutations.state.pendingConfirmation == nil, mutations.state.failure == nil {
      applyMutationPresentation(request)
      await load()
    }
    return mutations.state.failure == nil
  }

  @discardableResult
  func submitScoped(_ request: GitHubOperationRequest) async -> Bool {
    guard let forgeTarget,
      let envelope = try? JSONDecoder().decode(GitHubJSONValue.self, from: GitHubOperationsRemoteV3Contract.request(request)),
      var fields = envelope.objectValue?["payload"]?.objectValue,
      var operation = ForgeReviewOperation(rawValue: "forge" + request.procedure.rawValue.dropFirst(2))
    else { return false }
    if operation == .forgeMergePr, forge.capabilities["expectedHeadMerge"]?.boolValue == true {
      guard let sha = forge.documents[.forgeGetPrDetails]?["pr"]?.objectValue?["headSha"]?.stringValue else { return false }
      operation = .forgeMergePrAtHead
      fields["expectedHeadSha"] = .string(sha)
    }
    let accepted = await forge.mutate(operation, fields: fields, expectedTarget: forgeTarget)
    if accepted { applyMutationPresentation(request) }
    return accepted
  }

  func submitDirect(_ request: GitHubOperationRequest) {
    Task { await submit(request) }
  }

  func prRequest(_ procedure: GitHubProcedure) -> GitHubOperationRequest {
    let value = GitHubPullRequestNumberRequest(
      projectLocation: context?.lease.location ?? route.location,
      prNumber: activeNumber
    )
    switch procedure {
    case .ghClosePr: return .ghClosePr(value)
    case .ghReopenPr: return .ghReopenPr(value)
    case .ghMarkPrReady: return .ghMarkPrReady(value)
    default: preconditionFailure("Unsupported direct pull request action")
    }
  }

  func applyMutationPresentation(_ request: GitHubOperationRequest) {
    switch request {
    case .ghClosePr:
      presentedState = "closed"
    case .ghReopenPr:
      presentedState = "open"
    case .ghMarkPrReady:
      presentedAsDraft = false
      presentedState = "open"
    case .ghMergePr(let req):
      if details?.isMergeQueueEnabled != true || req.admin == true {
        presentedState = "merged"
      }
    default:
      break
    }
  }
}

struct PullRequestReviewLoadIdentity: Hashable {
  let activation: GitHubOperationsActivationID
  let number: Int64
  let sourceData: Data?
}

extension GitHubLoadState {
  var isLoading: Bool {
    if case .loading = self { return true }
    return false
  }
}
