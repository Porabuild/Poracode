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
