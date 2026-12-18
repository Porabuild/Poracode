import SwiftUI

/// Standard dismissible `NavigationStack` sheet container with neutral Done/Close
/// toolbar chrome, neutral root tint (preventing system blue leaks inside modal
/// sheets), adaptive form/page sizing, and optional themed grouped-list styling.
struct PoracodeDismissibleSheet<Content: View>: View {
  enum Presentation {
    case form
    case page
    case none
  }

  @Environment(\.dismiss) private var dismiss

  private let title: String?
  private let dismissTitle: String
  private let dismissSystemImage: String?
  private let dismissAccessibilityIdentifier: String?
  private let presentation: Presentation
  private let usesGroupedListTheme: Bool
  private let onDismiss: (() -> Void)?
  private let content: Content

  init(
    title: String? = nil,
    dismissTitle: String = StateViewStrings.done,
    dismissSystemImage: String? = nil,
    dismissAccessibilityIdentifier: String? = nil,
    presentation: Presentation = .form,
    usesGroupedListTheme: Bool = false,
    onDismiss: (() -> Void)? = nil,
    @ViewBuilder content: () -> Content
  ) {
    self.title = title
    self.dismissTitle = dismissTitle
    self.dismissSystemImage = dismissSystemImage
    self.dismissAccessibilityIdentifier = dismissAccessibilityIdentifier
    self.presentation = presentation
    self.usesGroupedListTheme = usesGroupedListTheme
    self.onDismiss = onDismiss
    self.content = content()
  }

  var body: some View {
    sized(
      NavigationStack {
        themedContent
          .toolbar {
            ToolbarItem(placement: .cancellationAction) {
              dismissButton
            }
          }
      }
      .tint(Color.primary)
    )
  }

  @ViewBuilder
  private var themedContent: some View {
    if let title {
      styledContent
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
    } else {
      styledContent
    }
  }

  @ViewBuilder
  private var styledContent: some View {
    if usesGroupedListTheme {
      content.poracodeGroupedListTheme()
    } else {
      content
    }
  }

  private var resolvedDismissSystemImage: String {
    dismissSystemImage ?? (dismissTitle == StateViewStrings.done ? "checkmark" : "xmark")
  }

  @ViewBuilder
  private var dismissButton: some View {
    let button = PoracodeToolbarIconButton(
      title: dismissTitle,
      systemImage: resolvedDismissSystemImage,
      color: .primary,
      action: performDismiss
    )
    if let dismissAccessibilityIdentifier {
      button.accessibilityIdentifier(dismissAccessibilityIdentifier)
    } else {
      button
    }
  }

  @ViewBuilder
  private func sized<V: View>(_ view: V) -> some View {
    switch presentation {
    case .form:
      view.poracodeFormSheetSizing()
    case .page:
      view.poracodePageSheetSizing()
    case .none:
      view
    }
  }

  private func performDismiss() {
    if let onDismiss {
      onDismiss()
    } else {
      dismiss()
    }
  }
}
