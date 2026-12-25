import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { useAppStore } from "@/renderer/state/appStore";
import { dispatchHostThreadReorder } from "../hostCatalogReorder";
import {
  managedRootOrderGenerationFor,
  managedRootOrderIntentInFlightFor,
} from "./managedRootOrderFence";
import {
  activate,
  getSqlite,
  hostManualThreadOrder,
  rootThreads,
  seedThread,
  setupManagedRootFixture,
  teardownManagedRootFixture,
} from "./managedRootFixture";

beforeEach(setupManagedRootFixture);
afterEach(teardownManagedRootFixture);

it("retries failed order recovery when membership removes its anchor during the page walk", async () => {
  getSqlite().transaction(() => {
    for (let index = 0; index < 250; index += 1) {
      seedThread(`t-${index.toString(16).padStart(4, "0")}`);
    }
  })();
  const inventory = Promise.withResolvers<void>();
  const recoveryPage = Promise.withResolvers<void>();
  const recoveryHeld = Promise.withResolvers<void>();
  const paintPage = Promise.withResolvers<void>();
  const paintHeld = Promise.withResolvers<void>();
  let holdWalks = false;
  let walksReleased = false;
  const originalPage = RemoteDesktopClient.prototype.boundedThreadListPage;
  const pages = vi
    .spyOn(RemoteDesktopClient.prototype, "boundedThreadListPage")
    .mockImplementation(async function (this: RemoteDesktopClient, options) {
      if (options?.mode === "inventory") await inventory.promise;
      if (walksReleased && options?.mode === "page" && !options.cursor) {
        // The fresh page-1 paint after the deletion is starting. Deliver the
        // recovery's final page now, so its refresh request lands while that
        // paint is in flight and the two cannot coalesce.
        recoveryPage.resolve();
      }
      const result = await originalPage.call(this, options);
      // The refusal starts two walks: the command's catch-up paint and the order
      // recovery, which continues from a shell snapshot. Park the paint at its
      // second page and the recovery, fully read, at its final page. Either one
      // can get there first.
      if (
        holdWalks &&
        options?.mode === "page" &&
        options.cursor &&
        !("threadsNextCursor" in options.after!) &&
        result.negotiation === "bounded"
      ) {
        if (result.page.nextCursor === null) {
          recoveryHeld.resolve();
          await recoveryPage.promise;
        } else {
          paintHeld.resolve();
          await paintPage.promise;
        }
      }
      return result;
    });
  const membership = vi.spyOn(RemoteDesktopClient.prototype, "boundedCatalogMembership");
  const commands = vi.spyOn(RemoteDesktopClient.prototype, "sendThreadCommand");
  try {
    await activate();
    // Let the initial manual paint finish while the independent inventory walk
    // remains held. The anchor is on page 1, in the inventory's known-before set.
    await vi.waitFor(() => expect(managedRootOrderGenerationFor("threads")).toBeGreaterThan(2), {
      timeout: 10_000,
    });
    expect(rootThreads().map((thread) => thread.id)).toEqual(hostManualThreadOrder());
    expect(rootThreads()).toHaveLength(251);
    await vi.waitFor(() =>
      expect(pages.mock.calls.some(([options]) => options?.mode === "inventory")).toBe(true),
    );

    useAppStore.setState((state) => ({ threads: [...state.threads].reverse() }));
    getSqlite().prepare("DELETE FROM threads WHERE id = 't-0030'").run();
    const authoritative = hostManualThreadOrder();
    holdWalks = true;
    expect(
      dispatchHostThreadReorder({
        threadId: "t-0000",
        targetThreadId: "t-0030",
        placement: "after",
        paint: () => {},
      }),
    ).toBe(true);
    // The deletion must be confirmed while the catch-up paint is mid-walk. A
    // paint still waiting for page 1 would restart before the release below.
    await Promise.all([recoveryHeld.promise, paintHeld.promise]);
    expect(commands).toHaveBeenCalledTimes(1);
    await expect(commands.mock.results[0]!.value).rejects.toMatchObject({
      status: 404,
      code: "thread_not_found",
    });
    expect(managedRootOrderIntentInFlightFor("threads")).toBe(false);
    const generation = managedRootOrderGenerationFor("threads");
    const optimisticOrder = rootThreads().map((thread) => thread.id);

    // Complete real inventory + membership HTTP reads while both walks' real
    // continuation responses are held. No synthetic row removal or event.
    inventory.resolve();
    await vi.waitFor(() => expect(rootThreads().some((row) => row.id === "t-0030")).toBe(false), {
      timeout: 10_000,
    });
    expect(membership.mock.calls.some(([request]) => request.threadIds?.includes("t-0030"))).toBe(
      true,
    );
    expect(managedRootOrderGenerationFor("threads")).toBe(generation);
    expect(rootThreads().map((thread) => thread.id)).toEqual(
      optimisticOrder.filter((id) => id !== "t-0030"),
    );
    expect(rootThreads().map((thread) => thread.id)).not.toEqual(authoritative);

    holdWalks = false;
    walksReleased = true;
    paintPage.resolve();
    await vi.waitFor(
      () => expect(rootThreads().map((thread) => thread.id)).toEqual(authoritative),
      { timeout: 10_000 },
    );
    // The deletion supersedes the host command's old catch-up paint. The
    // refused recovery then requests another walk, superseding the fresh one.
    // It does not resend the rejected relative command.
    await vi.waitFor(
      () =>
        expect(
          pages.mock.calls.filter(([options]) => options?.mode === "page" && !options.cursor),
        ).toHaveLength(3),
      { timeout: 10_000 },
    );
    expect(commands).toHaveBeenCalledTimes(1);
    expect(new Set(rootThreads().map((thread) => thread.id)).size).toBe(250);
  } finally {
    holdWalks = false;
    walksReleased = false;
    inventory.resolve();
    paintPage.resolve();
    recoveryPage.resolve();
  }
}, 30_000);
