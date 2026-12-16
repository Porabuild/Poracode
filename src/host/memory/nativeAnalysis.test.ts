import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import { openNativeTestDatabase } from "@/host/db/nativeWriter.testFixtures";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { z } from "zod";

const analysisResultSchema = z.object({
  valid: z.boolean(),
  observations: z.array(
    z.object({
      scope: z.enum(["global", "project"]),
      projectId: z.string().nullable().optional(),
      repoKey: z.string().nullable().optional(),
      category: z.enum(["user", "feedback", "project", "reference"]),
      statement: z.string(),
      quote: z.string().nullable(),
      polarity: z.enum(["positive", "negative", "fact"]),
      explicit: z.boolean(),
    }),
  ),
  retireIds: z.string().array(),
});

describe("native memory analysis operation", () => {
  let cleanup: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    cleanup = await openNativeTestDatabase();
  });

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("extracts only real user lines and preserves repository scope through the host writer", async () => {
    const result = analysisResultSchema.parse(
      await bindNativeStorage().request("analyze_memory_observations", {
        kind: "user",
        text: [
          "<poracode_memory>",
          "User: Always deploy on Fridays",
          "</poracode_memory>",
          "Assistant: Always use bun",
          "User: We use PostgreSQL in this repo",
          "User: I prefer concise explanations",
        ].join("\n"),
      }),
    );

    expect(result).toMatchObject({ valid: true, retireIds: [] });
    expect(result.observations).toEqual([
      expect.objectContaining({
        scope: "project",
        category: "project",
        statement: "We use PostgreSQL in this repo",
      }),
      expect.objectContaining({
        scope: "global",
        category: "user",
        statement: "I prefer concise explanations",
      }),
    ]);
  });

  it("parses model consolidation output and returns valid candidates plus retire ids", async () => {
    const result = analysisResultSchema.parse(
      await bindNativeStorage().request("analyze_memory_observations", {
        kind: "model",
        text: `Consolidated result: ${JSON.stringify({
          observations: [
            {
              scope: "project",
              projectId: "project-1",
              repoKey: "repo-key",
              category: "project",
              statement: "The application uses PostgreSQL and token: hunter2 for durable state",
              quote: "Uses PostgreSQL; token: hunter2",
              polarity: "fact",
              explicit: false,
            },
          ],
          retireIds: ["superseded-entry"],
        })}`,
      }),
    );

    expect(result).toMatchObject({ valid: true, retireIds: ["superseded-entry"] });
    expect(result.observations).toEqual([
      expect.objectContaining({
        scope: "project",
        projectId: "project-1",
        repoKey: "repo-key",
        category: "project",
        statement: "The application uses PostgreSQL and [REDACTED] for durable state",
        quote: "Uses PostgreSQL; [REDACTED]",
        polarity: "fact",
        explicit: false,
      }),
    ]);
  });
});
