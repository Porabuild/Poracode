import SwiftUI
import UIKit

struct TerminalSettingsView: View {
  @AppStorage(PoracodeTerminalTextSize.storageKey) private var agentTerminalTextSize =
    PoracodeTerminalTextSize.defaultValue
  @AppStorage(PoracodeTerminalTextSize.projectStorageKey) private var projectTerminalTextSize =
    PoracodeTerminalTextSizeRole.project.initialValue()
  @AppStorage(TerminalFontPreference.storageKey) private var fontName = TerminalFontPreference.storedName()
  @AppStorage("poracode.terminal.collapseComposer.v1") private var collapseTerminalComposer = false
  @State private var showsFontPicker = false
  @ScaledMetric(relativeTo: .body) private var fontPreviewSize: CGFloat = 17

  var body: some View {
    List {
      Section {
        Toggle(isOn: $collapseTerminalComposer) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.collapseTerminalComposer)
            Text(SettingsUIStrings.collapseTerminalComposerDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .settingsSearchAnchor(.collapseTerminalComposer)
        .accessibilityIdentifier("native-e2e.terminal.collapse-composer")
      }
      fontSection
      Section {
        PoracodeTextSizeSlider(
          value: $agentTerminalTextSize,
          range: PoracodeTerminalTextSize.range,
          accessibilityLabel: SettingsUIStrings.agentTerminalTextSize
        )
        .settingsSearchAnchor(.agentTerminalTextSize)
      } header: {
        Text(SettingsUIStrings.agentTerminalTextSize)
      }

      Section {
        PoracodeTextSizeSlider(
          value: $projectTerminalTextSize,
          range: PoracodeTerminalTextSize.range,
          accessibilityLabel: SettingsUIStrings.projectTerminalTextSize
        )
        .settingsSearchAnchor(.projectTerminalTextSize)
      } header: {
        Text(SettingsUIStrings.projectTerminalTextSize)
      } footer: {
        Text(SettingsUIStrings.terminalSystemBehavior)
      }
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .navigationTitle(SettingsUIStrings.terminalTitle)
    .navigationBarTitleDisplayMode(.inline)
    .sheet(isPresented: $showsFontPicker) {
      TerminalFontPicker { selected in
        if let selected { fontName = selected }
        showsFontPicker = false
      }
      .poracodeFormSheetSizing()
      .nativeCommands(identity: "terminal-font-picker", blocksParentActions: true)
    }
  }

  private var fontSection: some View {
    Section {
      PoracodeSelectableRow(
        title: TerminalStrings.defaultFont,
        isSelected: fontName.isEmpty,
        action: { fontName = TerminalFontPreference.defaultValue }
      )
      .accessibilityIdentifier("native-e2e.terminal.font.default")

      PoracodeSelectableRow(
        title: TerminalStrings.chooseFont,
        isSelected: !fontName.isEmpty,
        action: { showsFontPicker = true },
        leading: { EmptyView() },
        trailing: {
          if !fontName.isEmpty {
            Text(verbatim: TerminalFontPreference.displayName(fontName))
              .foregroundStyle(.secondary)
              .lineLimit(1)
          }
        }
      )
      .accessibilityIdentifier("native-e2e.terminal.font.choose")
      .settingsSearchAnchor(.terminalFont)

      Text(verbatim: "Aa Bb 0123456789")
        .font(Font(TerminalFontPreference.font(named: fontName, pointSize: fontPreviewSize)))
        .accessibilityLabel(TerminalStrings.fontPreview)
        .accessibilityIdentifier("native-e2e.terminal.font.preview")
    } header: {
      Text(TerminalStrings.fontTitle)
    } footer: {
      VStack(alignment: .leading, spacing: 6) {
        Text(TerminalStrings.fontDescription)
        if !fontName.isEmpty, TerminalFontPreference.availableFont(named: fontName, pointSize: 13) == nil {
          Text(TerminalStrings.fontUnavailable).accessibilityIdentifier("native-e2e.terminal.font.unavailable")
        }
      }
    }
  }
}
