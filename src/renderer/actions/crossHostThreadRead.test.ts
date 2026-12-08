import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedRuntimeItem } from "@/shared/ipc/schemas";
import { RemoteClientError, RemoteDesktopClient, type RemoteFetch } from "@/shared/remote/client";
import {
  encodePortableCrossHostThreadReference,
  type AppCrossHostThreadReadRequest,
} from "@/shared/contracts/appCrossHostThreadRead";

const mocks = vi.hoisted(() => ({
  paired: true,
  online: true,
  current: true,
  read: vi.fn<
    (input: {
      beforePosition?: number;
      expectedSourceHostId?: string;
      limit?: number;
      requireBounded?: true;
      signal?: AbortSignal;
    }) => Promise<unknown>
  >(),
}));

import {
  readCrossHostThread as readManagedCrossHostThread,
  readCrossHostThreadFromSource,
  rememberManagedCrossHostThreadRead,
} from "./crossHostThreadRead";

const readCrossHostThread = (request: AppCrossHostThreadReadRequest) =>
  readManagedCrossHostThread({ ...request, receivingThreadId: "target" });

function source() {
  const client = {
    boundedThreadConversationItems: mocks.read,
  } as unknown as RemoteDesktopClient;
  return {
    hostId: "source",
    isConnected: () => mocks.online && mocks.paired,
    isCurrent: () => mocks.current && mocks.paired,
    withClient: <Result>(run: (client: RemoteDesktopClient) => Promise<Result>) => run(client),
  };
}

const threadId = encodePortableCrossHostThreadReference({
  sourceHostId: "owner",
  sourceThreadId: "source",
  grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
});
function item(id: string, type: string, text: string): PersistedRuntimeItem {
  return {
    id,
    type,
    state: "completed",
    streams: {},
    payload: { content: [{ kind: "text", text }] },
  };
}

beforeEach(() => {
  mocks.paired = true;
  mocks.online = true;
  mocks.current = true;
  mocks.read.mockReset();
  rememberManagedCrossHostThreadRead(threadId, "target", source());
});

