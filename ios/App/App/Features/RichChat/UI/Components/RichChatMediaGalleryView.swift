import SwiftUI

enum RichChatMediaGalleryLayout {
  static func chronological<ImageItem, VideoItem>(
    newestFirstImages: [ImageItem],
    newestFirstVideos: [VideoItem]
  ) -> (videos: [VideoItem], images: [ImageItem]) {
    (Array(newestFirstVideos.reversed()), Array(newestFirstImages.reversed()))
  }

  /// iOS 17 fallback before `.defaultScrollAnchor(_:for:)` existed: anchor to the
  /// trailing end only once the 2-row 144pt grid overflows a compact sheet,
  /// leaving sparse galleries (4 tiles / 2 columns or fewer) left-aligned.
  static func legacyScrollAnchor(totalCount: Int) -> UnitPoint {
    totalCount > 4 ? .trailing : .leading
  }

  static func isPinnedToTrailingEdge(
    contentOffsetX: CGFloat,
    contentWidth: CGFloat,
    containerWidth: CGFloat,
    leadingInset: CGFloat = 0,
    trailingInset: CGFloat = 0,
    threshold: CGFloat = 4
  ) -> Bool? {
    guard containerWidth > 0 else { return nil }
    let totalWidth = contentWidth + leadingInset + trailingInset
    let maxOffset = max(0, totalWidth - containerWidth)
    let currentOffset = contentOffsetX + leadingInset
    return maxOffset - currentOffset <= threshold
  }

  static func sizeChangesAnchor(isPinnedToEnd: Bool) -> UnitPoint {
    isPinnedToEnd ? .trailing : .leading
  }
}

/// Media from the loaded thread history, using the same authenticated loader as
/// the transcript. Laid out chronologically (earliest on the left, latest on the
/// right, matching the lightbox) and anchored to the trailing/newest edge. Lazy
/// thumbnails avoid fetching off-screen media.
struct RichChatMediaGallery: View {
  let images: [RichImagePresentation]
  var videos: [RichVideoPresentation] = []
  let controller: RichChatMediaController
  var projectLocation: ProjectLocation? = nil
  var embedded = false

  @State private var isPinnedToEnd = true

  var body: some View {
    let ordered = RichChatMediaGalleryLayout.chronological(
      newestFirstImages: images,
      newestFirstVideos: videos
    )
    VStack(alignment: .leading, spacing: 8) {
      if !embedded {
        HStack {
          Label(RichChatStrings.media, systemImage: "photo.on.rectangle")
            .poracodeChatText(.metadata, weight: .semibold)
          Spacer(minLength: 4)
          Text((ordered.images.count + ordered.videos.count).formatted())
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
        }
      }
      mediaScrollView(ordered)
        .scrollIndicators(.hidden)
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .poracodeContentCardBackground(enabled: !embedded)
  }

  @ViewBuilder
  private func mediaScrollView(
    _ ordered: (videos: [RichVideoPresentation], images: [RichImagePresentation])
  ) -> some View {
    let strip = ScrollView(.horizontal) {
      LazyHGrid(rows: [GridItem(.fixed(96)), GridItem(.fixed(96))], spacing: 8) {
        ForEach(ordered.videos) { video in
          RichChatVideoView(video: video, controller: controller, projectLocation: projectLocation)
            .frame(width: 144, height: 96)
        }
        ForEach(ordered.images) { image in
          RichChatImageView(source: image, controller: controller)
            .frame(width: 144, height: 96)
            .clipped()
        }
      }
    }
    if #available(iOS 18.0, *) {
      strip
        .defaultScrollAnchor(.trailing, for: .initialOffset)
        .defaultScrollAnchor(.leading, for: .alignment)
        .defaultScrollAnchor(
          RichChatMediaGalleryLayout.sizeChangesAnchor(isPinnedToEnd: isPinnedToEnd),
          for: .sizeChanges
        )
        .onScrollGeometryChange(for: Bool?.self) { geometry in
          RichChatMediaGalleryLayout.isPinnedToTrailingEdge(
            contentOffsetX: geometry.contentOffset.x,
            contentWidth: geometry.contentSize.width,
            containerWidth: geometry.containerSize.width,
            leadingInset: geometry.contentInsets.leading,
            trailingInset: geometry.contentInsets.trailing
          )
        } action: { _, pinned in
          if let pinned { isPinnedToEnd = pinned }
        }
    } else {
      strip.defaultScrollAnchor(
        RichChatMediaGalleryLayout.legacyScrollAnchor(
          totalCount: ordered.images.count + ordered.videos.count
        )
      )
    }
  }
}
