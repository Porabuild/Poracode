import type { CliRenderer } from "@opentui/core"

// poracode: Coalesce resize bursts for one frame. OpenTUI defaults to 100 ms.
export const terminalTiming = { targetFps: 60, debounceDelay: 16 }

// Terminals without OSC replies must still paint promptly. ThemeProvider
// observes late THEME_MODE events and respects the user's explicit mode.
export async function initialTheme(renderer: Pick<CliRenderer, "waitForThemeMode">) {
  return (await renderer.waitForThemeMode(80)) ?? "dark"
}
