import SwiftUI

/// Shared integer text-size slider with smaller/larger glyphs and a monospaced
/// numeric readout, replacing duplicated sliders in Appearance and Terminal
/// settings.
struct PoracodeTextSizeSlider: View {
  @Binding var value: Int
  let range: ClosedRange<Int>
  let accessibilityLabel: String

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: "textformat.size.smaller")
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)

      Slider(value: doubleBinding, in: doubleRange, step: 1)
        .accessibilityLabel(accessibilityLabel)

      Image(systemName: "textformat.size.larger")
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)

      Text(verbatim: String(clampedValue))
        .monospacedDigit()
        .foregroundStyle(.secondary)
        .frame(minWidth: 24, alignment: .trailing)
    }
  }

  private var clampedValue: Int {
    min(range.upperBound, max(range.lowerBound, value))
  }

  private var doubleRange: ClosedRange<Double> {
    Double(range.lowerBound)...Double(range.upperBound)
  }

  private var doubleBinding: Binding<Double> {
    Binding(
      get: { Double(clampedValue) },
      set: { value = min(range.upperBound, max(range.lowerBound, Int($0.rounded()))) }
    )
  }
}
