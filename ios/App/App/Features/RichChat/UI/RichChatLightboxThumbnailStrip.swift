import SwiftUI
import UIKit

/// Fixed sizes of the lightbox thumbnail strip, shared with the web and Android lightboxes.
enum RichChatLightboxThumbnailMetrics {
  static let tileSide: CGFloat = 56
  static let spacing: CGFloat = 6
  static let cornerRadius: CGFloat = 8
  static let selectedBorderWidth: CGFloat = 2
  static let unselectedOpacity: Double = 0.6
  /// Space above and below the tiles.
  static let verticalPadding: CGFloat = 8
  /// Smallest space between the first or last tile and the screen edge.
  static let minimumInset: CGFloat = 12

  static var stripHeight: CGFloat { tileSide + verticalPadding * 2 }

  /// Padding before the first tile and after the last: half the strip minus half a tile, so either
  /// end tile can scroll to the exact center of the strip (as in Photos), never less than the
  /// minimum inset.
  static func endInset(stripWidth: CGFloat) -> CGFloat {
    max(minimumInset, (stripWidth - tileSide) / 2)
  }

  /// The square, in pixels, every thumbnail is rendered into: one tile at the display scale,
  /// whatever the aspect ratio of the card, so a panorama costs no more than a square image.
  static func thumbnailPixelSize(displayScale: CGFloat) -> CGSize {
    let side = (tileSide * max(displayScale, 1)).rounded()
    return CGSize(width: side, height: side)
  }

  /// Where an image of `imageSize` is drawn to fill `side` x `side` pixels: aspect-fill, centered,
  /// so the overflow on the longer axis is cropped equally on both ends.
  static func thumbnailDrawRect(imageSize: CGSize, side: CGFloat) -> CGRect {
    guard imageSize.width > 0, imageSize.height > 0 else {
      return CGRect(x: 0, y: 0, width: side, height: side)
    }
    let scale = max(side / imageSize.width, side / imageSize.height)
    let size = CGSize(width: imageSize.width * scale, height: imageSize.height * scale)
    return CGRect(x: (side - size.width) / 2, y: (side - size.height) / 2, width: size.width, height: size.height)
  }

  /// Renders `image` aspect-fill into a square tile thumbnail at `displayScale`. The bitmap is a
  /// fixed 1x square of tile pixels, so it is the only thing a tile keeps; the card it came from is
  /// released. Drawing cannot fail, so there is no fallback that would keep the full card.
  nonisolated static func renderThumbnail(_ image: UIImage, displayScale: CGFloat) -> UIImage {
    let pixelSize = thumbnailPixelSize(displayScale: displayScale)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    return UIGraphicsImageRenderer(size: pixelSize, format: format).image { context in
      context.cgContext.interpolationQuality = .high
      image.draw(in: thumbnailDrawRect(imageSize: image.size, side: pixelSize.width))
    }
  }
}

/// A horizontal strip of square thumbnails under the lightbox pager, one per image. Tapping a tile
/// selects that image; the selected tile keeps a white border and stays centered in the strip.
struct RichChatLightboxThumbnailStrip: View {
  let sources: [RichImagePresentation]
  let selectedID: String
  let controller: RichChatMediaController
  /// Changes when a page recovers from a failed card load; tiles that failed load again.
  let refreshToken: Int
  let onSelect: (Int) -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    GeometryReader { proxy in
      ScrollViewReader { scroller in
        ScrollView(.horizontal, showsIndicators: false) {
          LazyHStack(spacing: RichChatLightboxThumbnailMetrics.spacing) {
            ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
              RichChatLightboxThumbnailTile(
                source: source,
                controller: controller,
                refreshToken: refreshToken,
                position: index + 1,
                count: sources.count,
                isSelected: source.id == selectedID,
                select: { onSelect(index) }
              )
              .id(source.id)
            }
          }
          // Half-viewport ends let the first and last tiles scroll to the center like the rest.
          .padding(
            .horizontal, RichChatLightboxThumbnailMetrics.endInset(stripWidth: proxy.size.width)
          )
          .padding(.vertical, RichChatLightboxThumbnailMetrics.verticalPadding)
        }
        .accessibilityIdentifier("native-e2e.transcript-image.strip")
        .onAppear { center(selectedID, in: scroller, animated: false) }
        .onChange(of: selectedID) { _, id in
          center(id, in: scroller, animated: !reduceMotion)
        }
        .onChange(of: proxy.size.width) { _, _ in
          center(selectedID, in: scroller, animated: false)
        }
      }
    }
    .frame(height: RichChatLightboxThumbnailMetrics.stripHeight)
  }

  private func center(_ id: String, in scroller: ScrollViewProxy, animated: Bool) {
    if animated {
      withAnimation(.easeInOut(duration: 0.25)) { scroller.scrollTo(id, anchor: .center) }
    } else {
      scroller.scrollTo(id, anchor: .center)
    }
  }
}

