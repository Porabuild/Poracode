import ImageIO
import SwiftUI
import UIKit

enum RichChatImageDecoder {
  /// Decodes image bytes off the main actor. Inline cards pass `maxPixelSize`
  /// to downsample via ImageIO so large 4K images do not allocate tens of
  /// megabytes of uncompressed RGBA backing store or block scrolling.
  nonisolated static func decode(data: Data, maxPixelSize: Int?) -> UIImage? {
    if let maxPixelSize, maxPixelSize > 0,
      let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
    {
      let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: true,
        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
      ]
      if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
        return UIImage(cgImage: cgImage)
      }
    }
    return UIImage(data: data)
  }
}

extension RichImagePresentation {
  var imageLoadPlan: RichChatImageLoadPlan {
    switch self {
    case .inline(let value, let classification): .inline(source: value, classification: classification)
    case .local(let path): .local(path: path)
    case .remote(let ref): .remote(ref)
    }
  }
}

private struct RichChatImageSourcesKey: EnvironmentKey {
  static let defaultValue: @MainActor () -> [RichImagePresentation] = { [] }
}

extension EnvironmentValues {
  var richChatImageSources: @MainActor () -> [RichImagePresentation] {
    get { self[RichChatImageSourcesKey.self] }
    set { self[RichChatImageSourcesKey.self] = newValue }
  }
}

/// Bounded decoded `UIImage` cache so scrolling a SwiftUI `LazyVStack` reuses
/// decoded bitmaps immediately without `ProgressView` flicker or repeated
/// ImageIO work. Automatically evicted on iOS memory warnings.
@MainActor
final class RichChatDecodedImageCache {
  static let shared = RichChatDecodedImageCache()

  private let cache: NSCache<NSString, UIImage> = {
    let c = NSCache<NSString, UIImage>()
    c.countLimit = 64
    c.totalCostLimit = 24 * 1_024 * 1_024
    return c
  }()
  private var memoryWarningSubscription: MemoryWarningSubscription?

  private init() {
    memoryWarningSubscription = MemoryWarningSubscription { [weak self] in
      Task { @MainActor [weak self] in
        self?.clear()
      }
    }
  }

  func image(for source: RichImagePresentation, variant: RichImageVariant?) -> UIImage? {
    if let exact = cache.object(forKey: key(for: source, variant: variant)) {
      return exact
    }
    if variant != nil {
      return cache.object(forKey: key(for: source, variant: nil))
    }
    return nil
  }

  /// The image cached under exactly `variant`, never the original standing in for a missing card.
  /// A lightbox page keeps only bounded cards while it is not selected, so it must not take a full
  /// original through the fallback of `image(for:variant:)`.
  func exactImage(for source: RichImagePresentation, variant: RichImageVariant?) -> UIImage? {
    cache.object(forKey: key(for: source, variant: variant))
  }

  func store(_ image: UIImage, for source: RichImagePresentation, variant: RichImageVariant?) {
    let pixelWidth = Int(image.size.width * image.scale)
    let pixelHeight = Int(image.size.height * image.scale)
    let cost = max(1, pixelWidth * pixelHeight * 4)
    cache.setObject(image, forKey: key(for: source, variant: variant), cost: cost)
  }

  func clear() {
    cache.removeAllObjects()
  }

  private func key(for source: RichImagePresentation, variant: RichImageVariant?) -> NSString {
    "\(source.id):\(variant?.rawValue ?? "full")" as NSString
  }
}

enum RichChatImageLoadPhase {
  case loading
  case loaded(UIImage)
  case unavailable

