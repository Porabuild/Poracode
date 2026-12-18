import SwiftUI

extension NativeCustomTheme {
  var nativePreset: PoracodeThemePreset {
    PoracodeThemePreset(id: id, name: document.label, light: document.light.nativeVariant(mode: "light"), dark: document.dark.nativeVariant(mode: "dark"))
  }
}

extension CustomThemePalette {
  var nativeVariant: PoracodeThemeVariant { nativeVariant(mode: "light") }

  func nativeVariant(mode: String) -> PoracodeThemeVariant {
    func hex(_ color: String) -> String { Self.normalizedHex(color) ?? "#000000" }
    let background = hex(bg), surface = hex(self.surface), foreground = hex(fg)
    let navigation = hex(sidebar ?? self.surface), main = hex(content ?? bg)
    let derivedContentSurface = hex(CustomThemeColorMath.contentSurface(self, mode: mode))
    let resolvedComposer = composer.map(hex) ?? derivedContentSurface
    let derivedPlaceholder = hex(CustomThemeColorMath.fieldPlaceholder(self, mode: mode))
    return PoracodeThemeVariant(
      backgroundHex: background,
      surfaceHex: surface,
      foregroundHex: foreground,
      accentHex: hex(accent),
      borderHex: hex(border),
      sidebarHex: navigation,
      contentHex: main,
      contentSurfaceHex: derivedContentSurface,
      inputSurfaceHex: resolvedComposer,
      fieldPlaceholderHex: derivedPlaceholder,
      tertiarySurfaceHex: PoracodeThemeColorMix.mix(surface, foreground, amount: 0.15),
      accentForegroundHex: hex(accentFg),
      composerHex: resolvedComposer,
      sidebarPanelHex: sidebarFill == true ? navigation : main,
      sidebarRowActiveHex: sidebarRowActive.map(hex),
      mutedHex: CustomThemeColorMath.muted(self, mode: mode)
    )
  }
}
