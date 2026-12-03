import { describe, expect, it } from "vitest";
import {
  bindingForPlatform,
  DEFAULT_KEYBINDINGS,
  QUICK_COMPOSER_COMMAND_ID,
  QUICK_COMPOSER_DEFAULT_BINDING,
} from "./keybindings";

describe("DEFAULT_KEYBINDINGS", () => {
  it("keeps close/save shortcuts out of text inputs and unrelated forms", () => {
    const byCommand = Object.fromEntries(
      DEFAULT_KEYBINDINGS.keybindings.map((binding) => [binding.command, binding]),
    );

    expect(byCommand["pane.close"]?.when).toContain("!inputFocus");
    expect(byCommand["pane.close"]?.when).toContain("!terminalFocus");
    expect(byCommand["pane.close"]?.when).toContain("!panelFocus");
    expect(byCommand["pane.close"]?.when).toContain("!browserFocus");
    expect(byCommand["pane.close"]?.when).toContain("!composerFocus");
    expect(byCommand["editor.save"]?.when).toBe("editorFocus");
    const constrainedSearch = DEFAULT_KEYBINDINGS.keybindings.find(
      (binding) => binding.command === "palette.open" && binding.when,
    );
    expect(constrainedSearch?.when).toContain("!inputFocus");
    expect(constrainedSearch?.when).toContain("!panelFocus");
    expect(byCommand["thread.star"]?.when).toContain("draftView");
    expect(byCommand["thread.star"]?.when).toContain("!inputFocus");
    expect(byCommand["thread.star"]?.when).toContain("!terminalFocus");
  });

  it("ships platform-specific global defaults for the quick composer", () => {
    expect(
      DEFAULT_KEYBINDINGS.keybindings.find(
        (binding) => binding.command === QUICK_COMPOSER_COMMAND_ID,
      ),
    ).toEqual(QUICK_COMPOSER_DEFAULT_BINDING);
  });
});

describe("bindingForPlatform", () => {
  // chooses platform-specific bindings over the shared key.
  it("darwin", () => {
    const binding = {
      command: "palette.open",
      key: "Ctrl+Shift+P",
      mac: "Meta+Shift+P",
    };

    expect(bindingForPlatform(binding, "darwin")).toBe("Meta+Shift+P");
  });

  it("linux", () => {
    const binding = {
      command: "palette.open",
      key: "Ctrl+Shift+P",
      mac: "Meta+Shift+P",
    };

    expect(bindingForPlatform(binding, "linux")).toBe("Ctrl+Shift+P");
  });
});
