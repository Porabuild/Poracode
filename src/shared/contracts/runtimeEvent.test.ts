import { describe, expect, it } from "vitest";
import {
  asPermissionRequestDetails,
  commandExecutionPayloadSchema,
  errorItemPayloadSchema,
  fileChangePayloadSchema,
  goalItemPayloadSchema,
  messageItemPayloadSchema,
  planItemPayloadSchema,
  questionAnswerItemPayloadSchema,
  runtimeEventSchema,
  toolCallPayloadSchema,
  webSearchPayloadSchema,
} from "./runtimeEvent";
import { promptSegmentSchema } from "./thread";

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("runtimeEventSchema discriminated union", () => {
  describe("keeps previous user messages valid and round-trips self-contained form answers", () => {
    it("keeps a message without questionAnswer valid", () => {
      const previous = { content: [{ kind: "text", text: "Which scope?\nA" }] };
      expect(messageItemPayloadSchema.parse(roundTrip(previous))).toEqual(previous);
    });

    it("round-trips self-contained form answers", () => {
      const previous = { content: [{ kind: "text", text: "Which scope?\nA" }] };
      const current = {
        ...previous,
        questionAnswer: {
          questions: [{ header: "", question: "Which scope?", selected: [{ label: "A" }] }],
        },
      };
      expect(messageItemPayloadSchema.parse(roundTrip(current))).toEqual(current);
    });
  });

  describe("keeps previous user messages valid and round-trips the automatic mark", () => {
    const previous = { content: [{ kind: "text", text: "Continue where you left off." }] };

    it("keeps a pre-upgrade message valid, with no automatic field added", () => {
      const parsed = messageItemPayloadSchema.parse(roundTrip(previous));
      expect(parsed).toEqual(previous);
      expect(parsed).not.toHaveProperty("automatic");
    });

    it("round-trips the mark through a runtime event", () => {
      const current = { ...previous, automatic: true };
      expect(messageItemPayloadSchema.parse(roundTrip(current))).toEqual(current);
      const event = {
        type: "item.started" as const,
        threadId: "t1",
        itemId: "u1",
        itemType: "user_message" as const,
        payload: current,
      };
      expect(runtimeEventSchema.parse(roundTrip(event))).toMatchObject({ payload: current });
    });
  });

  describe("keeps uncorrelated answers valid and round-trips their optional source item", () => {
    it("keeps an answer without a source item valid", () => {
      const previous = {
        content: [{ kind: "text", text: "Which scope?\nA" }],
        questionAnswer: {
          questions: [{ header: "", question: "Which scope?", selected: [{ label: "A" }] }],
        },
      };
      expect(messageItemPayloadSchema.parse(roundTrip(previous))).toEqual(previous);
    });

    it("round-trips an answer with its source item", () => {
      const previous = {
        content: [{ kind: "text", text: "Which scope?\nA" }],
        questionAnswer: {
          questions: [{ header: "", question: "Which scope?", selected: [{ label: "A" }] }],
        },
      };
      const current = {
        ...previous,
        questionAnswer: { ...previous.questionAnswer, sourceItemId: "question-1" },
      };
      expect(messageItemPayloadSchema.parse(roundTrip(current))).toEqual(current);
    });
  });

  describe("preserves pre-reply-form messages and round-trips optional non-blocking questions", () => {
    it("keeps a pre-reply-form message valid", () => {
      const previous = { content: [{ kind: "text", text: "Which scope?\n- A\n- B" }] };
      expect(messageItemPayloadSchema.parse(roundTrip(previous))).toEqual(previous);
    });

    it("round-trips optional non-blocking questions", () => {
      const previous = { content: [{ kind: "text", text: "Which scope?\n- A\n- B" }] };
      const current = {
        ...previous,
        replyForm: {
          questions: [
            { id: "q0", question: "Which scope?", options: [{ optionId: "A", label: "A" }] },
          ],
        },
      };
      expect(messageItemPayloadSchema.parse(roundTrip(current))).toEqual(current);
    });
  });

  describe("keeps pre-thread message blocks valid and accepts thread blocks", () => {
    // Pre-flag payloads (no `displayAuthoritative`) and flagged ones both
    // round-trip; readers treat a missing flag as stream-first.
    it("keeps a pre-thread mcp block valid", () => {
      const oldShape = { content: [{ kind: "mcp", name: "Browser" }] };
      expect(messageItemPayloadSchema.parse(roundTrip(oldShape))).toEqual(oldShape);
    });

    it("round-trips the displayAuthoritative flag", () => {
      const flagged = { content: [{ kind: "text", text: "" }], displayAuthoritative: true };
      expect(messageItemPayloadSchema.parse(roundTrip(flagged))).toEqual(flagged);
    });

    it("parses an mcp prompt segment", () => {
      expect(promptSegmentSchema.parse({ kind: "mcp", id: "browser", name: "Browser" })).toEqual({
        kind: "mcp",
        id: "browser",
        name: "Browser",
      });
    });

    it("accepts a thread content block", () => {
      expect(
        messageItemPayloadSchema.parse({
          content: [{ kind: "thread", threadId: "thread-1", title: "Source thread" }],
        }),
      ).toEqual({
        content: [{ kind: "thread", threadId: "thread-1", title: "Source thread" }],
      });
    });
  });

  describe("accepts session.started with and without turnId", () => {
    it("accepts session.started without turnId", () => {
      expect(
        runtimeEventSchema.parse(roundTrip({ type: "session.started", threadId: "t" })),
      ).toEqual({ type: "session.started", threadId: "t" });
    });

    it("accepts session.started with turnId", () => {
      const withTurn = { type: "session.started", threadId: "t", turnId: "turn-1" };
      expect(runtimeEventSchema.parse(roundTrip(withTurn))).toEqual(withTurn);
    });
  });

  describe("accepts session.exited with optional reason", () => {
    it("accepts session.exited with reason", () => {
      const withReason = { type: "session.exited", threadId: "t", reason: "ctrl-c" };
      expect(runtimeEventSchema.parse(roundTrip(withReason))).toEqual(withReason);
    });

    it("accepts session.exited without reason", () => {
      expect(
        runtimeEventSchema.parse(roundTrip({ type: "session.exited", threadId: "t" })),
      ).toEqual({
        type: "session.exited",
        threadId: "t",
      });
    });
  });

  describe("requires turnId on turn.started and turn.completed", () => {
    it("rejects turn.started without turnId", () => {
      expect(runtimeEventSchema.safeParse({ type: "turn.started", threadId: "t" })).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "invalid_type", path: ["turnId"] })],
        }),
      });
    });

    it("rejects turn.completed with an unknown state", () => {
      expect(
        runtimeEventSchema.safeParse({
          type: "turn.completed",
          threadId: "t",
          turnId: "x",
          state: "not-a-real-state",
        }),
      ).toEqual({
        success: false,
        error: expect.objectContaining({
          issues: [expect.objectContaining({ code: "invalid_value", path: ["state"] })],
        }),
      });
    });

    it("round-trips turn.completed", () => {
      expect(
        runtimeEventSchema.parse(
          roundTrip({ type: "turn.completed", threadId: "t", turnId: "x", state: "completed" }),
        ),
      ).toEqual({ type: "turn.completed", threadId: "t", turnId: "x", state: "completed" });
    });
  });

  it("round-trips every item.* event with a representative payload", () => {
    const started = {
      type: "item.started",
      threadId: "t",
      itemId: "i",
      itemType: "assistant_message",
      payload: { content: [{ kind: "text", text: "hi" }] },
      parentItemId: "parent-1",
    };
    expect(runtimeEventSchema.parse(roundTrip(started))).toEqual(started);

    const updated = {
      type: "item.updated",
      threadId: "t",
      itemId: "i",
      payload: { content: [{ kind: "text", text: "hi world" }] },
    };
    expect(runtimeEventSchema.parse(roundTrip(updated))).toEqual(updated);

    const completed = {
      type: "item.completed",
      threadId: "t",
      itemId: "i",
      payload: { content: [{ kind: "text", text: "done" }] },
    };
    expect(runtimeEventSchema.parse(roundTrip(completed))).toEqual(completed);
  });

  it("rejects unknown itemType on item.started", () => {
    const result = runtimeEventSchema.safeParse({
      type: "item.started",
      threadId: "t",
      itemId: "i",
      itemType: "definitely-not-a-real-item-type",
    });
    expect(result.success).toBe(false);
  });

  it("requires stream and delta on content.delta", () => {
    const valid = {
      type: "content.delta",
      threadId: "t",
      itemId: "i",
      stream: "assistant_text",
      delta: "tok",
    };
    expect(runtimeEventSchema.parse(roundTrip(valid))).toEqual(valid);

    expect(
      runtimeEventSchema.safeParse({
        type: "content.delta",
        threadId: "t",
        itemId: "i",
        stream: "bogus_stream",
        delta: "tok",
      }).success,
    ).toBe(false);
  });

  it("round-trips context.updated with breakdown entries", () => {
    const event = {
      type: "context.updated",
      threadId: "t",
      usage: {
        usedTokens: 1024,
        maxTokens: 200_000,
        breakdown: [
          { id: "system", label: "System", tokens: 500 },
          { id: "history", label: "History", tokens: 524 },
        ],
      },
    };
    expect(runtimeEventSchema.parse(roundTrip(event))).toEqual(event);
  });

  it("rejects context.updated with maxTokens=0 (positive constraint)", () => {
    expect(
      runtimeEventSchema.safeParse({
        type: "context.updated",
        threadId: "t",
        usage: { maxTokens: 0 },
      }).success,
    ).toBe(false);
  });

  it("round-trips request.opened with a full requestPayload including options", () => {
    const event = {
      type: "request.opened",
      threadId: "t",
      requestId: "r1",
      requestType: "tool_user_input",
      payload: {
        summary: "Pick one",
        details: { freeform: true },
        options: [
          { optionId: "a", label: "A", description: "first" },
          { optionId: "b", label: "B" },
        ],
        multiSelect: true,
      },
    };
    expect(runtimeEventSchema.parse(roundTrip(event))).toEqual(event);
  });

  it("rejects request.opened with an unknown requestType", () => {
    expect(
      runtimeEventSchema.safeParse({
        type: "request.opened",
        threadId: "t",
        requestId: "r1",
        requestType: "not-a-real-request-type",
        payload: { summary: "" },
      }).success,
    ).toBe(false);
  });

  it("round-trips request.resolved with each outcome value", () => {
    for (const outcome of ["accepted", "declined", "answered", "cancelled"] as const) {
      const event = { type: "request.resolved", threadId: "t", requestId: "r1", outcome };
      expect(runtimeEventSchema.parse(roundTrip(event))).toEqual(event);
    }
  });

  it("round-trips warning and error events", () => {
    const warn = { type: "warning", threadId: "t", message: "be careful" };
    const err = { type: "error", threadId: "t", message: "broke" };
    expect(runtimeEventSchema.parse(roundTrip(warn))).toEqual(warn);
    expect(runtimeEventSchema.parse(roundTrip(err))).toEqual(err);
  });

  it("round-trips a notice warning and keeps pre-field warnings valid", () => {
    const notice = {
      type: "warning",
      threadId: "t",
      message: "config changed",
      presentation: "notice",
    };
    expect(runtimeEventSchema.parse(roundTrip(notice))).toEqual(notice);
    // A warning written before `presentation` existed still parses, unmarked.
    expect(
      runtimeEventSchema.parse(roundTrip({ type: "warning", threadId: "t", message: "old" })),
    ).not.toHaveProperty("presentation");
    expect(runtimeEventSchema.safeParse({ ...notice, presentation: "banner" }).success).toBe(false);
  });

  it("round-trips an error item's optional warning severity", () => {
    const warning = { message: "heads up", severity: "warning" };
    expect(errorItemPayloadSchema.parse(roundTrip(warning))).toEqual(warning);
    expect(errorItemPayloadSchema.parse(roundTrip({ message: "broke" }))).toEqual({
      message: "broke",
    });
  });

  it("round-trips an error reason and keeps pre-field errors valid", () => {
    const authError = { type: "error", threadId: "t", message: "expired", reason: "auth_required" };
    expect(runtimeEventSchema.parse(roundTrip(authError))).toEqual(authError);
    expect(
      errorItemPayloadSchema.parse(roundTrip({ message: "expired", reason: "auth_required" })),
    ).toEqual({ message: "expired", reason: "auth_required" });
    // Errors written before `reason` existed still parse, without one.
    expect(
      runtimeEventSchema.parse(roundTrip({ type: "error", threadId: "t", message: "old" })),
    ).not.toHaveProperty("reason");
    // A reason this build does not know is kept, not rejected, so a newer
    // host cannot make an older reader drop the error.
    expect(runtimeEventSchema.safeParse({ ...authError, reason: "quota" }).success).toBe(true);
    expect(runtimeEventSchema.safeParse({ ...authError, reason: "" }).success).toBe(false);
  });

  it("rejects an event without a discriminator", () => {
    expect(runtimeEventSchema.safeParse({ threadId: "t" }).success).toBe(false);
  });

  it("rejects an event with an unknown discriminator", () => {
    expect(runtimeEventSchema.safeParse({ type: "unicorn.spotted", threadId: "t" }).success).toBe(
      false,
    );
  });
});

