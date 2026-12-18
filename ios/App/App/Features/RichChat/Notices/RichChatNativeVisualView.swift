import SwiftUI

struct RichChatNativeVisualView: View {
  let document: NativeVisualDocument
  let rawLanguage: String
  let rawSource: String
  @Environment(\.poracodePalette) private var palette
  @State private var inputValues: [String: Double]
  @State private var checkedState: [String: Bool] = [:]
  @State private var selectedTabId: String?
  @State private var showSource = false

  init(document: NativeVisualDocument, rawLanguage: String, rawSource: String) {
    self.document = document
    self.rawLanguage = rawLanguage
    self.rawSource = rawSource
    var initial: [String: Double] = [:]
    for input in document.inputs {
      initial[input.id] = min(max(input.defaultValue, input.min), input.max)
    }
    _inputValues = State(initialValue: initial)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        if !document.title.isEmpty {
          Text(document.title).font(.headline)
        }
        Spacer()
        Button {
          showSource.toggle()
        } label: {
          Text(showSource ? RichChatMessageActionStrings.visualMode : RichChatMessageActionStrings.jsonMode)
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
      if let description = document.description, !description.isEmpty {
        Text(description).font(.footnote).foregroundStyle(.secondary)
      }
      if showSource {
        RichChatMarkdownCodeBlock(language: rawLanguage, source: rawSource)
      } else {
        ForEach(document.inputs) { input in
          VStack(alignment: .leading, spacing: 2) {
            HStack {
              Text(input.label).font(.caption).foregroundStyle(.secondary)
              Spacer()
              Text(String(format: "%g", inputValues[input.id] ?? input.defaultValue))
                .font(.caption.monospacedDigit().weight(.medium))
            }
            Slider(
              value: Binding(
                get: { inputValues[input.id] ?? input.defaultValue },
                set: { inputValues[input.id] = $0 }
              ),
              in: input.min...input.max,
              step: input.step
            )
            .tint(.primary)
          }
        }
        ForEach(Array(document.blocks.enumerated()), id: \.offset) { _, block in
          renderBlock(block)
        }
      }
    }
    .padding(12)
    .poracodeContentCardBackground()
  }

  @ViewBuilder
  private func renderBlock(_ block: NativeVisualDocument.Block) -> some View {
    switch block {
    case .outputs(let title, let items):
      VStack(alignment: .leading, spacing: 6) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 8)], spacing: 8) {
          ForEach(Array(items.enumerated()), id: \.offset) { _, item in
            let val = item.value.evaluate(inputs: inputValues)
            let formatted = item.format?.format(val) ?? String(format: "%g", val)
            VStack(alignment: .leading, spacing: 2) {
              Text(item.label).font(.caption).foregroundStyle(.secondary)
              Text(formatted).font(.headline.monospacedDigit())
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(8)
            .background(palette.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          }
        }
      }
    case .table(let title, let columns, let rows):
      VStack(alignment: .leading, spacing: 6) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        ScrollView(.horizontal, showsIndicators: false) {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
              ForEach(Array(columns.enumerated()), id: \.offset) { _, col in
                Text(col.0).font(.caption.weight(.semibold)).frame(minWidth: 80, alignment: .leading)
              }
            }
            Divider()
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
              HStack(spacing: 12) {
                ForEach(Array(columns.enumerated()), id: \.offset) { idx, col in
                  let cellText: String = {
                    guard idx < row.count else { return "" }
                    switch row[idx] {
                    case .text(let s): return s
                    case .formula(let f):
                      let v = f.evaluate(inputs: inputValues)
                      return col.1?.format(v) ?? String(format: "%g", v)
                    }
                  }()
                  Text(cellText).font(.caption.monospacedDigit()).frame(minWidth: 80, alignment: .leading)
                }
              }
            }
          }
        }
      }
    case .chart(_, let title, let labels, let series, let format):
      VStack(alignment: .leading, spacing: 6) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        let allVals = series.flatMap { $0.values.map { abs($0.evaluate(inputs: inputValues)) } }
        let maxVal = max(allVals.max() ?? 1, 0.0001)
        ForEach(Array(series.enumerated()), id: \.offset) { _, s in
          Text(s.label).font(.caption.weight(.medium)).foregroundStyle(.secondary)
          ForEach(Array(s.values.enumerated()), id: \.offset) { idx, formula in
            let v = formula.evaluate(inputs: inputValues)
            let ratio = max(0, min(1, abs(v) / maxVal))
            let label = idx < labels.count ? labels[idx] : "#\(idx + 1)"
            VStack(alignment: .leading, spacing: 2) {
              HStack {
                Text(label).font(.caption2)
                Spacer()
                Text(format?.format(v) ?? String(format: "%g", v)).font(.caption2.monospacedDigit())
              }
              GeometryReader { geo in
                RoundedRectangle(cornerRadius: 3)
                  .fill(Color.primary.opacity(0.85))
                  .frame(width: max(4, geo.size.width * ratio), height: 8)
              }
              .frame(height: 8)
            }
          }
        }
      }
    case .text(let title, let body):
      VStack(alignment: .leading, spacing: 4) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        Text(body).font(.footnote)
      }
    case .checklist(let title, let items):
      VStack(alignment: .leading, spacing: 4) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        ForEach(items) { item in
          let isChecked = checkedState[item.id] ?? item.checked
          Button {
            checkedState[item.id] = !isChecked
          } label: {
            HStack(spacing: 8) {
              Image(systemName: isChecked ? "checkmark.square.fill" : "square")
                .foregroundStyle(isChecked ? Color.primary : .secondary)
              Text(item.label)
                .font(.footnote)
                .strikethrough(isChecked)
                .foregroundStyle(isChecked ? .secondary : .primary)
              Spacer()
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(isChecked ? .isSelected : [])
        }
      }
    case .diagram(let title, let nodes, let edges):
      VStack(alignment: .leading, spacing: 6) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        ForEach(nodes) { node in
          VStack(alignment: .leading, spacing: 2) {
            Text(node.label).font(.caption.weight(.semibold))
            if let detail = node.detail, !detail.isEmpty {
              Text(detail).font(.caption2).foregroundStyle(.secondary)
            }
          }
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(palette.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        ForEach(Array(edges.enumerated()), id: \.offset) { _, edge in
          let fromLabel = nodes.first(where: { $0.id == edge.from })?.label ?? edge.from
          let toLabel = nodes.first(where: { $0.id == edge.to })?.label ?? edge.to
          let suffix = edge.label.map { " (\($0))" } ?? ""
          Text("\(fromLabel) → \(toLabel)\(suffix)").font(.caption2).foregroundStyle(.secondary)
        }
      }
    case .tabs(let title, let items):
      VStack(alignment: .leading, spacing: 8) {
        if let title { Text(title).font(.subheadline.weight(.semibold)) }
        let activeId = selectedTabId ?? items.first?.id
        Picker(RichChatMessageActionStrings.visualTabsLabel, selection: Binding(
          get: { activeId ?? "" },
          set: { selectedTabId = $0 }
        )) {
          ForEach(items) { tab in Text(tab.label).tag(tab.id) }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        if let active = items.first(where: { $0.id == activeId }) ?? items.first {
          ForEach(Array(active.blocks.enumerated()), id: \.offset) { _, sub in
            AnyView(renderBlock(sub))
          }
        }
      }
    }
  }
}
