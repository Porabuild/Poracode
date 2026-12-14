import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  registerLocalStoragePressureRelief,
  resetLocalStoragePressureReliefsForTest,
} from "@/renderer/utils/localStorage";
import { createComposerDraftStorage } from "./composerDraftStorage";
import type { DraftContent } from "./slices/types";

const content: DraftContent = {
  segments: [{ kind: "text", content: "Unsent 日本語\nsecond line" }],
  attachments: [
    {
      id: "image",
      path: "/saved/image.png",
      name: "image.png",
      isImage: true,
      previewUrl: "blob:temporary",
    },
  ],
};

const stores: ReturnType<typeof createComposerDraftStorage>[] = [];
function instance() {
  const store = createComposerDraftStorage(localStorage, window);
  stores.push(store);
  return store;
}

const draftSaveFailedListeners: EventListener[] = [];
function onDraftSaveFailed(listener: EventListener) {
  draftSaveFailedListeners.push(listener);
  window.addEventListener("poracode:composer-draft-save-failed", listener);
}

describe("composer draft checkpoints", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const store of stores.splice(0)) store.dispose();
    for (const listener of draftSaveFailedListeners.splice(0))
      window.removeEventListener("poracode:composer-draft-save-failed", listener);
    vi.runAllTimers();
    vi.useRealTimers();
    localStorage.clear();
    vi.restoreAllMocks();
    resetLocalStoragePressureReliefsForTest();
  });

  it("recovers serialized text and durable attachments in a new client instance", () => {
    const first = instance();
    first.save("thread", "remote:server-a:thread:1", content);
    vi.advanceTimersByTime(250);
    const reloaded = instance();
    expect(reloaded.load("thread")["remote:server-a:thread:1"]).toEqual({
      segments: content.segments,
      attachments: [{ id: "image", path: "/saved/image.png", name: "image.png", isImage: true }],
    });
  });

  it("keeps old text drafts and selection metadata across reloads", () => {
    const oldContent = { segments: [{ kind: "text", content: "old draft" }], attachments: [] };
    localStorage.setItem(
      'poracode-composer-draft-v2:["thread","old"]',
      JSON.stringify({ formatVersion: 2, draftId: "old", revision: 1, content: oldContent }),
    );
    const store = instance();
    expect(store.load("thread").old).toEqual(oldContent);
    const segments: DraftContent["segments"] = [
      { kind: "text", content: "old draft" },
      { kind: "text", content: "selected\ntext", selection: true },
    ];
    store.save("thread", "one", { segments, attachments: [] });
    store.flush();
    const restored = instance().load("thread").one?.segments;
    expect(restored).toEqual(segments);
    const oldTextReader = z.object({ kind: z.literal("text"), content: z.string() });
    expect(oldTextReader.parse(restored?.[1])).toEqual({
      kind: "text",
      content: "selected\ntext",
    });
  });

  it("coalesces rapid typing and flushes the latest content on pagehide", () => {
    const store = instance();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    store.save("project", "one", content);
    store.save("project", "one", { ...content, segments: [{ kind: "text", content: "latest" }] });
    expect(setItem).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(store.load("project").one?.segments).toEqual([{ kind: "text", content: "latest" }]);
    vi.advanceTimersByTime(1000);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("does not resurrect a sent or discarded draft from a queued checkpoint", () => {
    const store = instance();
    store.save("thread", "one", content);
    store.flush();
    store.save("thread", "one", {
      ...content,
      segments: [{ kind: "text", content: "retyped before discard" }],
    });
    store.remove("thread", "one");
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(1000);
    expect(store.load("thread")).toEqual({});
  });

  it("keeps different servers, projects and windows from overwriting unrelated drafts", () => {
    const first = instance();
    const second = instance();
    first.save("thread", "remote:a:thread:1", content);
    second.save("thread", "remote:b:thread:1", content);
    second.save("project", "remote:a:thread:1", content);
    first.flush();
    second.flush();
    expect(Object.keys(first.load("thread"))).toEqual(["remote:a:thread:1", "remote:b:thread:1"]);
    expect(Object.keys(first.load("project"))).toEqual(["remote:a:thread:1"]);
  });

  it("adopts a draft another window changed after this window cached it", () => {
    const text = (value: string): DraftContent => ({
      segments: [{ kind: "text", content: value }],
      attachments: [],
    });
    const main = instance();
    main.save("thread", "one", text("typed in main"));
    main.flush();
    const threadWindow = instance();
    expect(threadWindow.load("thread").one).toEqual(text("typed in main"));
    threadWindow.save("thread", "one", text("edited in its own window"));
    threadWindow.flush();

    main.refresh("thread", "one");
    expect(main.load("thread").one).toEqual(text("edited in its own window"));
    main.save("thread", "one", text("continued in main"));
    main.flush();
    expect(instance().load("thread").one).toEqual(text("continued in main"));
  });

  it("drops a write this window still had queued when the draft comes back", () => {
    const text = (value: string): DraftContent => ({
      segments: [{ kind: "text", content: value }],
      attachments: [],
    });
    const main = instance();
    main.save("thread", "one", text("typed in main"));
    main.flush();
    const threadWindow = instance();
    threadWindow.load("thread");
    threadWindow.save("thread", "one", text("edited in its own window"));
    threadWindow.flush();
    main.save("thread", "one", text("stale write from main"));

    main.refresh("thread", "one");
    main.flush();
    expect(main.load("thread").one).toEqual(text("edited in its own window"));
    expect(instance().load("thread").one).toEqual(text("edited in its own window"));
  });

  it("starts without drafts for a previous-version profile and isolates corrupt records", () => {
    localStorage.setItem("poracode-app-v2", JSON.stringify({ version: 5, state: { threads: [] } }));
    const store = instance();
    expect(store.load("thread")).toEqual({});
    localStorage.setItem('poracode-composer-draft-v1:["thread","bad"]', "{broken");
    localStorage.setItem(
      'poracode-composer-draft-v1:["thread","invalid"]',
      JSON.stringify({ segments: [{}], attachments: [] }),
    );
    store.save("thread", "valid", content);
    store.flush();
    expect(Object.keys(store.load("thread"))).toEqual(["valid"]);
  });

  it("makes room from disposable caches and retries a draft rejected by the quota", () => {
    const disposable = "poracode-git-cache-v3:branches:old";
    localStorage.setItem(disposable, "x".repeat(200_000));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      name,
      value,
    ) {
      // The origin stays full until the disposable cache entry is gone.
      if (localStorage.getItem(disposable) !== null)
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      original.call(this, name, value);
    });
    const relieved = vi.fn<() => number>(() => {
      localStorage.removeItem(disposable);
      return 400_000;
    });
    registerLocalStoragePressureRelief(relieved);
    const failed = vi.fn<() => void>();
    onDraftSaveFailed(failed);
    const store = instance();
    store.save("thread", "one", content);
    store.flush();
    expect(relieved).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    expect(localStorage.getItem('poracode-composer-draft-v2:["thread","one"]')).not.toBeNull();
    expect(store.load("thread").one?.segments).toEqual(content.segments);
  });

  it("still reports the failure when nothing disposable can be freed", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    const failed = vi.fn<() => void>();
    onDraftSaveFailed(failed);
    const store = instance();
    store.save("thread", "one", content);
    store.flush();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('poracode-composer-draft-v2:["thread","one"]')).toBeNull();
    // The unsent text stays available to the composer.
    expect(store.currentDraft("thread", "one")?.segments).toEqual(content.segments);
  });

  it("reports a cross-window conflict and keeps both windows' drafts", () => {
    const text = (value: string): DraftContent => ({
      segments: [{ kind: "text", content: value }],
      attachments: [],
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = vi.fn<() => void>();
    onDraftSaveFailed(failed);
    const first = instance();
    first.save("thread", "one", text("typed in first"));
    first.flush();
    const second = instance();
    second.load("thread");
    first.save("thread", "one", text("rewritten in first"));
    first.flush();
    second.save("thread", "one", text("typed in second"));
    second.flush();

    expect(failed).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[1])).toContain("another window");
    // The other window's bytes stay durable; this window's text stays in memory.
    expect(instance().load("thread").one).toEqual(text("rewritten in first"));
    expect(second.currentDraft("thread", "one")).toEqual(text("typed in second"));
  });

  it("clears a draft's text but keeps its selection", () => {
    const store = instance();
    store.save("project", "one", content);
    store.saveSelection("project", "one", {
      agentKind: "codex",
      model: "gpt-5.4",
      mode: "plan",
    });
    store.flush();
    store.remove("project", "one");
    store.flush();
    expect(store.load("project").one).toEqual({ segments: [], attachments: [] });
    expect(store.selection("project", "one")).toMatchObject({
      agentKind: "codex",
      model: "gpt-5.4",
      mode: "plan",
    });
  });
});

