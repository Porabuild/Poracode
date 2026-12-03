import { describe, expect, it } from "vitest";
import {
  canonicalizeKeybinding,
  eventToKeybinding,
  formatCommandShortcut,
} from "./keybindingMatcher";

describe("formatCommandShortcut", () => {
  describe("formats the first binding for a command per platform and tolerates unbound ids", () => {
    it("Mac palette binding", () => {
      const keybindings = [
        { command: "palette.open", key: "Ctrl+Shift+P", mac: "Meta+Shift+P" },
        { command: "palette.open", key: "Ctrl+K", mac: "Meta+K" },
      ];

      expect(formatCommandShortcut("palette.open", keybindings, "darwin")).toBe("⌘⇧P");
    });

    it("Windows palette binding", () => {
      const keybindings = [
        { command: "palette.open", key: "Ctrl+Shift+P", mac: "Meta+Shift+P" },
        { command: "palette.open", key: "Ctrl+K", mac: "Meta+K" },
      ];
      expect(formatCommandShortcut("palette.open", keybindings, "win32")).toBe("Ctrl+Shift+P");
    });

    it("unbound Linux command", () => {
      const keybindings = [
        { command: "palette.open", key: "Ctrl+Shift+P", mac: "Meta+Shift+P" },
        { command: "palette.open", key: "Ctrl+K", mac: "Meta+K" },
      ];
      expect(formatCommandShortcut("editor.toggle-markdown-preview", keybindings, "linux")).toBe(
        "",
      );
    });
  });
});

describe("keybindingMatcher", () => {
  describe("canonicalizeKeybinding", () => {
    describe("normalizes Mod to the platform command modifier", () => {
      it('"darwin"', () => {
        expect(canonicalizeKeybinding("Mod+Shift+P", "darwin")).toBe("meta+shift+p");
      });

      it('"linux"', () => {
        expect(canonicalizeKeybinding("Mod+Shift+P", "linux")).toBe("ctrl+shift+p");
      });
    });
  });

  it("normalizes keyboard events into the same canonical shape", () => {
    const event = new KeyboardEvent("keydown", {
      key: "P",
      metaKey: true,
      shiftKey: true,
    });

    expect(eventToKeybinding(event, "darwin")).toBe("meta+shift+p");
  });

  describe("eventToKeybinding", () => {
    it.each(["Control", "Meta", "Alt", "Shift"])("ignores a modifier-only %s keydown", (key) => {
      expect(
        eventToKeybinding(
          {
            key,
            ctrlKey: key === "Control",
            metaKey: key === "Meta",
            altKey: key === "Alt",
            shiftKey: key === "Shift",
          },
          "win32",
        ),
      ).toBe("");
    });
  });

  it("matches shifted-punctuation chords written with the base key", () => {
    // Holding Shift, the browser reports the shifted glyph ("}" for the "]" key),
    // while the binding is written with the base key. Both must canonicalize the
    // same so e.g. Ctrl+Shift+] (Next chat) actually fires.
    const next = new KeyboardEvent("keydown", { key: "}", ctrlKey: true, shiftKey: true });
    expect(eventToKeybinding(next, "win32")).toBe("ctrl+shift+]");
    expect(canonicalizeKeybinding("Ctrl+Shift+]", "win32")).toBe("ctrl+shift+]");

    const previous = new KeyboardEvent("keydown", { key: "{", ctrlKey: true, shiftKey: true });
    expect(eventToKeybinding(previous, "win32")).toBe("ctrl+shift+[");
    expect(canonicalizeKeybinding("Ctrl+Shift+[", "win32")).toBe("ctrl+shift+[");
  });
});

describe("eventToKeybinding with incomplete events", () => {
  it("ignores keyboard events that carry no key", () => {
    // Regression: synthetic events without `key` reached normalizeKeyPart and
    // crashed the renderer instead of simply matching no keybinding.
    const event = {
      key: undefined as unknown as string,
      ctrlKey: false,
      metaKey: true,
      altKey: false,
      shiftKey: false,
    };
    expect(() => eventToKeybinding(event, "darwin")).not.toThrow();
    expect(eventToKeybinding(event, "darwin")).toBe("");
  });
});