  /// Loads `variant` of `source`. By default a cached original satisfies a card request; with
  /// `exactVariant` only the requested variant does, so a caller that must hold a bounded card never
  /// receives the original.
  @MainActor
  static func load(
    _ source: RichImagePresentation,
    controller: RichChatMediaController,
    variant: RichImageVariant? = nil,
    exactVariant: Bool = false
  ) async -> Self {
    let cache = RichChatDecodedImageCache.shared
    if let cached = exactVariant
      ? cache.exactImage(for: source, variant: variant) : cache.image(for: source, variant: variant)
    {
      return .loaded(cached)
    }
    let payload: Data?
    switch source {
    case .inline(let source, let classification):
      payload = RichChatPresentation.inlineImageData(source: source, classification: classification)
    case .local(let path):
      payload = await controller.fetchImagePayload(.local(path: path), variant: variant)?.data
    case .remote(let reference):
      payload = await controller.fetchImagePayload(.remote(reference), variant: variant)?.data
    }
    guard !Task.isCancelled, let payload else {
      return .unavailable
    }
    let maxPixelSize: Int? = variant == .card ? 1280 : nil
    let image = await Task.detached(priority: .userInitiated) {
      RichChatImageDecoder.decode(data: payload, maxPixelSize: maxPixelSize)
    }.value
    guard !Task.isCancelled, let image else {
      return .unavailable
    }
    RichChatDecodedImageCache.shared.store(image, for: source, variant: variant)
    return .loaded(image)
  }

  var image: UIImage? {
    if case .loaded(let image) = self { return image }
    return nil
  }
}

private struct RichChatOpenedImage: Identifiable {
  let source: RichImagePresentation
  let image: UIImage
  var id: String { source.id }
}

struct RichChatImageView: View {
  let source: RichImagePresentation
  let controller: RichChatMediaController

  @State private var phase: RichChatImageLoadPhase = .loading
  @State private var preview: RichChatOpenedImage?
  @State private var sharePayload: SharePayload?

  var body: some View {
    Group {
      switch phase {
      case .loading:
        ProgressView().frame(maxWidth: .infinity, minHeight: 90)
      case .loaded(let image):
        Button {
          preview = RichChatOpenedImage(source: source, image: image)
        } label: {
          Image(uiImage: image)
            .resizable()
            .scaledToFit()
            .frame(maxHeight: 360)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(RichChatStrings.conversationImage)
        .accessibilityHint(RichChatMessageActionStrings.openImagePreview)
        .contextMenu {
          Button(RichChatMessageActionStrings.copyImage, systemImage: "doc.on.doc") {
            UIPasteboard.general.image = image
            UINotificationFeedbackGenerator().notificationOccurred(.success)
          }
          Button(RichChatMessageActionStrings.shareImage, systemImage: "square.and.arrow.up") {
            sharePayload = SharePayload(image: image)
          }
        }
      case .unavailable:
        Label(RichChatStrings.imageUnavailable, systemImage: "photo.badge.exclamationmark")
          .font(.footnote)
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, minHeight: 80)
      }
    }
    .clipShape(PoracodeShapes.content)
    .task(id: source.id) {
      if let cached = RichChatDecodedImageCache.shared.image(for: source, variant: .card) {
        phase = .loaded(cached)
        return
      }
      phase = .loading
      let resolved = await RichChatImageLoadPhase.load(
        source,
        controller: controller,
        variant: .card
      )
      if !Task.isCancelled { phase = resolved }
    }
    .fullScreenCover(item: $preview) { preview in
      RichChatImagePreview(opened: preview, controller: controller)
        .modifier(PoracodeRetainNavigationWhilePresented())
    }
    .sheet(item: $sharePayload) { payload in
      RichChatImageShareSheet(image: payload.image)
        .modifier(PoracodeRetainNavigationWhilePresented())
    }
  }
}

private struct SharePayload: Identifiable {
  let id = UUID()
  let image: UIImage
}

private struct RichChatImagePreview: View {
  let opened: RichChatOpenedImage
  let controller: RichChatMediaController

