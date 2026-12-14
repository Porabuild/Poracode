import { describe, expect, it } from "vitest";
import {
  formatTranscriptToolResultContent,
  pairTranscriptToolCallResults,
  parseTranscriptSteps,
  transcriptToolCallKey,
} from "./acpSubagentTranscripts";

describe("parseTranscriptSteps", () => {
  it("decodes JSON-stringified tool arguments from the short transcript fallback", () => {
    const raw = `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("git status --short"),
            WaitMsBeforeAsync: JSON.stringify(5000),
            IsDaemon: JSON.stringify(true),
          },
        },
        {
          name: "update_steps",
          args: {
            steps: JSON.stringify([{ status: "done", title: "Inspect" }]),
          },
        },
      ],
    })}\n`;
    const steps = parseTranscriptSteps(raw, { decodeStringifiedArgs: true });
    expect(steps[0]?.tool_calls).toEqual([
      {
        name: "run_command",
        args: { CommandLine: "git status --short", WaitMsBeforeAsync: "5000", IsDaemon: "true" },
      },
      {
        name: "update_steps",
        args: { steps: [{ status: "done", title: "Inspect" }] },
      },
    ]);
  });

  it("keeps plain legacy string arguments that look like JSON scalars", () => {
    const raw = `${JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "run_command",
          args: { CommandLine: "true", Cwd: "123" },
        },
      ],
    })}\n`;
    const steps = parseTranscriptSteps(raw, { decodeStringifiedArgs: true });
    expect(steps[0]?.tool_calls?.[0]?.args).toEqual({
      CommandLine: "true",
      Cwd: "123",
    });
  });
});

describe("pairTranscriptToolCallResults", () => {
  it("pairs each planner tool call with its following result step", () => {
    const steps = parseTranscriptSteps(
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-14T18:12:24Z",
          tool_calls: [
            { name: "run_command", args: { CommandLine: "pwd" } },
            { name: "read_file", args: { Path: "a.ts" } },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          exit_code: 0,
          created_at: "2026-12-14T18:12:28Z",
          content: "Created At: now\nCompleted At: now\nCommand output:\n/w",
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "ERROR",
          content:
            "Created At: now\nCompleted At: now\nEncountered error in step execution: file does not exist",
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const paired = pairTranscriptToolCallResults(steps);
    expect(paired.byCallKey.get(transcriptToolCallKey(1, 0))).toMatchObject({
      failed: false,
      exitCode: 0,
      createdAt: Date.parse("2026-12-14T18:12:28Z"),
    });
    expect(paired.byCallKey.get(transcriptToolCallKey(1, 1))).toMatchObject({
      failed: true,
    });
    expect(paired.byResultStepIndex.get(3)?.plannerStepIndex).toBe(1);
    expect(paired.byResultStepIndex.get(3)?.callIndex).toBe(1);
  });

  it("pairs a contiguous result prefix and treats RUNNING background receipts as results", () => {
    const steps = parseTranscriptSteps(
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "run_command", args: { CommandLine: "sleep 10" } },
            { name: "read_file", args: { Path: "b.ts" } },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "RUNNING",
          content: "Created At: now\nTool is running as a background task with task id: task-1",
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const paired = pairTranscriptToolCallResults(steps);
    expect(paired.byCallKey.get(transcriptToolCallKey(1, 0))).toMatchObject({
      failed: false,
      content: "Created At: now\nTool is running as a background task with task id: task-1",
    });
    expect(paired.byCallKey.has(transcriptToolCallKey(1, 1))).toBe(false);
  });
});

describe("formatTranscriptToolResultContent", () => {
  it("strips transcript timing headers and the harness error prefix", () => {
    expect(
      formatTranscriptToolResultContent(
        "Created At: 2026-12-14T18:12:28Z\nCompleted At: 2026-12-14T18:12:29Z\nShowing lines 1-2 of 2\n1: a\n2: b",
        false,
      ),
    ).toBe("Showing lines 1-2 of 2\n1: a\n2: b");
    expect(
      formatTranscriptToolResultContent(
        "Created At: 2026-12-14T18:12:28Z\nCompleted At: 2026-12-14T18:12:29Z\nEncountered error in step execution: file does not exist",
        true,
      ),
    ).toBe("file does not exist");
    expect(formatTranscriptToolResultContent("Created At: now\n", false)).toBeUndefined();
  });
});
