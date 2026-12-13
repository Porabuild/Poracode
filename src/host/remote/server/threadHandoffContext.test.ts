import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { closeDatabase, initDatabase } from "@/host/db/connection";
import { dbUpsertProject, dbUpsertThread } from "@/host/db/projectsThreads";
import { dbReplaceThreadRuntimeSnapshot } from "@/host/db/runtimeItems";
import { nativeBindingEnv, testThread } from "@/host/db/runtimeItems.testFixtures";
import { readBoundedTranscript } from "@/host/db/asyncWrites";

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  return { ...actual, readBoundedTranscript: vi.fn<typeof actual.readBoundedTranscript>() };
});

import { readThreadTranscriptItems } from "./threadHandoffContext";

const THREAD_ID = "thread-1";
const project: Project = {
  id: "project-1",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(async () => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  initDatabase(":memory:");
  dbUpsertProject(project, 0);
  dbUpsertThread({ ...testThread(), id: THREAD_ID, projectId: project.id } as Thread, 0);
  await dbReplaceThreadRuntimeSnapshot(
    THREAD_ID,
    [
      {
        id: "u1",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "First request" }] },
        streams: {},
      },
      {
        id: "a1",
        type: "assistant_message",
        state: "completed",
        payload: {},
        streams: { assistant_text: "First answer" },
      },
    ],
    [],
    null,
  );
  vi.mocked(readBoundedTranscript).mockReset();
});

afterEach(() => {
  closeDatabase();
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
});

describe("readThreadTranscriptItems", () => {
  it("falls back to the TypeScript read when no writer child is active", async () => {
    vi.mocked(readBoundedTranscript).mockResolvedValue(null);

    const items = await readThreadTranscriptItems(THREAD_ID, 10_000);

    expect(items.map((item) => item.id)).toEqual(["u1", "a1"]);
    expect(readBoundedTranscript).toHaveBeenCalledWith(THREAD_ID, 10_000);
  });

  it("prefers the writer's bounded slice when the writer is ready", async () => {
    vi.mocked(readBoundedTranscript).mockResolvedValue({
      items: [
        {
          id: "rust-1",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "From the Rust reader" },
        },
      ],
      totalItems: 2,
      truncated: true,
      totalChars: 120,
    });

    const items = await readThreadTranscriptItems(THREAD_ID, 10_000);

    expect(items.map((item) => item.id)).toEqual(["rust-1"]);
  });

  it("falls back when the writer returns no rows for a non-empty thread", async () => {
    vi.mocked(readBoundedTranscript).mockResolvedValue({
      items: [],
      totalItems: 2,
      truncated: true,
      totalChars: 0,
    });

    const items = await readThreadTranscriptItems(THREAD_ID, 10);

    expect(items.map((item) => item.id)).toEqual(["u1", "a1"]);
  });
});
