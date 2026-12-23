import SwiftUI

enum PullRequestReviewSection: String, CaseIterable, Identifiable {
  case overview
  case files
  case checks
  case conversation
  case guide

  var id: Self { self }
}

struct PullRequestReviewPageView: View {
  @Environment(\.openURL) var openURL

  let context: GitHubControllerContext?
  let route: PullRequestReviewRoute
  @Bindable var controller: GitHubPullRequestController
  @Bindable var mutations: GitHubPullRequestMutationController
  @Bindable var forge: ForgeReviewController
  let guideWriters: [AgentStatusRecord]
  let forgeSource: GitHubDocument?

  @State private var section = PullRequestReviewSection.overview
  @State private var guideDraft = PullRequestGuideDraft()
  @State var activeNumber: Int64
  @State var sheet: PullRequestReviewSheet?
  @State var metadataSheet: PullRequestMetadataSheet?
  @State var presentedState: String?
  @State var presentedAsDraft: Bool
  @State var pendingForgeRequest: GitHubOperationRequest?
  @State var dismissedFailure: GitHubOperationsFailure?

  init(
    context: GitHubControllerContext?,
    route: PullRequestReviewRoute,
    controller: GitHubPullRequestController,
    mutations: GitHubPullRequestMutationController,
    forge: ForgeReviewController,
    guideWriters: [AgentStatusRecord]
  ) {
    self.context = context
    self.route = route
    self.controller = controller
    self.mutations = mutations
    self.forge = forge
    self.guideWriters = guideWriters
    forgeSource = route.forgeSourceData.flatMap { data in
      (try? JSONDecoder().decode(GitHubJSONValue.self, from: data)).map(GitHubDocument.init(value:))
    }
    _activeNumber = State(initialValue: route.number)
    _presentedState = State(initialValue: route.state)
    _presentedAsDraft = State(initialValue: route.isDraft)
  }

  var details: PullRequestReviewDetails? {
    PullRequestReviewProjection.details(isScoped ? forgeDocuments[.forgeGetPrDetails] : controller.documents[.ghGetPrDetails])
  }

  private var files: [PullRequestReviewFile] {
    PullRequestReviewProjection.files(isScoped ? forgeDocuments[.forgeGetPrFiles] : controller.documents[.ghGetPrFiles])
  }

  private var diff: String {
    PullRequestReviewProjection.diff(isScoped ? forgeDocuments[.forgeGetPrDiff] : controller.documents[.ghGetPrDiff])
  }

  private var conversation: PullRequestReviewConversation {
    PullRequestReviewProjection.conversation(isScoped ? forgeDocuments[.forgeGetPrReviewComments] : controller.documents[.ghGetPrReviewComments])
  }

  var isScoped: Bool { route.forgeSourceData != nil }
  var forgeTarget: ForgeReviewTarget? {
    guard let target = forge.reviewTarget, target.lease == context?.lease,
      target.number == activeNumber, target.source == forgeSource
    else { return nil }
    return target
  }
  private var forgeDocuments: [ForgeReviewOperation: GitHubDocument] {
    forgeTarget != nil ? forge.documents : [:]
  }
  var isLoading: Bool { isScoped ? forge.loading : controller.loadState.isLoading }
  private var failure: GitHubOperationsFailure? { isScoped ? forge.failure : controller.failure }
  private var sections: [PullRequestReviewSection] {
    PullRequestReviewSection.allCases.filter {
      $0 != .guide || forgeSource?["capabilities"]?.objectValue?["reviewGuides"]?.boolValue == true
    }
  }

  var body: some View {
    content
      .navigationTitle(details?.title ?? route.title)
      .navigationBarTitleDisplayMode(.inline)
      .poracodeTopBar {
        PullRequestSectionNavigator(sections: sections, selection: $section)
      }
      .toolbar { toolbarContent }
      .task(id: loadIdentity) { await load() }
      .sheet(item: $metadataSheet) { sheet in
        switch sheet {
        case .labels(let draft):
          PullRequestLabelsSheet(forge: forge, draft: draft)
        case .reviewers(let draft):
          PullRequestReviewersSheet(forge: forge, draft: draft)
        }
      }
      .sheet(item: $sheet) { sheet in
        PullRequestReviewActionSheet(
          sheet: sheet,
          location: context?.lease.location,
          pullRequestNumber: activeNumber,
          capabilities: isScoped ? forge.capabilities : nil,
          isMergeQueueEnabled: details?.isMergeQueueEnabled ?? false,
          failure: activeFailure,
          submit: submit
        )
      }
      .confirmationDialog(
        pendingConfirmationTitle,
        isPresented: Binding(
          get: { pendingForgeRequest != nil || mutations.state.pendingConfirmation != nil },
          set: { if !$0 { pendingForgeRequest = nil; mutations.cancelPendingMutation() } }
        ),
        titleVisibility: .visible
      ) {
        Button(GitHubOperationsStrings.confirm, role: .destructive) {
          Task {
            if let request = pendingForgeRequest {
              pendingForgeRequest = nil
              await submitScoped(request)
              return
            }
            let request = mutations.state.pendingConfirmation?.request
            await mutations.confirmPendingMutation()
            if mutations.state.failure == nil, let request {
              applyMutationPresentation(request)
            }
            await load()
          }
        }
        Button(GitHubOperationsStrings.cancel, role: .cancel) {
          mutations.cancelPendingMutation()
          pendingForgeRequest = nil
        }
      }
      .overlay(alignment: .bottom) {
        if isScoped && forge.isCached {
          PoracodeNoticeBanner(
            message: PullRequestsStrings.guideText("Offline"),
            systemImage: "wifi.slash",
            tone: .warning
          )
          .padding()
        } else if let failure = activeFailure, failure != dismissedFailure {
          PoracodeNoticeBanner(
            message: GitHubOperationsStrings.failure(failure),
            systemImage: "exclamationmark.triangle",
            tone: .error,
            onDismiss: { dismissedFailure = failure }
          )
          .padding()
        }
      }
      .onChange(of: activeFailure) { _, next in
        if next == nil { dismissedFailure = nil }
      }
  }