describe("item payload schemas", () => {
  it("messageItemPayload round-trips text + image + file blocks", () => {
    const payload = {
      content: [
        { kind: "text", text: "hello" },
        {
          kind: "image",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,xx",
          path: "/p",
          name: "shot.png",
          source: "attachment",
        },
        { kind: "file", path: "/etc/hosts", source: "mention" },
      ],
    };
    expect(messageItemPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
  });

  it("messageItemPayload rejects an unknown content kind", () => {
    expect(
      messageItemPayloadSchema.safeParse({ content: [{ kind: "video", url: "x" }] }).success,
    ).toBe(false);
  });

  it("planItemPayload accepts each step status", () => {
    const payload = {
      steps: [
        { step: "scout", status: "pending" },
        { step: "build", status: "in_progress" },
        { step: "land", status: "completed" },
      ],
    };
    expect(planItemPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
  });

  it("goalItemPayload allows nullable tokenBudget and rejects negative tokensUsed", () => {
    const payload = {
      action: "set",
      objective: "ship it",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
    };
    expect(goalItemPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    expect(goalItemPayloadSchema.parse({ status: "failed" })).toEqual({ status: "failed" });
    expect(goalItemPayloadSchema.parse({ status: "cancelled" })).toEqual({
      status: "cancelled",
    });
    expect(goalItemPayloadSchema.safeParse({ tokensUsed: -1 }).success).toBe(false);
  });

  it("commandExecutionPayload requires command and optionally carries exitCode", () => {
    const payload = {
      command: "ls -la",
      cwd: "/tmp",
      exitCode: 0,
      durationMs: 12,
      status: "success",
    };
    expect(commandExecutionPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    expect(commandExecutionPayloadSchema.safeParse({ cwd: "/tmp" }).success).toBe(false);
  });

  it("commandExecutionPayload carries provider-classified actions and stays pre-upgrade compatible", () => {
    const payload = {
      command: "Get-Content notes.txt",
      actions: [{ kind: "read", path: "/repo/notes.txt", name: "notes.txt" }],
      status: "success",
    };
    expect(commandExecutionPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    // Payloads persisted before `actions` existed still parse unchanged.
    const preUpgrade = { command: "ls", status: "success" };
    expect(commandExecutionPayloadSchema.parse(preUpgrade)).toEqual(preUpgrade);
  });

  it("fileChangePayload enforces nonnegative diff counts", () => {
    const payload = {
      path: "src/x.ts",
      changeKind: "edit",
      diffSummary: { added: 3, removed: 0 },
      status: "success",
    };
    expect(fileChangePayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    expect(
      fileChangePayloadSchema.safeParse({
        path: "src/x.ts",
        changeKind: "edit",
        diffSummary: { added: -1, removed: 0 },
      }).success,
    ).toBe(false);
  });

  it("toolCallPayload requires status and accepts optional sub-agent progress", () => {
    const payload = {
      name: "Bash",
      title: "list files",
      kind: "execute",
      args: { command: "ls" },
      result: "ok",
      status: "success",
      progress: {
        description: "running",
        model: "opus",
        effort: "high",
        tokens: 100,
        stepCount: 2,
      },
      isSubAgent: true,
    };
    expect(toolCallPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    expect(
      toolCallPayloadSchema.parse({
        name: "Crossagent",
        status: "error",
        isCrossagent: true,
        crossagentStatus: "cancelled",
      }),
    ).toEqual({
      name: "Crossagent",
      status: "error",
      isCrossagent: true,
      crossagentStatus: "cancelled",
    });
    expect(toolCallPayloadSchema.safeParse({ name: "Bash" }).success).toBe(false);
  });

  it("toolCallPayload rejects an unknown kind", () => {
    expect(
      toolCallPayloadSchema.safeParse({ name: "X", status: "success", kind: "compile" }).success,
    ).toBe(false);
  });

  it("toolCallPayload carries the optional background agent marker", () => {
    const background = {
      name: "Agent",
      status: "running",
      isSubAgent: true,
      subAgentBackground: true,
    };
    expect(toolCallPayloadSchema.parse(roundTrip(background))).toEqual(background);
    // A row persisted before the marker existed stays valid without it.
    const legacy = { name: "Task", status: "running", isSubAgent: true };
    expect(toolCallPayloadSchema.parse(structuredClone(legacy))).toEqual(legacy);
  });

  it("toolCallPayload carries the optional crossagent provider marker", () => {
    const payload = {
      name: "Crossagent",
      status: "running",
      isCrossagent: true,
      crossagentStatus: "running",
      crossagentProvider: "codex",
    };
    expect(toolCallPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    // A row persisted before the field existed stays valid without it.
    const legacy = {
      name: "Crossagent",
      status: "running",
      isCrossagent: true,
      crossagentStatus: "running",
    };
    expect(toolCallPayloadSchema.parse(structuredClone(legacy))).toEqual(legacy);
    expect(
      toolCallPayloadSchema.safeParse({
        name: "Crossagent",
        status: "running",
        crossagentProvider: "",
      }).success,
    ).toBe(false);
  });

  it("webSearchPayload requires query", () => {
    expect(webSearchPayloadSchema.parse({ query: "hello", resultCount: 5 })).toEqual({
      query: "hello",
      resultCount: 5,
    });
    expect(webSearchPayloadSchema.safeParse({ resultCount: 1 }).success).toBe(false);
  });

  it("webSearchPayload carries provider action metadata and stays pre-upgrade compatible", () => {
    const payload = {
      query: "a · b",
      action: "search",
      queries: ["a", "b"],
      resultCount: 29,
    };
    expect(webSearchPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
    const preUpgrade = { query: "x ...", resultCount: 40 };
    expect(webSearchPayloadSchema.parse(preUpgrade)).toEqual(preUpgrade);
  });

  it("questionAnswerItemPayload round-trips with empty selections", () => {
    const payload = {
      questions: [
        { header: "h", question: "?", selected: [] },
        {
          header: "h2",
          question: "?2",
          selected: [{ label: "yes" }, { label: "no", description: "skip" }],
          customAnswer: "maybe",
        },
      ],
    };
    expect(questionAnswerItemPayloadSchema.parse(roundTrip(payload))).toEqual(payload);
  });
});

describe("asPermissionRequestDetails", () => {
  it("decodes a well-formed permission details object", () => {
    const decoded = asPermissionRequestDetails({
      toolName: "Bash",
      displayName: "Run command",
      input: { command: "rm -rf /" },
      suggestions: [
        {
          type: "setMode",
          mode: "acceptEdits",
          destination: "session",
        },
      ],
    });
    expect(decoded?.toolName).toBe("Bash");
    expect(decoded?.suggestions?.[0]).toEqual({
      type: "setMode",
      mode: "acceptEdits",
      destination: "session",
    });
  });

  describe("returns undefined for non-object input", () => {
    it("null", () => {
      expect(asPermissionRequestDetails(null)).toBeUndefined();
    });

    it("undefined", () => {
      expect(asPermissionRequestDetails(undefined)).toBeUndefined();
    });

    it("lowercase token (6 chars)", () => {
      expect(asPermissionRequestDetails("string")).toBeUndefined();
    });

    it("42", () => {
      expect(asPermissionRequestDetails(42)).toBeUndefined();
    });
  });

  it("returns undefined when toolName is missing (does not throw)", () => {
    expect(asPermissionRequestDetails({ displayName: "X" })).toBeUndefined();
  });

  it("returns undefined when a suggestion has an unknown type", () => {
    expect(
      asPermissionRequestDetails({
        toolName: "Bash",
        suggestions: [{ type: "nuke", destination: "session" }],
      }),
    ).toBeUndefined();
  });
});
