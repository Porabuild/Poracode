import { describe, expect, it } from "vitest";
import { buildOpenCodeArgs } from "./argv";

describe("buildOpenCodeArgs", () => {
  it("emits no flags for a fresh launch with no prompt", () => {
    expect(buildOpenCodeArgs({ model: "" }, "")).toEqual([]);
  });

  it("encodes initial prompt via --prompt", () => {
    expect(buildOpenCodeArgs({ model: "" }, "hello world")).toEqual(["--prompt", "hello world"]);
  });

  it("uses --session for resume", () => {
    expect(buildOpenCodeArgs({ model: "" }, "", "ses_abc123")).toEqual(["--session", "ses_abc123"]);
  });

  it("composes session and prompt in order", () => {
    expect(buildOpenCodeArgs({ model: "" }, "continue please", "ses_abc")).toEqual([
      "--session",
      "ses_abc",
      "--prompt",
      "continue please",
    ]);
  });

  it("ignores whitespace-only prompts", () => {
    expect(buildOpenCodeArgs({ model: "" }, "   ")).toEqual([]);
  });

  it("does not forward model, effort, or mode — the V2 TUI has no --model/--agent flags", () => {
    expect(
      buildOpenCodeArgs(
        { model: "opencode-go/deepseek-v4.1-flash", effort: "max", mode: "plan" },
        "",
      ),
    ).toEqual([]);
  });
});
