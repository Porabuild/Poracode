import { describe, expect, it } from "vitest";
import {
  detectCopilotInvalidSessionRef,
  detectCopilotModelEffort,
  detectCopilotStatusLineModel,
  detectCopilotTerminalStatus,
} from "./terminal";

describe("detectCopilotTerminalStatus", () => {
  it("detects idle from the Copilot prompt placeholder", () => {
    const text = "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts";

    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("detects working from the Copilot status line", () => {
    expect(detectCopilotTerminalStatus("thinking")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("detects needs_reply from the trust prompt", () => {
    const text = "This folder is not trusted. Please confirm folder trust to continue.";

    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  it("detects needs_approval from permission overlays", () => {
    expect(detectCopilotTerminalStatus("Permission request (1 remaining)")).toEqual({
      status: "needs_approval",
      attention: "needs_approval",
      corroborated: true,
    });
  });

  it("detects needs_reply from 'Copilot is requesting information' form", () => {
    const text = [
      "Copilot is requesting information",
      "What feature, change, or task would you like to plan and implement?",
      "",
      "[Implementation Request]  Additional Context (Optional)",
      "",
      "Enter accept · Tab next · ctrl+d decline · Esc cancel",
    ].join("\n");
    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  it("detects needs_reply from the form action bar alone", () => {
    const text = "Enter accept · Tab next · ctrl+d decline · Esc cancel";
    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  it("detects needs_reply from 'Plan Ready for Review'", () => {
    const text = [
      "Plan Ready for Review",
      "",
      "- Refresh the existing component",
      "- Accept plan and build on default permissions",
      "",
      "↓ to navigate · Enter to select · ctrl+e to show full plan · Esc to cancel",
    ].join("\n");
    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  it("detects needs_reply from 'ctrl+e to show full plan' alone", () => {
    const text = "↓ to navigate · Enter to select · ctrl+e to show full plan · Esc to cancel";
    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  it("detects needs_reply from persistent 'Asking user' action indicator", () => {
    // After TUI form overlay redraws, the conversation action indicator persists
    const text = [
      "ture, improvement, or task they're interested in working on.",
      "                                       ○ Asking user I'd be happy to help you create a plan!",
      "│ │                                                                      │ │",
    ].join("\n");
    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "needs_reply",
      attention: "needs_reply",
      corroborated: true,
    });
  });

  it("detects needs_reply from 'Asking user' even with idle prompt earlier", () => {
    const text = [
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
      "some conversation...",
      "○ Asking user What would you like to do?",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).toBe("needs_reply");
  });

  it("detects working from 'Thinking (Esc to cancel)' with symbol prefix", () => {
    expect(detectCopilotTerminalStatus("⊙ Thinking (Esc to cancel)")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("does not treat bare 'Esc to cancel' in action bars as working", () => {
    // The plan review action bar contains "Esc to cancel" without parens —
    // only "(Esc to cancel)" with parens is a working indicator.
    const text = "ctrl+e to show full plan · Esc to cancel";
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).not.toBe("working");
  });

  it("ignores stale working output deep in history when the recent tail only shows the status bar", () => {
    const text = ["⊙ Thinking (Esc to cancel)", "x".repeat(2000), "shift+tab switch mode"].join(
      "\n",
    );

    expect(detectCopilotTerminalStatus(text)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: false,
    });
  });

  it("detects model and effort from 'Model changed to' message", () => {
    const text = [
      "● Model changed to: claude-opus-4.6 (medium)",
      "",
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).toBe("idle");
    expect(result?.model).toBe("claude-opus-4.6");
    expect(result?.effort).toBe("medium");
  });

  it("detects model with xhigh effort", () => {
    const text = [
      "● Model changed to: gpt-5.4 (xhigh)",
      "",
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.model).toBe("gpt-5.4");
    expect(result?.effort).toBe("xhigh");
  });

  it("falls back to status line model when no 'Model changed to' message", () => {
    const text = [
      "~/work/site-search-ui [↗ dev]          GPT-5.4 (xhigh)",
      "",
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.model).toBe("GPT-5.4");
    expect(result?.effort).toBe("xhigh");
  });

  it("prioritizes plan review over idle when plan review appears last", () => {
    const text = [
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
      "",
      "Plan Ready for Review",
      "- Some plan step",
      "↓ to navigate · Enter to select · ctrl+e to show full plan · Esc to cancel",
    ].join("\n");
    expect(detectCopilotTerminalStatus(text)?.status).toBe("needs_reply");
  });

  it("idle prompt does not override approval policy", () => {
    // The ready prompt is the same regardless of active policy — it should
    // NOT carry approvalPolicy so that a user-chosen policy isn't reset.
    const text = [
      "some output",
      "autopilot",
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).toBe("idle");
    expect(result?.approvalPolicy).toBeUndefined();
  });

  it("detects autopilot when it appears after ready prompt", () => {
    const text = [
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
      "autopilot",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).toBe("idle");
    expect(result?.approvalPolicy).toBe("autopilot");
  });

  it("idle prompt after plan mode text does not carry planMode", () => {
    // When the ready prompt appears after "plan mode" text, the ready prompt
    // is the last match and wins — it carries no planMode/approvalPolicy.
    const text = [
      "some output",
      "plan mode",
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).toBe("idle");
    expect(result?.planMode).toBeUndefined();
  });

  it("detects plan mode when it appears after ready prompt", () => {
    const text = [
      "Type @ to mention files, # for issues/PRs, / for commands, or ? for shortcuts",
      "plan mode",
    ].join("\n");
    const result = detectCopilotTerminalStatus(text);
    expect(result?.status).toBe("idle");
    expect(result?.planMode).toBe(true);
  });
});

describe("detectCopilotInvalidSessionRef", () => {
  describe("detects invalid or missing resume targets", () => {
    it("string (48 chars)", () => {
      expect(
        detectCopilotInvalidSessionRef("Failed to resume session: Session not found: abc"),
      ).toBe(true);
    });

    it("string (22 chars)", () => {
      expect(detectCopilotInvalidSessionRef("Session not found: abc")).toBe(true);
    });
  });

  it("ignores unrelated output", () => {
    expect(detectCopilotInvalidSessionRef("Type @ to mention files")).toBe(false);
  });
});

describe("detectCopilotModelEffort", () => {
  it("detects model and effort from change message", () => {
    const text = "● Model changed to: claude-opus-4.6 (medium)";
    expect(detectCopilotModelEffort(text)).toEqual({
      rawModel: "claude-opus-4.6",
      effort: "medium",
    });
  });

  it("detects xhigh effort", () => {
    const text = "● Model changed to: gpt-5.4 (xhigh)";
    expect(detectCopilotModelEffort(text)).toEqual({
      rawModel: "gpt-5.4",
      effort: "xhigh",
    });
  });

  it("uses last match when multiple model changes exist", () => {
    const text = [
      "● Model changed to: claude-opus-4.6 (medium)",
      "some output",
      "● Model changed to: gpt-5.4 (high)",
    ].join("\n");
    expect(detectCopilotModelEffort(text)).toEqual({
      rawModel: "gpt-5.4",
      effort: "high",
    });
  });

  it("returns null when no model change message present", () => {
    expect(detectCopilotModelEffort("some random text")).toBeNull();
  });

  it("ignores unknown effort values", () => {
    const text = "● Model changed to: some-model (turbo)";
    expect(detectCopilotModelEffort(text)).toEqual({
      rawModel: "some-model",
    });
  });

  it("handles bullet dot variant", () => {
    const text = "• Model changed to: gpt-5.4 (low)";
    expect(detectCopilotModelEffort(text)).toEqual({
      rawModel: "gpt-5.4",
      effort: "low",
    });
  });
});

describe("detectCopilotStatusLineModel", () => {
  it("detects model and effort from status line", () => {
    const text = "~/work/site-search-ui [↗ dev]          GPT-5.4 (xhigh)";
    expect(detectCopilotStatusLineModel(text)).toEqual({
      rawModel: "GPT-5.4",
      effort: "xhigh",
    });
  });

  it("detects model without effort", () => {
    const text = "~/work/site-search-ui [↗ dev]          Claude Haiku 4.5";
    expect(detectCopilotStatusLineModel(text)).toEqual({
      rawModel: "Claude Haiku 4.5",
    });
  });

  it("strips context info like (3x) and detects effort", () => {
    const text = "~/work/site-search-ui [↗ dev]          Claude Opus 4.6 (3x) (medium)";
    expect(detectCopilotStatusLineModel(text)).toEqual({
      rawModel: "Claude Opus 4.6",
      effort: "medium",
    });
  });

  it("uses last match when buffer has multiple status lines", () => {
    const text = [
      "~/work/repo [main]          GPT-5.4 (high)",
      "some output",
      "~/work/repo [main]          Claude Haiku 4.5 (low)",
    ].join("\n");
    expect(detectCopilotStatusLineModel(text)).toEqual({
      rawModel: "Claude Haiku 4.5",
      effort: "low",
    });
  });

  it("returns null for lines without bracket+space pattern", () => {
    expect(detectCopilotStatusLineModel("just some random text")).toBeNull();
  });

  it("rejects captured model containing box-drawing/arrow glyphs from /model picker overlay", () => {
    // The picker overlay can sit on the same logical line as the status row;
    // `.` matches `\r`, so the captured "model" ends up being the picker glyphs
    // glued together. Reject so we don't pass garbage to `--model` on resume.
    const text = "~/work/poracode [↗ master]          ──────────────❯";
    expect(detectCopilotStatusLineModel(text)).toBeNull();
  });

  it("rejects captured model when it spans an embedded \\r (picker glyphs across two visual lines)", () => {
    const text = "~/work/poracode [↗ master]          ─────────\r  ─────❯";
    expect(detectCopilotStatusLineModel(text)).toBeNull();
  });
});
