import SwiftUI

struct AppearanceSettingsView: View {
  @State private var customThemes = CustomThemeStore.shared
  @AppStorage(PoracodeThemePreset.storageKey) private var selectedThemeID =
    PoracodeThemePreset.defaultID
  @AppStorage(PoracodeAppearanceMode.storageKey) private var appearanceModeID =
    PoracodeAppearanceMode.defaultMode.rawValue
  @AppStorage(PoracodeChatTextSize.storageKey) private var chatTextSize =
    PoracodeChatTextSize.defaultValue
  @AppStorage(PoracodeAppearancePreferences.colorfulProjectBadgesKey)
  private var colorfulProjectBadges = false
  @AppStorage(PoracodeAppearancePreferences.translucentSidebarKey)
  private var translucentSidebar = true
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    List {
      Section(SettingsUIStrings.appearanceMode) {
        Picker(SettingsUIStrings.appearanceMode, selection: $appearanceModeID) {
          ForEach(PoracodeAppearanceMode.allCases) { mode in
            Text(mode.localizedName).tag(mode.rawValue)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .settingsSearchAnchor(.appearanceMode)
      }
      .poracodeGroupedRowSurface()

      Section {
        NavigationLink {
          CustomThemeSettingsView(store: customThemes)
        } label: {
          HStack {
            CustomThemeStrings.text("Custom theme")
            Spacer(minLength: 8)
            if let active = customThemes.themes.first(where: { $0.id == selectedThemeID }) {
              Text(verbatim: active.document.label).foregroundStyle(.secondary).lineLimit(1)
            }
          }
        }
        .accessibilityIdentifier("native-e2e.settings.custom-themes")
        .settingsSearchAnchor(.customTheme)
      }
      .poracodeGroupedRowSurface()

      Section {
        ForEach(PoracodeThemePreset.all) { theme in
          PoracodeSelectableRow(
            title: theme.name,
            isSelected: theme.id == selectedThemeID,
            action: { selectedThemeID = theme.id }
          ) {
            ThemeSwatch(variant: theme.variant(for: resolvedColorScheme))
          }
          .settingsSearchAnchor(theme.id == PoracodeThemePreset.defaultID ? .theme : nil)
        }
      } header: {
        Text(SettingsUIStrings.theme)
      } footer: {
        Text(SettingsUIStrings.themeDescription)
      }
      .poracodeGroupedRowSurface()

      Section {
        PoracodeTextSizeSlider(
          value: $chatTextSize,
          range: PoracodeChatTextSize.range,
          accessibilityLabel: SettingsUIStrings.chatTextSize
        )
        .settingsSearchAnchor(.chatTextSize)
      } header: {
        Text(SettingsUIStrings.chatTextSize)
      } footer: {
        Text(SettingsUIStrings.chatTextSizeDescription)
      }
      .poracodeGroupedRowSurface()

      Section {
        Toggle(isOn: $colorfulProjectBadges) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.colorfulProjectBadges)
            Text(SettingsUIStrings.colorfulProjectBadgesDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .settingsSearchAnchor(.colorfulProjectBadges)
        .accessibilityIdentifier("native-e2e.settings.appearance.colorful-project-badges")

        Toggle(isOn: $translucentSidebar) {
          VStack(alignment: .leading, spacing: 2) {
            Text(SettingsUIStrings.translucentSidebar)
            Text(SettingsUIStrings.translucentSidebarDescription)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
        }
        .poracodeSwitchStyle()
        .settingsSearchAnchor(.translucentSidebar)
        .accessibilityIdentifier("native-e2e.settings.appearance.translucent-sidebar")
      }
      .poracodeGroupedRowSurface()
    }
    .poracodeGroupedListTheme()
    .poracodeReadableListMargins(740)
    .settingsSearchScroll()
    .navigationTitle(SettingsUIStrings.appearanceTitle)
    .navigationBarTitleDisplayMode(.inline)
  }

  private var resolvedColorScheme: ColorScheme {
    PoracodeAppearanceMode.resolve(appearanceModeID).preferredColorScheme ?? colorScheme
  }
}

struct ThemeSwatch: View {
  let variant: PoracodeThemeVariant

  var body: some View {
    HStack(spacing: 0) {
      variant.background
      variant.surface
      variant.accent
    }
    .frame(width: 40, height: 24)
    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 7, style: .continuous)
        .stroke(variant.border, lineWidth: 1)
    }
    .accessibilityHidden(true)
  }
}