  private var activeFailure: GitHubOperationsFailure? {
    isScoped ? forge.failure : mutations.state.failure
  }

  @ViewBuilder
  private var content: some View {
    if context == nil {
      ContentUnavailableView(
        PullRequestsStrings.unavailable,
        systemImage: "network.slash"
      )
    } else if details == nil, isLoading {
      LoadingStateView(message: PullRequestsStrings.loading)
    } else if details == nil, let failure {
      ErrorStateView(
        message: GitHubOperationsStrings.failure(failure),
        retryTitle: PullRequestsStrings.refresh
      ) {
        Task { await load() }
      }
    } else {
      switch section {
      case .overview:
        PullRequestOverviewView(
          details: details,
          route: route,
          currentPrNumber: activeNumber,
          stack: activeStack,
          supportsStacks: isScoped && forge.offers("stacks"),
          supportsStackActions: isScoped && forge.offers("stackActions"),
          canMutate: isScoped && forge.canMutate,
          onSelectPr: isScoped
            ? { number in
                guard number != activeNumber else { return }
                if let layer = activeStack?.layers.first(where: { $0.number == number }) {
                  presentedState = layer.state
                  presentedAsDraft = layer.isDraft
                } else {
                  presentedState = nil
                  presentedAsDraft = false
                }
                activeNumber = number
              }
            : nil,
          onLinkStack: isScoped
            ? {
                let target = forgeTarget
                Task { await forge.linkPrStack(expectedTarget: target) }
              }
            : nil,
          onRestack: isScoped
            ? { pins in
                let target = forgeTarget
                Task { await forge.restackPr(expectedLayers: pins, expectedTarget: target) }
              }
            : nil,
          onMergeStack: isScoped
            ? { pins, stackNumber in
                let target = forgeTarget
                let method = forge.capabilities["mergeMethods"]?.arrayValue?.first?.stringValue ?? "squash"
                Task {
                  await forge.mergePrStack(
                    expectedLayers: pins,
                    method: method,
                    stackNumber: stackNumber,
                    expectedTarget: target
                  )
                }
              }
            : nil
        )
      case .files:
        PullRequestFilesView(files: files, diff: diff, forge: isScoped ? forge : nil)
      case .checks:
        PullRequestChecksView(checks: details?.checks ?? [])
      case .conversation:
        PullRequestConversationView(
          comments: mergedComments,
          reviews: details?.reviews ?? [],
          threads: conversation.threads,
          forge: isScoped ? forge : nil,
          requestedReviewers: details?.requestedReviewers ?? [],
          timeline: details?.timeline ?? []
        )
      case .guide:
        if let target = forgeTarget {
          PullRequestGuideView(forge: forge, target: target, draft: guideDraft, writers: guideWriters) {
            sheet = .review
          }
        } else {
          LoadingStateView(message: PullRequestsStrings.loading)
        }
      }
    }
  }

  private var activeStack: PullRequestStackInfo? {
    PullRequestReviewProjection.stack(forgeDocuments[.forgeGetPrStack]) ?? details?.stack
  }

  private var mergedComments: [PullRequestReviewComment] {
    var seen = Set<String>()
    let inlineIDs = Set(conversation.threads.flatMap { $0.comments.map(\.id) })
    return ((details?.comments ?? []) + conversation.comments).filter {
      !inlineIDs.contains($0.id) && seen.insert($0.id).inserted
    }
  }

  private var loadIdentity: PullRequestReviewLoadIdentity {
    PullRequestReviewLoadIdentity(
      activation: GitHubOperationsActivationID(context),
      number: activeNumber,
      sourceData: route.forgeSourceData
    )
  }

  private var pendingConfirmationTitle: String {
    pendingForgeRequest.map { GitHubOperationsStrings.confirmation(for: $0) } ?? mutations.state.pendingConfirmation.map {
      GitHubOperationsStrings.confirmation(for: $0.request)
    } ?? GitHubOperationsStrings.confirm
  }

  func load() async {
    guard let context else { return }
    pendingForgeRequest = nil
    if let sourceData = route.forgeSourceData {
      await forge.select(context: context, sourceData: sourceData, number: activeNumber)
      return
    }
    controller.activate(context)
    mutations.activate(context)
    let value = GitHubPullRequestNumberRequest(
      projectLocation: context.lease.location,
      prNumber: activeNumber
    )
    await controller.load(.ghGetPrDetails(value))
    guard !Task.isCancelled, let document = controller.documents[.ghGetPrDetails] else { return }
    // A link has no list row to supply the initial action state.
    if let summary = GitHubResultProjection.reviewSummary(document, number: activeNumber) {
      presentedState = summary.state
      presentedAsDraft = summary.isDraft
    }
    for request in [
      GitHubOperationRequest.ghGetPrFiles(value),
      .ghGetPrDiff(value),
      .ghGetPrReviewComments(value),
    ] {
      guard !Task.isCancelled else { return }
      await controller.load(request)
    }
  }
}
