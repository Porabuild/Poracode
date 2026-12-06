import { describe, expect, it } from "vitest";
import {
  sendThreadInputPayloadSchema,
  sendThreadInputPortableSchema,
  startThreadPayloadSchema,
  remoteThreadCommandSchema,
} from "./thread";

const config = { model: "gpt-5.5" };

describe("automaticPrompt on the thread input and launch payloads", () => {
  const send = { threadId: "t1", prompt: "Continue where you left off.", config };
  const start = {
    threadId: "t1",
    projectLocation: { kind: "windows" as const, path: "C:\\repo" },
    agentKind: "codex",
    config,
    prompt: "Continue where the previous provider left off.",
    initialSize: { cols: 80, rows: 24 },
  };

  it("parses a send with and without the field, and keeps its value", () => {
    expect(sendThreadInputPayloadSchema.parse(send)).not.toHaveProperty("automaticPrompt");
    expect(sendThreadInputPortableSchema.parse(send)).not.toHaveProperty("automaticPrompt");
    expect(sendThreadInputPayloadSchema.parse({ ...send, automaticPrompt: true })).toMatchObject({
      automaticPrompt: true,
    });
    expect(sendThreadInputPortableSchema.parse({ ...send, automaticPrompt: false })).toMatchObject({
      automaticPrompt: false,
    });
  });

  it("parses a start with and without the field, and keeps its value", () => {
    expect(startThreadPayloadSchema.parse(start)).not.toHaveProperty("automaticPrompt");
    expect(startThreadPayloadSchema.parse({ ...start, automaticPrompt: true })).toMatchObject({
      automaticPrompt: true,
    });
  });

  it("parses the remote start command with and without the field", () => {
    const command = {
      kind: "start" as const,
      threadId: "t1",
      projectId: "p1",
      agentKind: "codex",
      config,
      prompt: "Continue where you left off.",
    };
    expect(remoteThreadCommandSchema.parse(command)).not.toHaveProperty("automaticPrompt");
    expect(remoteThreadCommandSchema.parse({ ...command, automaticPrompt: true })).toMatchObject({
      automaticPrompt: true,
    });
  });

  it("rejects a non-boolean mark", () => {
    expect(
      sendThreadInputPayloadSchema.safeParse({ ...send, automaticPrompt: "yes" }).success,
    ).toBe(false);
  });
});