private struct RichChatLightboxThumbnailTile: View {
  let source: RichImagePresentation
  let controller: RichChatMediaController
  let refreshToken: Int
  let position: Int
  let count: Int
  let isSelected: Bool
  let select: () -> Void

  /// `loaded` holds only the rendered square thumbnail, never the card it was drawn from.
  private enum ThumbnailPhase {
    case loading
    case loaded(UIImage)
    case failed
  }

  private struct LoadKey: Hashable {
    let sourceID: String
    let refreshToken: Int
  }

  @State private var phase: ThumbnailPhase = .loading
  @Environment(\.displayScale) private var displayScale

  var body: some View {
    let shape = RoundedRectangle(
      cornerRadius: RichChatLightboxThumbnailMetrics.cornerRadius, style: .continuous)
    Button(action: select) {
      ZStack {
        shape.fill(Color.white.opacity(0.08))
        tileContent
      }
      .frame(
        width: RichChatLightboxThumbnailMetrics.tileSide,
        height: RichChatLightboxThumbnailMetrics.tileSide
      )
      .clipShape(shape)
      .overlay {
        if isSelected {
          shape.strokeBorder(Color.white, lineWidth: RichChatLightboxThumbnailMetrics.selectedBorderWidth)
        }
      }
      .opacity(isSelected ? 1 : RichChatLightboxThumbnailMetrics.unselectedOpacity)
      .contentShape(shape)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(RichChatMessageActionStrings.imagePosition(position, of: count))
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    .accessibilityIdentifier("native-e2e.transcript-image.thumb.\(position - 1)")
    .task(id: LoadKey(sourceID: source.id, refreshToken: refreshToken)) { await loadThumbnail() }
  }

  @ViewBuilder
  private var tileContent: some View {
    switch phase {
    case .loading:
      EmptyView()
    case .loaded(let image):
      Image(uiImage: image)
        .resizable()
        .scaledToFill()
        .frame(
          width: RichChatLightboxThumbnailMetrics.tileSide,
          height: RichChatLightboxThumbnailMetrics.tileSide
        )
        .clipped()
        .accessibilityHidden(true)
    case .failed:
      Image(systemName: "photo")
        .foregroundStyle(Color.white.opacity(0.5))
        .accessibilityHidden(true)
    }
  }

  /// A tile with a thumbnail is done. An empty or failed tile asks for the card (the decoded cache
  /// first, so a page's retry that succeeded is picked up without another fetch) and renders it
  /// off the main actor; the tile shows the placeholder until the thumbnail is ready.
  @MainActor
  private func loadThumbnail() async {
    if case .loaded = phase { return }
    let loaded = await RichChatImageLoadPhase.load(source, controller: controller, variant: .card)
    // A cancelled load reports unavailable; that is not a failure to show.
    guard !Task.isCancelled else { return }
    guard let card = loaded.image else {
      phase = .failed
      return
    }
    let scale = displayScale
    let thumbnail = await Task.detached(priority: .userInitiated) {
      RichChatLightboxThumbnailMetrics.renderThumbnail(card, displayScale: scale)
    }.value
    guard !Task.isCancelled else { return }
    phase = .loaded(thumbnail)
  }
}
