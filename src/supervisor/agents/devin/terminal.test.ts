import { describe, expect, it } from "vitest";
import { createDevinAdapter } from "./index";
import { DEVIN_TERMINAL_STATUS_RULES, detectDevinTerminalStatus } from "./terminal";

/** Pin the 3000.10.21-era heuristics: they are still the launch gate. */
describe("Devin terminal status detection", () => {
  it("reads idle from the TUI hint footer", () => {
    const hint = detectDevinTerminalStatus(
      "? for shortcuts                                        / for commands",
    );
    expect(hint?.status).toBe("idle");
  });

  it("reads working from the interrupt hint", () => {
    expect(detectDevinTerminalStatus("esc again to interrupt")?.status).toBe("working");
    expect(detectDevinTerminalStatus("Thinking...")?.status).toBe("working");
  });

  it("reads needs_approval from permission prompts", () => {
    expect(detectDevinTerminalStatus("Allow this command? [y/n]")?.attention).toBe(
      "needs_approval",
    );
  });

  describe("detectDevinTerminalStatus", () => {
    // returns null for unrelated scrollback.
    it("unrelated scrollback text", () => {
      expect(detectDevinTerminalStatus("some random output line")).toBeNull();
    });
  });
});

describe("DEVIN_TERMINAL_STATUS_RULES", () => {
  it("declares unique compilable rules and wires them onto the adapter", () => {
    const rules = DEVIN_TERMINAL_STATUS_RULES;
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
    expect(createDevinAdapter().terminalStatusRules).toBe(rules);
  });
});
