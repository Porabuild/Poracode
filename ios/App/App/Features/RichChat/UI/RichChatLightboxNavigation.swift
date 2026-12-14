import Foundation

/// Pure selection rules for the image lightbox pager.
enum RichChatLightboxNavigation {
  /// Index reached by moving `offset` pages from `index`. Paging stops at the first and last page
  /// instead of wrapping, so the result is always inside `0..<count` (or 0 for an empty gallery).
  static func target(from index: Int, offset: Int, count: Int) -> Int {
    guard count > 0 else { return 0 }
    return min(max(index + offset, 0), count - 1)
  }

  /// Pager order for a thread gallery that is collected newest first: the earliest image on the
  /// left and the latest on the right, so Previous (and the left arrow) steps back in time, as on
  /// the web and Android. Opened images missing from the gallery lead, as on Android.
  static func chronologicalPages<Source>(newestFirst gallery: [Source], extras: [Source]) -> [Source] {
    extras + gallery.reversed()
  }

  /// Whether moving `offset` pages from `index` lands on a different page.
  static func canMove(from index: Int, offset: Int, count: Int) -> Bool {
    target(from: index, offset: offset, count: count) != index
  }

  /// What a page loads. Decoded originals are unbounded in size, so only the selected page loads
  /// one; every other page loads the bounded card, which a swipe reveals before the original lands.
  static func load(pageIndex: Int, selectedIndex: Int) -> RichChatLightboxPageLoad {
    pageIndex == selectedIndex ? .original : .card
  }

  /// Decoded originals are unbounded in size, so the pager keeps only the selected page's original
  /// for Copy and Share. Every other entry is dropped whenever the selection changes.
  static func retainingSelected<Image>(
    _ originals: [String: Image], selectedID: String
  ) -> [String: Image] {
    originals.filter { $0.key == selectedID }
  }
}

/// The image a lightbox page asks the loader for.
enum RichChatLightboxPageLoad: Hashable {
  case original
  case card

  /// The loader variant for this load; `nil` requests the original.
  var variant: RichImageVariant? {
    switch self {
    case .original: nil
    case .card: .card
    }
  }
}


/// The images one lightbox page holds, and which of them it shows.
///
/// A selected page with nothing to show loads its bounded card and its original at the same time, in
/// whichever order they finish. The original always wins; the card is shown only until it arrives
/// and stays as the fallback when the original fails. A page that leaves the selection releases the
/// original and demotes to the card. Generic over the image type so the rules are testable without
/// decoding anything.
struct RichChatLightboxPageImages<Image> {
  private(set) var card: Image?
  private(set) var original: Image?
  private(set) var originalFailed = false
  /// Whether the card load has finished, whatever its outcome. A page whose original failed keeps
  /// waiting for a card that is still on its way before it gives up.
  private var cardSettled: Bool
  /// Whether an original load is in flight. Only a selected page loads one, so a card that fails on
  /// any other page leaves nothing to wait for.
  private var originalPending = false
  /// Whether the last card load failed and no card has arrived since.
  private var cardFailed = false

  init(card: Image?) {
    self.card = card
    cardSettled = card != nil
  }

  /// What the page shows: the original when it is there, else the card.
  var shown: Image? { original ?? card }

  /// Whether the page holds a full-resolution original.
  var hasOriginal: Bool { original != nil }

  /// The original failed and the card stands in for it: show the failure over the card.
  var showsFallbackNotice: Bool { originalFailed && original == nil && card != nil }

  /// Nothing is shown and nothing is left to wait for: the card load has finished without an image
  /// and no original is on its way. A neighbor page whose card failed lands here too.
  var isUnavailable: Bool { shown == nil && cardSettled && !originalPending }

  /// A selected page starts (or retries) its loads. The card is loaded again only when it is missing.
  mutating func beginSelectedLoad() {
    originalFailed = false
    originalPending = true
    if card == nil { cardSettled = false }
  }

  /// A page that is not selected starts (or retries) its card load.
  mutating func beginCardLoad() {
    if card == nil { cardSettled = false }
  }

  /// The card load finished; `nil` is a failure. A card never replaces a shown original. Returns
  /// whether a card arrived after an earlier card load had failed, which means a retry worked.
  @discardableResult
  mutating func cardResolved(_ image: Image?) -> Bool {
    cardSettled = true
    guard let image else {
      cardFailed = true
      return false
    }
    card = image
    let recovered = cardFailed
    cardFailed = false
    return recovered
  }

  /// The original load finished; `nil` is a failure.
  mutating func originalResolved(_ image: Image?) {
    originalPending = false
    if let image {
      original = image
      originalFailed = false
    } else {
      originalFailed = true
    }
  }

  /// The page left the selection: drop its original and show the card. `cachedCard` fills in a card
  /// the page never received, so the demotion does not flash a spinner. It must be a card from an
  /// exact card-variant lookup: a page whose card failed never takes its original in the card's place,
  /// so it stays unavailable, with Retry, instead of holding a full-size image off screen.
  mutating func demote(cachedCard: Image?) {
    original = nil
    originalFailed = false
    originalPending = false
    if card == nil, let cachedCard {
      card = cachedCard
      cardSettled = true
    }
  }
}
