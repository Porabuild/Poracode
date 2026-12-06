import SwiftUI
import UIKit

/// One page of the image lightbox pager. It owns the load state of its image and its own zoom view,
/// so the pager can show neighbouring pages while the selected page stays interactive.
///
/// A page starts from whatever image is already decoded (the opener image or the cached card). A
/// selected page that has nothing to show loads its bounded card and its original together, so a
/// slow or failing original never leaves it blank; the original replaces the card without disturbing
/// an in-progress zoom. Every other page loads only the card. Leaving the selection cancels an
/// in-flight original and releases the one the page holds, because decoded originals are unbounded in
/// size: the page demotes to its card and loads the original again when it is selected again.
struct RichChatLightboxPage: View {
  let source: RichImagePresentation
  let controller: RichChatMediaController
  let isSelected: Bool
  let load: RichChatLightboxPageLoad
  let onOriginalReady: @MainActor (String, UIImage) -> Void
  /// Called when this page's card loads after an earlier card load failed, so a retry that worked can
  /// refresh the thumbnail strip tile that failed with it.
  let onCardRecovered: @MainActor () -> Void
  /// The swipe-down-to-close drag on this page's image; see `RichChatZoomableImageView`.
  let onDismissDrag: @MainActor (CGFloat) -> Void
  let onDismissDragEnd: @MainActor (CGFloat, CGFloat) -> Void

  @Environment(\.richChatLightboxChrome) private var chrome
  @State private var images: RichChatLightboxPageImages<UIImage>
  @State private var retryCount = 0

  init(
    source: RichImagePresentation,
    initialImage: UIImage?,
    controller: RichChatMediaController,
    isSelected: Bool,
    load: RichChatLightboxPageLoad,
    onOriginalReady: @escaping @MainActor (String, UIImage) -> Void,
    onCardRecovered: @escaping @MainActor () -> Void,
    onDismissDrag: @escaping @MainActor (CGFloat) -> Void,
    onDismissDragEnd: @escaping @MainActor (CGFloat, CGFloat) -> Void
  ) {
    self.source = source
    self.controller = controller
    self.isSelected = isSelected
    self.load = load
    self.onOriginalReady = onOriginalReady
    self.onCardRecovered = onCardRecovered
    self.onDismissDrag = onDismissDrag
    self.onDismissDragEnd = onDismissDragEnd
    _images = State(initialValue: RichChatLightboxPageImages(card: initialImage))
  }

  private struct LoadKey: Hashable {
    let load: RichChatLightboxPageLoad
    let retryCount: Int
  }

  var body: some View {
    ZStack(alignment: .bottom) {
      content
      if images.showsFallbackNotice {
        RichChatLightboxFallbackNotice(retry: retry)
          .padding(.bottom, 24)
          .opacity(chrome.opacity)
          .allowsHitTesting(chrome.isInteractive)
          .transition(.opacity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .accessibilityHidden(!isSelected)
    .onChange(of: isSelected) { _, selected in
      guard !selected else { return }
      // Only a cached card may fill the card slot: the exact lookup never hands back the original,
      // which would keep a full-size image on a page that is no longer selected.
      images.demote(
        cachedCard: images.card == nil
          ? RichChatDecodedImageCache.shared.exactImage(for: source, variant: .card) : nil)
    }
    .task(id: LoadKey(load: load, retryCount: retryCount)) {
      switch load {
      case .original: await loadSelected()
      case .card: await loadCard()
      }
    }
  }

  @ViewBuilder
  private var content: some View {
    if let image = images.shown {
      RichChatZoomableImageView(
        image: image, isSelected: isSelected,
        onDismissDrag: onDismissDrag, onDismissDragEnd: onDismissDragEnd)
    } else if images.isUnavailable {
      // Without a zoom view, the state is hosted so a vertical drag still closes the preview.
      dismissHost {
        VStack(spacing: 12) {
          Label(RichChatStrings.imageUnavailable, systemImage: "photo.badge.exclamationmark")
            .foregroundStyle(.white)
            .accessibilityIdentifier("native-e2e.transcript-image.unavailable")
          Button(RichChatStrings.retry, action: retry)
            .poracodeGlassButtonStyle(tint: .white)
            .accessibilityIdentifier("native-e2e.transcript-image.retry")
        }
        .padding(.horizontal, 24)
      }
    } else {
      dismissHost { ProgressView().tint(.white) }
    }
  }

  private func dismissHost<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
    RichChatLightboxDismissHost(
      isSelected: isSelected, onDismissDrag: onDismissDrag, onDismissDragEnd: onDismissDragEnd
    ) {
      content().frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private func retry() {
    retryCount += 1
  }

  /// Loads the bounded card for a page that is not selected, unless the page already shows an image
  /// (the opener image or a cached card). A card that fails leaves the unavailable state with Retry,
  /// which runs this load again.
  @MainActor
  private func loadCard() async {
    guard images.shown == nil else { return }
    images.beginCardLoad()
    await resolveCard()
  }

  /// The selected page's loads. With no image yet, the card and the original load concurrently and
  /// each lands as it finishes; with a card already shown, only the original loads.
  @MainActor
  private func loadSelected() async {
    images.beginSelectedLoad()
    async let card: Void = loadCardIfMissing()
    async let original: Void = resolveOriginal()
    await card
    await original
  }

  @MainActor
  private func loadCardIfMissing() async {
    guard images.card == nil else { return }
    await resolveCard()
  }

  @MainActor
  private func resolveCard() async {
    // The card slot holds a bounded card only, so a cached original must not stand in for it.
    let phase = await RichChatImageLoadPhase.load(
      source, controller: controller, variant: RichChatLightboxPageLoad.card.variant,
      exactVariant: true)
    // A cancelled load reports unavailable; that is not a failure to record.
    guard !Task.isCancelled else { return }
    if images.cardResolved(phase.image) { onCardRecovered() }
  }

  @MainActor
  private func resolveOriginal() async {
    let phase = await RichChatImageLoadPhase.load(
      source, controller: controller, variant: RichChatLightboxPageLoad.original.variant)
    guard !Task.isCancelled else { return }
    images.originalResolved(phase.image)
    if let original = phase.image { onOriginalReady(source.id, original) }
  }
}

/// Small capsule shown over the card when the original could not be loaded.
private struct RichChatLightboxFallbackNotice: View {
  let retry: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      Text(RichChatMessageActionStrings.fullResolutionUnavailable)
        .font(.footnote)
        .foregroundStyle(.white)
        .accessibilityIdentifier("native-e2e.transcript-image.original-unavailable")
      Button(RichChatStrings.retry, action: retry)
        .font(.footnote.weight(.semibold))
        .buttonStyle(.plain)
        .foregroundStyle(.white)
        .accessibilityIdentifier("native-e2e.transcript-image.original-retry")
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 8)
    .background(.ultraThinMaterial, in: Capsule())
  }
}