describe("renderer test teardown cleanup", () => {
  const registryKey = Symbol.for("poracode.test.composerDraftStorageCleanup");

  afterEach(() => {
    localStorage.clear();
  });

  it("cancels pending writes and disposes undisposed draft stores across vi.resetModules()", async () => {
    localStorage.clear();
    vi.resetModules();
    const reloaded = await import("./composerDraftStorage");
    const store = reloaded.composerDraftStorage();
    expect(store).toBeDefined();
    store!.save("thread", "teardown-reset-modules", {
      segments: [{ kind: "text", content: "unflushed before teardown" }],
      attachments: [],
    });
    const registry = (globalThis as Record<PropertyKey, unknown>)[registryKey] as
      | Set<() => Promise<void>>
      | undefined;
    expect(registry?.size).toBe(1);
    const [cleanup] = [...(registry ?? [])];
    expect(cleanup).toBeDefined();

    // Even if a test's own afterEach already cleared localStorage, teardown
    // must not throw a cross-window conflict or leak the unflushed draft.
    localStorage.clear();
    await cleanup!();
    expect(registry?.size).toBe(0);
    const fresh = createComposerDraftStorage(localStorage, window);
    try {
      expect(fresh.load("thread")["teardown-reset-modules"]).toBeUndefined();
    } finally {
      fresh.dispose();
    }
  });
});
