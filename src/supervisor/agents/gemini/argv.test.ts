import { describe, expect, it } from "vitest";
import type { ThreadConfig } from "@/shared/contracts";
import { buildGeminiArgs } from "./argv";

describe("buildGeminiArgs", () => {
  const config: ThreadConfig = { model: "gemini-2.5-pro" };

  it("emits --session-id when an assignedSessionId is provided", () => {
    expect(buildGeminiArgs(config, "hello", undefined, "abc-uuid")).toEqual([
      "--skip-trust",
      "--session-id",
      "abc-uuid",
      "--model",
      "gemini-2.5-pro",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("prefers --resume over --session-id when both are provided", () => {
    expect(buildGeminiArgs(config, "hello", "resume-uuid", "assigned-uuid")).toEqual([
      "--skip-trust",
      "--resume",
      "resume-uuid",
      "--model",
      "gemini-2.5-pro",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("omits both flags when neither is provided", () => {
    expect(buildGeminiArgs(config, "hello")).toEqual([
      "--skip-trust",
      "--model",
      "gemini-2.5-pro",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("mode plan overrides approvalPolicy never", () => {
    expect(
      buildGeminiArgs({ model: "gemini-2.5-pro", mode: "plan", approvalPolicy: "never" }, "hello"),
    ).toEqual([
      "--skip-trust",
      "--model",
      "gemini-2.5-pro",
      "--approval-mode=plan",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("approvalPolicy never maps to yolo", () => {
    expect(buildGeminiArgs({ model: "gemini-2.5-pro", approvalPolicy: "never" }, "hello")).toEqual([
      "--skip-trust",
      "--model",
      "gemini-2.5-pro",
      "--approval-mode=yolo",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("approvalPolicy yolo maps to yolo", () => {
    expect(buildGeminiArgs({ model: "gemini-2.5-pro", approvalPolicy: "yolo" }, "hello")).toEqual([
      "--skip-trust",
      "--model",
      "gemini-2.5-pro",
      "--approval-mode=yolo",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("approvalPolicy auto_edit maps to auto_edit", () => {
    expect(
      buildGeminiArgs({ model: "gemini-2.5-pro", approvalPolicy: "auto_edit" }, "hello"),
    ).toEqual([
      "--skip-trust",
      "--model",
      "gemini-2.5-pro",
      "--approval-mode=auto_edit",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("a whitespace-only prompt omits --prompt-interactive", () => {
    expect(buildGeminiArgs(config, "   ")).toEqual(["--skip-trust", "--model", "gemini-2.5-pro"]);
  });

  it("an empty model omits --model", () => {
    expect(buildGeminiArgs({ model: "" }, "hello")).toEqual([
      "--skip-trust",
      "--prompt-interactive",
      "hello",
    ]);
  });
});
