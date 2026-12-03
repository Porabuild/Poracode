import { describe, expect, it } from "vitest";
import { resolveThemeMode } from "./themeMode";

describe("resolveThemeMode", () => {
  it.each([
    ["dark", false, "dark"],
    ["light", true, "light"],
    ["system", true, "dark"],
    ["system", false, "light"],
  ] as const)("resolves %s with system dark preference %s", (mode, systemPrefersDark, expected) => {
    expect(resolveThemeMode(mode, systemPrefersDark)).toBe(expected);
  });
});
