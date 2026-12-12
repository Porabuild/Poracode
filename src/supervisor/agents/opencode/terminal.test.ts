import { describe, expect, it } from "vitest";
import { createOpenCodeAdapter } from "./index";
import {
  OPENCODE_TERMINAL_STATUS_RULES,
  detectOpenCodeTerminalStatus,
  opencodeOscHint,
  opencodeOscTitleHint,
} from "./terminal";

describe("opencodeOscTitleHint", () => {
  it("flips to working when title is prefixed by a braille spinner glyph", () => {
    expect(opencodeOscTitleHint({ code: 2, text: "⠋ working… (project)" })).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("ignores titles without a braille prefix", () => {
    expect(opencodeOscTitleHint({ code: 2, text: "OpenCode (project)" })).toBeNull();
  });
});

describe("opencodeOscHint", () => {
  it("treats OSC 9;4;0 (remove progress) as idle", () => {
    expect(opencodeOscHint({ code: 9, body: "4;0", title: "", payload: undefined })).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("treats OSC 9;4;1 (set progress) as working", () => {
    expect(opencodeOscHint({ code: 9, body: "4;1;42", title: "", payload: undefined })).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("treats OSC 9;4;3 (indeterminate progress) as working", () => {
    expect(opencodeOscHint({ code: 9, body: "4;3;0", title: "", payload: undefined })).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("falls back to needs_approval on permission keywords in non-progress notifications", () => {
    expect(
      opencodeOscHint({
        code: 9,
        body: "permission requested",
        title: "OpenCode",
        payload: undefined,
      }),
    ).toEqual({ status: "needs_approval", attention: "needs_approval", corroborated: true });
  });

  it("falls back to needs_approval on 'approval' keywords in notification text", () => {
    expect(
      opencodeOscHint({
        code: 9,
        body: "approval requested",
        title: "OpenCode",
        payload: undefined,
      }),
    ).toEqual({ status: "needs_approval", attention: "needs_approval", corroborated: true });
  });

  it("returns null for unhandled OSC 9;4 progress states", () => {
    expect(opencodeOscHint({ code: 9, body: "4;2;12", title: "", payload: undefined })).toBeNull();
  });
});

describe("detectOpenCodeTerminalStatus", () => {
  it("detects working from 'esc to interrupt' line", () => {
    expect(detectOpenCodeTerminalStatus("Working... (esc to interrupt)")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects working from the V2 TUI's 'esc interrupt' status bar", () => {
    // Live-verified against 0.0.0-beta-19425: while a turn runs, the status
    // bar shows "esc interrupt" without the V1 "to".
    expect(
      detectOpenCodeTerminalStatus(
        "Build · DeepSeek V4.1 Flash · 4.9s · 237.6 tok/s — esc interrupt",
      ),
    ).toEqual({ status: "working", attention: "working", corroborated: true });
  });

  it("recognizes completion before a large sidebar redraw", () => {
    expect(
      detectOpenCodeTerminalStatus(
        "Build · Muse Spark 1.3 Free · 2.6s · 77.7 tok/s" + " ".repeat(5000),
      ),
    ).toEqual({ status: "idle", attention: "none", corroborated: true });
  });

  it("detects needs_approval from a [y/n] prompt", () => {
    expect(detectOpenCodeTerminalStatus("Allow this tool? [y/n]")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("falls back to idle on a 'Type a message' footer", () => {
    expect(detectOpenCodeTerminalStatus("Type a message")).toEqual({
      status: "idle",
      attention: "none",
      corroborated: false,
    });
  });

  it("detects idle from the keybind footer painted only in input state", () => {
    const text = "                                  tab agentsctrl+p commands";
    expect(detectOpenCodeTerminalStatus(text)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("returns null when no pattern matches", () => {
    expect(detectOpenCodeTerminalStatus("nothing of note here")).toBeNull();
  });

  it("prefers a tail approval prompt over an earlier working line", () => {
    const text = "Working... (esc to interrupt)\nfinished step\nAllow tool? [y/n]";
    expect(detectOpenCodeTerminalStatus(text)).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects needs_approval from a (y/N) prompt", () => {
    expect(detectOpenCodeTerminalStatus("(y/N)")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects needs_approval from a (Y/n) prompt", () => {
    expect(detectOpenCodeTerminalStatus("(Y/n)")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects needs_approval from an Approve prompt", () => {
    expect(detectOpenCodeTerminalStatus("Approve action?")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects working from 'esc cancel'", () => {
    expect(detectOpenCodeTerminalStatus("esc cancel")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects working from 'esc stop'", () => {
    expect(detectOpenCodeTerminalStatus("esc stop")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("falls back to idle on a 'Type your message' footer", () => {
    expect(detectOpenCodeTerminalStatus("Type your message")).toEqual({
      status: "idle",
      attention: "none",
      corroborated: false,
    });
  });

  it("falls back to idle on a 'Send a message' footer", () => {
    expect(detectOpenCodeTerminalStatus("Send a message")).toEqual({
      status: "idle",
      attention: "none",
      corroborated: false,
    });
  });

  it("detects idle from the 'tab agents' keybind alone", () => {
    expect(detectOpenCodeTerminalStatus("tab agents")).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });
});

describe("OPENCODE_TERMINAL_STATUS_RULES", () => {
  it("declares unique compilable rules and wires them onto the adapter", () => {
    const rules = OPENCODE_TERMINAL_STATUS_RULES;
    expect(rules.length).toBeGreaterThan(0);
    const ids = rules.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of rules) {
      expect(rule.id.length).toBeGreaterThan(0);
      expect(rule.pattern.length).toBeGreaterThan(0);
      // execd compiles the pattern as Rust regex. JS cannot parse the `(?i)`
      // inline flag, so drop that supported prefix before checking the body.
      expect(() => new RegExp(rule.pattern.replace(/^\(\?i\)/, ""))).not.toThrow();
    }
    expect(createOpenCodeAdapter().terminalStatusRules).toBe(rules);
  });
});