  @Environment(\.dismiss) private var dismiss
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.richChatImageSources) private var imageSources
  @State private var selected: RichImagePresentation
  @State private var originals: [String: UIImage] = [:]
  @State private var sharePayload: SharePayload?
  /// Bumped when a page's card loads after having failed, so strip tiles that failed try again.
  @State private var stripRefreshToken = 0
  /// Swipe-down-to-close: the image's vertical offset (already through the upward resistance), the
  /// measured preview height, whether a drag is in progress, and whether the close has committed.
  @State private var dismissOffset: CGFloat = 0
  @State private var previewHeight: CGFloat = 0
  @State private var isDismissDragging = false
  @State private var isClosing = false

  init(opened: RichChatOpenedImage, controller: RichChatMediaController) {
    self.opened = opened
    self.controller = controller
    _selected = State(initialValue: opened.source)
  }

  var body: some View {
    let sources = pagerSources(imageSources())
    let position = sources.firstIndex { $0.id == selected.id } ?? 0
    let selectedOriginal = originals[selected.id]
    let visuals = RichChatLightboxDismissMetrics.visuals(
      progress: RichChatLightboxDismissMetrics.progress(offset: dismissOffset, height: previewHeight))
    let chrome = RichChatLightboxChrome(opacity: visuals.chromeOpacity, isInteractive: !isDismissDragging)
    NavigationStack {
      VStack(spacing: 0) {
        pager(sources, position: position)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .scaleEffect(visuals.scale)
          .offset(y: dismissOffset)
          .environment(\.richChatLightboxChrome, chrome)
        // Thumbnails sit under the pager, above the compact paging bar; the pager shrinks to make room.
        if sources.count > 1 {
          RichChatLightboxThumbnailStrip(
            sources: sources,
            selectedID: selected.id,
            controller: controller,
            refreshToken: stripRefreshToken,
            onSelect: { index in select(index, in: sources) }
          )
          .lightboxChrome(chrome)
        }
      }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // The black canvas is drawn here, not by the cover, so dragging down fades it and shows the
        // chat behind.
        .poracodeThemeBackground(Color.black.opacity(isClosing ? 0 : visuals.backdropOpacity))
        .background(RichChatLightboxBarFader(chrome: chrome))
        .ignoresSafeArea(edges: sources.count > 1 ? [] : .bottom)
        .navigationTitle(RichChatMessageActionStrings.imagePreview)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarLeading) {
            Button(RichChatMessageActionStrings.closeImagePreview, systemImage: "xmark") {
              dismiss()
            }
            .lightboxChromeTouches(chrome)
          }
          ToolbarItemGroup(placement: .topBarTrailing) {
            // Copy and Share act on the original only; the low-resolution card is never exported.
            Button(RichChatMessageActionStrings.copyImage, systemImage: "doc.on.doc") {
              guard let image = selectedOriginal else { return }
              UIPasteboard.general.image = image
              UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
            .lightboxToolbarEnabled(selectedOriginal != nil)
            .lightboxChromeTouches(chrome)
            Button(RichChatMessageActionStrings.shareImage, systemImage: "square.and.arrow.up") {
              guard let image = selectedOriginal else { return }
              sharePayload = SharePayload(image: image)
            }
            .lightboxToolbarEnabled(selectedOriginal != nil)
            .lightboxChromeTouches(chrome)
          }
          if sources.count > 1 {
            if horizontalSizeClass == .regular {
              ToolbarItemGroup(placement: .topBarTrailing) {
                pagingControls(sources, position: position, chrome: chrome)
              }
            } else {
              ToolbarItemGroup(placement: .bottomBar) {
                pagingControls(sources, position: position, chrome: chrome)
              }
            }
          }
        }
        .sheet(item: $sharePayload) { payload in
          RichChatImageShareSheet(image: payload.image)
        }
    }
    // The lightbox is an always-dark surface (black canvas): resolve its toolbar, glass, and
    // paging capsule in dark appearance whatever the system setting, like onboarding does.
    .foregroundStyle(.white, .white.opacity(0.7))
    .environment(\.colorScheme, .dark)
    .preferredColorScheme(.dark)
    // Clear, so the chat shows through while the black canvas fades during a swipe down.
    .presentationBackground(.clear)
    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { previewHeight = $0 }
    // VoiceOver's two-finger Z closes the preview like the close button.
    .accessibilityAction(.escape) { dismiss() }
  }

  /// The gallery in transcript order, plus the opened or selected image when the transcript no
  /// longer lists it, so the pager never reshuffles pages under a swipe.
  private func pagerSources(_ gallery: [RichImagePresentation]) -> [RichImagePresentation] {
    var extras: [RichImagePresentation] = []
    for candidate in [opened.source, selected]
    where !gallery.contains(where: { $0.id == candidate.id })
      && !extras.contains(where: { $0.id == candidate.id })
    {
      extras.append(candidate)
    }
    return RichChatLightboxNavigation.chronologicalPages(newestFirst: gallery, extras: extras)
  }

  private func pager(_ sources: [RichImagePresentation], position: Int) -> some View {
    let selection = Binding<String>(
      get: { selected.id },
      set: { id in
        if let source = sources.first(where: { $0.id == id }) { selected = source }
      }
    )
    return TabView(selection: selection) {
      ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
        RichChatLightboxPage(
          source: source,
          initialImage: initialImage(for: source),
          controller: controller,
          isSelected: index == position,
          load: RichChatLightboxNavigation.load(pageIndex: index, selectedIndex: position),
          onOriginalReady: { id, image in
            // A page that finishes after the selection moved on must not bring its original back.
            originals = RichChatLightboxNavigation.retainingSelected(
              originals.merging([id: image]) { _, new in new }, selectedID: selected.id)
          },
          onCardRecovered: { stripRefreshToken += 1 },
          onDismissDrag: { translation in dismissDragChanged(translation) },
          onDismissDragEnd: { translation, velocity in
            dismissDragEnded(translation: translation, velocity: velocity)
          }
        )
        .tag(source.id)
      }
    }
    .tabViewStyle(.page(indexDisplayMode: .never))
    .onChange(of: selected.id) { _, selectedID in
      // Only the selected page holds an original, so keep only its copy for Copy and Share. A page
      // that is selected again loads its original again; the decoded cache may still serve it.
      originals = RichChatLightboxNavigation.retainingSelected(originals, selectedID: selectedID)
    }
  }

  /// The opened page starts from the image already decoded by the transcript card; others from the
  /// cached card when there is one (never a cached original, which a neighbor must not hold),
  /// otherwise they show a spinner until their card or original arrives.
  private func initialImage(for source: RichImagePresentation) -> UIImage? {
    if source.id == opened.id { return opened.image }
    return RichChatDecodedImageCache.shared.exactImage(for: source, variant: .card)
  }

  @ViewBuilder
  private func pagingControls(
    _ sources: [RichImagePresentation], position: Int, chrome: RichChatLightboxChrome
  ) -> some View {
    Button(RichChatMessageActionStrings.previousImage, systemImage: "chevron.backward") {
      move(-1, in: sources, from: position)
    }
    .keyboardShortcut(.leftArrow, modifiers: [])
    .lightboxToolbarEnabled(
      RichChatLightboxNavigation.canMove(from: position, offset: -1, count: sources.count))
    .lightboxChromeTouches(chrome)
    Text("\((position + 1).formatted()) / \(sources.count.formatted())")
      .font(.footnote.monospacedDigit())
      .accessibilityLabel(RichChatMessageActionStrings.imagePosition(position + 1, of: sources.count))
      .accessibilityIdentifier("native-e2e.transcript-image.position")
      .lightboxChromeTouches(chrome)
    Button(RichChatMessageActionStrings.nextImage, systemImage: "chevron.forward") {
      move(1, in: sources, from: position)
    }
    .keyboardShortcut(.rightArrow, modifiers: [])
    .lightboxToolbarEnabled(
      RichChatLightboxNavigation.canMove(from: position, offset: 1, count: sources.count))
    .lightboxChromeTouches(chrome)
  }

  /// The image follows the finger; the backdrop, scale and chrome follow the offset.
  private func dismissDragChanged(_ translation: CGFloat) {
    guard !isClosing else { return }
    isDismissDragging = true
    dismissOffset = RichChatLightboxDismissMetrics.offset(rawTranslation: translation)
  }

  /// Letting go closes the preview when the drag went far enough or was a fast downward flick, and
  /// otherwise settles the image back. A cancelled drag arrives as `(0, 0)` and always settles back.
  private func dismissDragEnded(translation: CGFloat, velocity: CGFloat) {
    guard !isClosing else { return }
    let offset = RichChatLightboxDismissMetrics.offset(rawTranslation: translation)
    if RichChatLightboxDismissMetrics.shouldCommit(
      offset: offset, velocity: velocity, height: previewHeight)
    {
      commitDismiss(from: offset)
    } else {
      snapBack()
    }
  }

  private func snapBack() {
    let curve = RichChatLightboxDismissMetrics.snapBackCurve
    withAnimation(
      reduceMotion
        ? nil
        : .timingCurve(
          curve.c0x, curve.c0y, curve.c1x, curve.c1y,
          duration: RichChatLightboxDismissMetrics.snapBackDuration)
    ) {
      dismissOffset = 0
      isDismissDragging = false
    }
  }

  /// Slides the image off the bottom while the canvas fades, then closes the cover without its own
  /// slide so the two animations never stack. With Reduce Motion the preview closes at once.
  private func commitDismiss(from offset: CGFloat) {
    dismissOffset = offset
    guard !reduceMotion else {
      isClosing = true
      dismissWithoutCoverAnimation()
      return
    }
    let curve = RichChatLightboxDismissMetrics.closeCurve
    withAnimation(
      .timingCurve(
        curve.c0x, curve.c0y, curve.c1x, curve.c1y,
        duration: RichChatLightboxDismissMetrics.closeDuration)
    ) {
      isClosing = true
      dismissOffset = max(previewHeight, offset)
    } completion: {
      dismissWithoutCoverAnimation()
    }
  }

  private func dismissWithoutCoverAnimation() {
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { dismiss() }
  }

  /// A thumbnail tap selects its page, without animation when the user asked for reduced motion.
  private func select(_ index: Int, in sources: [RichImagePresentation]) {
    guard sources.indices.contains(index), sources[index].id != selected.id else { return }
    withAnimation(reduceMotion ? nil : .default) { selected = sources[index] }
  }

  private func move(_ offset: Int, in sources: [RichImagePresentation], from position: Int) {
    let target = RichChatLightboxNavigation.target(from: position, offset: offset, count: sources.count)
    guard target != position else { return }
    withAnimation { selected = sources[target] }
  }
}

