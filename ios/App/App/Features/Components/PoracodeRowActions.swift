import SwiftUI

extension View {
  /// Pairs touch-first long-press `.contextMenu` actions with identical
  /// VoiceOver `.accessibilityActions` so both interaction paths stay in sync.
  func poracodeRowActions<Actions: View>(
    @ViewBuilder _ actions: @escaping () -> Actions
  ) -> some View {
    contextMenu {
      actions()
    }
    .accessibilityActions {
      actions()
    }
  }
}
