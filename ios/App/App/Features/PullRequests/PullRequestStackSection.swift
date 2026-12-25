import SwiftUI

struct PullRequestStackSection: View {
  let stack: PullRequestStackInfo
  let currentPrNumber: Int64
  let supportsStacks: Bool
  let supportsStackActions: Bool
  let canMutate: Bool
  var onSelectPr: ((Int64) -> Void)? = nil
  var onLinkStack: (() -> Void)? = nil
  var onRestack: (([(number: Int64, headBranch: String, headSha: String)]) -> Void)? = nil
  var onMergeStack: (([(number: Int64, headBranch: String, headSha: String)], Int64?) -> Void)? = nil

  @State private var confirmRestack = false

  var body: some View {
    let openLayers = stack.layers.filter { $0.state == "open" || $0.state == "draft" }
    let restackPins = openLayers.compactMap { layer in
      layer.headSha.map { (number: layer.number, headBranch: layer.headBranch, headSha: $0) }
    }
    let currentIndex = stack.layers.firstIndex(where: { $0.number == currentPrNumber })
      ?? (stack.layers.count - 1)
    let lowerLayers = Array(stack.layers.prefix(currentIndex + 1))
      .filter { $0.state != "merged" }
    let mergePins = lowerLayers.compactMap { layer in
      layer.headSha.map { (number: layer.number, headBranch: layer.headBranch, headSha: $0) }
    }
    let mergeBlocker: String? = {
      if lowerLayers.contains(where: { $0.isDraft || $0.state == "draft" }) {
        return PullRequestsStrings.stackDraftBlocker
      }
      if lowerLayers.contains(where: { $0.state == "closed" }) {
        return PullRequestsStrings.stackClosedBlocker
      }
      if mergePins.count != lowerLayers.count {
        return PullRequestsStrings.stackMissingShaBlocker
      }
      return nil
    }()

    Section {
      ForEach(Array(stack.layers.enumerated()), id: \.element.id) { index, layer in
        Button {
          onSelectPr?(layer.number)
        } label: {
          HStack(spacing: 8) {
            Text("\(index + 1)/\(stack.layers.count)")
              .font(.caption2.monospacedDigit())
              .foregroundStyle(.secondary)
            Image(
              systemName: layer.isInMergeQueue && layer.state == "open" && !layer.isDraft
                ? "clock"
                : layer.state == "merged"
                  ? "arrow.triangle.merge"
                  : layer.state == "closed"
                    ? "xmark.circle"
                    : "arrow.triangle.pull"
            )
            .foregroundStyle(layerColor(layer))
            VStack(alignment: .leading, spacing: 2) {
              Text("#\(layer.number) \(layer.title)")
                .font(layer.number == currentPrNumber ? .subheadline.weight(.semibold) : .subheadline)
                .foregroundStyle(.primary)
                .lineLimit(1)
              Text("\(layer.baseBranch ?? stack.base) ← \(layer.headBranch)")
                .font(.caption2.monospaced())
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
          }
        }
        .buttonStyle(.plain)
      }

      if supportsStacks && stack.kind == "derived", let onLinkStack {
        Button(PullRequestsStrings.linkOnGitHub, systemImage: "link") {
          onLinkStack()
        }
        .disabled(!canMutate)
      }

      if supportsStackActions, !restackPins.isEmpty, restackPins.count == openLayers.count, let onRestack {
        Button(PullRequestsStrings.restack, systemImage: "arrow.triangle.2.circlepath") {
          if restackPins.count > 1 {
            confirmRestack = true
          } else {
            onRestack(restackPins)
          }
        }
        .disabled(!canMutate)
        .confirmationDialog(
          PullRequestsStrings.restackConfirmTitle(restackPins.count),
          isPresented: $confirmRestack,
          titleVisibility: .visible
        ) {
          Button(PullRequestsStrings.restack) {
            onRestack(restackPins)
          }
          Button(GitHubOperationsStrings.cancel, role: .cancel) {}
        } message: {
          Text(PullRequestsStrings.restackConfirmMessage)
        }
      }

      if supportsStackActions, let onMergeStack {
        Button(PullRequestsStrings.mergeStack, systemImage: "arrow.triangle.merge") {
          onMergeStack(mergePins, stack.number)
        }
        .disabled(!canMutate || mergeBlocker != nil || mergePins.isEmpty)
        if let mergeBlocker {
          Text(mergeBlocker)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
      }
    } header: {
      if let stackNum = stack.number, stack.kind == "native" {
        Text("\(PullRequestsStrings.stackedPullRequests) · \(PullRequestsStrings.stackNumber(stackNum))")
      } else {
        Text(PullRequestsStrings.stackedPullRequests)
      }
    }
  }

  private func layerColor(_ layer: PullRequestStackLayer) -> Color {
    if layer.isInMergeQueue && layer.state == "open" && !layer.isDraft { return .orange }
    switch layer.state {
    case "merged": return .purple
    case "closed": return .red
    case "draft": return .secondary
    default: return .green
    }
  }
}