extension View {
  /// Fades lightbox chrome with the swipe-down-to-close drag and keeps it from taking touches until
  /// the drag is over.
  fileprivate func lightboxChrome(_ chrome: RichChatLightboxChrome) -> some View {
    opacity(chrome.opacity).allowsHitTesting(chrome.isInteractive)
  }

  /// Keeps a toolbar item from taking touches during the swipe-down-to-close drag. The bars
  /// themselves fade through `RichChatLightboxBarFader`: SwiftUI opacity does not reach system
  /// toolbar buttons or the title.
  fileprivate func lightboxChromeTouches(_ chrome: RichChatLightboxChrome) -> some View {
    allowsHitTesting(chrome.isInteractive)
  }

  /// Enables or disables a lightbox toolbar button and dims it to match. The lightbox forces white
  /// toolbar foregrounds, which override SwiftUI's own disabled dimming, so one condition drives both.
  fileprivate func lightboxToolbarEnabled(_ isEnabled: Bool) -> some View {
    disabled(!isEnabled)
      .foregroundStyle(isEnabled ? Color.white : Color.white.opacity(0.35))
  }
}

private struct RichChatImageShareSheet: UIViewControllerRepresentable {
  let image: UIImage

  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: [image], applicationActivities: nil)
  }

  func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
