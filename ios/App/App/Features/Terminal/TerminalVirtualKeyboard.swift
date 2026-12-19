import SwiftUI

enum TerminalVirtualModifier: String, CaseIterable, Identifiable, Sendable {
  case shift
  case control
  case command

  var id: Self { self }

  var label: String {
    switch self {
    case .shift: "⇧"
    case .control: "⌃"
    case .command: "⌘"
    }
  }

  var accessibilityLabel: String {
    switch self {
    case .shift: TerminalStrings.keyShift
    case .control: TerminalStrings.keyControl
    case .command: TerminalStrings.keyCommand
    }
  }
}

enum TerminalVirtualKey: String, CaseIterable, Identifiable, Sendable {
  case escape
  case tab
  case enter
  case backspace
  case up
  case down
  case left
  case right
  case t
  case c
  case d
  case l

  var id: Self { self }

  var label: String {
    switch self {
    case .escape: "Esc"
    case .tab: TerminalStrings.tab
    case .enter: "↵"
    case .backspace: "⌫"
    case .up: "↑"
    case .down: "↓"
    case .left: "←"
    case .right: "→"
    case .t: "T"
    case .c: "C"
    case .d: "D"
    case .l: "L"
    }
  }

  var accessibilityLabel: String {
    switch self {
    case .escape: TerminalStrings.keyEscape
    case .tab: TerminalStrings.tab
    case .enter: TerminalStrings.keyEnter
    case .backspace: TerminalStrings.keyBackspace
    case .up: TerminalStrings.keyUp
    case .down: TerminalStrings.keyDown
    case .left: TerminalStrings.keyLeft
    case .right: TerminalStrings.keyRight
    case .t: "T"
    case .c: "C"
    case .d: "D"
    case .l: "L"
    }
  }
}

enum TerminalVirtualKeyEncoder {
  static func encode(
    _ key: TerminalVirtualKey,
    modifiers: Set<TerminalVirtualModifier> = []
  ) -> String {
    if modifiers.isEmpty { return unmodified(key) }

    if modifiers == [.control] {
      if key == .tab { return "\u{1B}[9;5u" }
      if let ascii = letter(key)?.asciiValue,
        let scalar = UnicodeScalar(Int(ascii) - 64)
      {
        return String(scalar)
      }
    }
    if modifiers == [.shift], key == .tab { return "\u{1B}[Z" }

    let modifier =
      1
      + (modifiers.contains(.shift) ? 1 : 0)
      + (modifiers.contains(.control) ? 4 : 0)
      + (modifiers.contains(.command) ? 8 : 0)
    if let suffix = arrowSuffix(key) { return "\u{1B}[1;\(modifier)\(suffix)" }
    guard let codePoint = codePoint(key) else { return "" }
    return "\u{1B}[\(codePoint);\(modifier)u"
  }

  private static func unmodified(_ key: TerminalVirtualKey) -> String {
    switch key {
    case .escape: "\u{1B}"
    case .tab: "\t"
    case .enter: "\r"
    case .backspace: "\u{7F}"
    case .up: "\u{1B}[A"
    case .down: "\u{1B}[B"
    case .left: "\u{1B}[D"
    case .right: "\u{1B}[C"
    case .t: "t"
    case .c: "c"
    case .d: "d"
    case .l: "l"
    }
  }

  private static func letter(_ key: TerminalVirtualKey) -> Character? {
    switch key {
    case .t: "T"
    case .c: "C"
    case .d: "D"
    case .l: "L"
    default: nil
    }
  }

  private static func arrowSuffix(_ key: TerminalVirtualKey) -> String? {
    switch key {
    case .up: "A"
    case .down: "B"
    case .right: "C"
    case .left: "D"
    default: nil
    }
  }

  private static func codePoint(_ key: TerminalVirtualKey) -> Int? {
    switch key {
    case .enter: 13
    case .backspace: 127
    case .escape: 27
    case .tab: 9
    case .t: 84
    case .c: 67
    case .d: 68
    case .l: 76
    case .up, .down, .left, .right: nil
    }
  }
}

struct TerminalKeyAccessory: View {
  let isEnabled: Bool
  let send: (String) -> Void
  var isKeyboardVisible: Bool = false
  var onToggleKeyboard: (() -> Void)? = nil

  @Environment(\.poracodeAccent) private var accent
  @State private var modifiers = Set<TerminalVirtualModifier>()

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 4) {
        if let onToggleKeyboard {
          Button(action: onToggleKeyboard) {
            Image(systemName: isKeyboardVisible ? "keyboard.chevron.compact.down" : "keyboard")
              .font(.footnote.weight(.medium))
              .foregroundStyle(isKeyboardVisible ? Color.primary : Color.poracodeSecondaryLabel)
              .padding(.horizontal, 10)
              .frame(minWidth: 34, minHeight: 32)
              .background(
                isKeyboardVisible ? accent.opacity(0.24) : Color.primary.opacity(0.08),
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(isKeyboardVisible ? TerminalStrings.hideKeyboard : TerminalStrings.showKeyboard)
          .accessibilityIdentifier("native-e2e.terminal.toggle-keyboard")

          Divider().frame(height: 22).padding(.horizontal, 2)
        }

        ForEach(TerminalVirtualModifier.allCases) { modifier in
          let active = modifiers.contains(modifier)
          Button {
            if active {
              modifiers.remove(modifier)
            } else {
              modifiers.insert(modifier)
            }
          } label: {
            Text(verbatim: modifier.label)
              .font(.footnote.weight(.medium))
              .foregroundStyle(active ? Color.primary : Color.poracodeSecondaryLabel)
              .padding(.horizontal, 10)
              .frame(minWidth: 34, minHeight: 32)
              .background(
                active ? accent.opacity(0.24) : Color.primary.opacity(0.08),
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(modifier.accessibilityLabel)
          .accessibilityAddTraits(active ? .isSelected : [])
        }

        Divider().frame(height: 22).padding(.horizontal, 2)

        ForEach(TerminalVirtualKey.allCases) { key in
          Button {
            send(TerminalVirtualKeyEncoder.encode(key, modifiers: modifiers))
            modifiers.removeAll()
          } label: {
            Text(verbatim: key.label)
              .font(.footnote.weight(.medium))
              .foregroundStyle(.primary)
              .padding(.horizontal, 10)
              .frame(minWidth: 34, minHeight: 32)
              .background(
                Color.primary.opacity(0.08),
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(key.accessibilityLabel)
        }
      }
    }
    .disabled(!isEnabled)
    .opacity(isEnabled ? 1 : 0.45)
    .onChange(of: isEnabled) { _, enabled in
      if !enabled { modifiers.removeAll() }
    }
  }
}