describe("readCrossHostThread", () => {
  it("refuses an unregistered receiving thread even for an otherwise valid reference", async () => {
    await expect(
      readManagedCrossHostThread({ version: 1, threadId, receivingThreadId: "other" }),
    ).rejects.toThrow("unavailable");
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("uses one fenced source page per call, preserving order and independent cursors", async () => {
    mocks.read.mockResolvedValueOnce({
      reads: "bounded-v1",
      nextCursor: 5,
      items: [item("5", "user_message", "next"), item("7", "assistant_message", "latest")],
    });
    const latest = await readCrossHostThread({ version: 1, threadId, limit: 2 });
    expect(latest).toMatchObject({
      threadId,
      messageCount: 2,
      nextCursor: 5,
      items: [
        { itemId: "5", text: "next" },
        { itemId: "7", text: "latest" },
      ],
    });
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(mocks.read.mock.calls[0]?.[0]).toMatchObject({
      limit: 2,
      expectedSourceHostId: "owner",
    });
    mocks.read.mockResolvedValueOnce({
      reads: "bounded-v1",
      nextCursor: null,
      items: [item("1", "user_message", "first"), item("3", "assistant_message", "answer")],
    });
    const older = await readCrossHostThread({
      version: 1,
      threadId,
      limit: 2,
      before: latest.nextCursor!,
    });
    expect(older.items.map((row) => row.itemId)).toEqual(["1", "3"]);
    expect(older.nextCursor).toBeUndefined();
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.read.mock.calls[1]?.[0]).toMatchObject({
      beforePosition: 5,
      requireBounded: true,
    });
    expect(mocks.read.mock.calls.every(([input]) => !("noticesCapable" in input))).toBe(true);
    mocks.read.mockResolvedValueOnce({
      reads: "bounded-v1",
      nextCursor: null,
      items: [item("8", "user_message", "added after send")],
    });
    const updated = await readCrossHostThread({ version: 1, threadId, limit: 1 });
    expect(updated.items[0]).toMatchObject({ itemId: "8", text: "added after send" });
  });

  it("refuses a connection to a different source host before reading", async () => {
    const fetch = vi.fn<RemoteFetch>();
    const client = new RemoteDesktopClient("http://localhost", "token", fetch);
    vi.spyOn(client, "environment").mockResolvedValue({ desktopId: "other-host" } as never);
    rememberManagedCrossHostThreadRead(threadId, "target", {
      ...source(),
      withClient: (run) => run(client),
    });
    await expect(readCrossHostThread({ version: 1, threadId })).rejects.toMatchObject({
      code: "host_identity_mismatch",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rechecks the host identity if the registered source supplies a new client", async () => {
    const first = new RemoteDesktopClient(
      "http://localhost",
      "token",
      async () =>
        new Response(JSON.stringify({ reads: "bounded-v1", items: [], nextCursor: null })),
    );
    vi.spyOn(first, "environment").mockResolvedValue({
      desktopId: "owner",
      capabilities: { threadConversationReads: { versions: [1] } },
    } as never);
    const fetchReplacement = vi.fn<RemoteFetch>();
    const replacement = new RemoteDesktopClient("http://localhost", "token", fetchReplacement);
    const replacementEnvironment = vi
      .spyOn(replacement, "environment")
      .mockResolvedValue({ desktopId: "other-host" } as never);
    let client = first;
    const registered = {
      hostId: "source",
      isConnected: () => true,
      isCurrent: () => true,
      withClient: <Result>(run: (value: RemoteDesktopClient) => Promise<Result>) => run(client),
    };
    await readCrossHostThreadFromSource({ version: 1, threadId }, registered);
    client = replacement;
    await expect(
      readCrossHostThreadFromSource({ version: 1, threadId }, registered),
    ).rejects.toMatchObject({
      code: "host_identity_mismatch",
    });
    expect(replacementEnvironment).toHaveBeenCalledOnce();
    expect(fetchReplacement).not.toHaveBeenCalled();
  });

  it("omits the cursor when the conversation route proves there is no older message", async () => {
    mocks.read.mockResolvedValueOnce({
      reads: "bounded-v1",
      nextCursor: null,
      items: [item("5", "user_message", "latest")],
    });
    const first = await readCrossHostThread({ version: 1, threadId, limit: 1 });
    expect(first.nextCursor).toBeUndefined();
    expect(first.items.map((row) => row.itemId)).toEqual(["5"]);
    expect(mocks.read).toHaveBeenCalledOnce();
  });

  it("propagates a conversation page refused by the bounded client", async () => {
    mocks.read.mockRejectedValue(
      new RemoteClientError("invalid page", 500, "bounded_read_protocol_error"),
    );
    await expect(readCrossHostThread({ version: 1, threadId })).rejects.toMatchObject({
      code: "500",
    });
  });

  it("refuses malformed, unpaired, disconnected, and legacy hosts", async () => {
    await expect(readCrossHostThread({ version: 1, threadId: "remote::thread:x" })).rejects.toThrow(
      "Invalid",
    );
    mocks.paired = false;
    await expect(readCrossHostThread({ version: 1, threadId })).rejects.toThrow("not connected");
    mocks.paired = true;
    mocks.online = false;
    await expect(readCrossHostThread({ version: 1, threadId })).rejects.toThrow("not connected");
    mocks.online = true;
    mocks.read.mockRejectedValue(
      new RemoteClientError("unsupported", 501, "thread_conversation_reads_unsupported"),
    );
    await expect(readCrossHostThread({ version: 1, threadId })).rejects.toThrow("too old");
  });

  it.each([
    [401, "refused access"],
    [403, "refused access"],
    [404, "no longer exists"],
    [409, "could not provide complete"],
  ])("reports source HTTP %s without leaking transport details", async (status, message) => {
    mocks.read.mockRejectedValue(new RemoteClientError("token=private", status, "missing_scope"));
    const error: unknown = await readCrossHostThread({ version: 1, threadId }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(message);
    expect(String(error)).not.toContain("private");
  });

  it("propagates a refused cursor and detects a host that disconnects during a read", async () => {
    mocks.read.mockRejectedValueOnce(
      new RemoteClientError("invalid cursor", 500, "bounded_read_protocol_error"),
    );
    await expect(readCrossHostThread({ version: 1, threadId, before: 5 })).rejects.toMatchObject({
      code: "500",
    });
    mocks.read.mockImplementation(async () => {
      mocks.current = false;
      return { reads: "bounded-v1", items: [], nextCursor: null };
    });
    await expect(readCrossHostThread({ version: 1, threadId })).rejects.toThrow(
      "disconnected during",
    );
  });

  it("aborts the source HTTP read when the relay is cancelled", async () => {
    mocks.read.mockImplementation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const controller = new AbortController();
    const pending = readCrossHostThreadFromSource(
      { version: 1, threadId },
      source(),
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });
});
