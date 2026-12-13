import "@/renderer/testUtils/clientDraftDatabase";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "@heroui/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { composerDraftStorage } from "@/renderer/state/composerDraftStorage";
import {
  preserveClientSubmission,
  readClientSubmission,
  serializeClientDraftMetadataWrite,
  type ClientDraftSubmission,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { DraftRecoveryNotice } from "./DraftRecoveryNotice";
import { retainActiveDraftSubmission } from "@/renderer/state/composerDrafts/activeDraftSubmissions";
import * as clientDraftDatabase from "@/renderer/state/composerDrafts/clientDraftDatabase";

const content = {
  segments: [{ kind: "text" as const, content: "Preserved question" }],
  attachments: [],
};
async function saved(state: ClientDraftSubmission["state"]) {
  const record: ClientDraftSubmission = {
    formatVersion: 1,
    id: crypto.randomUUID(),
    draftId: "draft",
    scope: '["thread","t"]',
    revision: 1,
    target: "host",
    fingerprint: "content",
    content: { recoveryContent: content },
    state,
    assets: [],
  };
  await preserveClientSubmission(record);
  return record;
}
afterEach(() => vi.restoreAllMocks());

describe("submission recovery", () => {
  it.each(["different ID", "newer revision"] as const)(
    "keeps a recovery copy with %s visible when earlier cleanup finishes",
    async (replacement) => {
      const original = await saved("failed");
      render(
        <DraftRecoveryNotice kind="thread" ownerId="t" pending={false} onRestore={() => {}} />,
      );
      let finish!: (removed: string[]) => void;
      const cleanup = vi.spyOn(clientDraftDatabase, "reclaimClientDraftAssets").mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Discard saved copy" }));
      await waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
      await act(async () => {
        const operation =
          replacement === "different ID"
            ? saved("failed")
            : serializeClientDraftMetadataWrite((backup) => {
                backup({ ...original, revision: 2, fingerprint: "newer content" });
                throw new Error("another window changed the draft");
              });
        const result = await operation.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(result).toEqual(
          replacement === "different ID"
            ? undefined
            : new Error("another window changed the draft"),
        );
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "Restore" })).toBeEnabled());
      await act(async () => {
        finish([]);
      });
      expect(screen.getByRole("button", { name: "Restore" })).toBeVisible();
    },
  );

  it("retains the recovery copy if the restored editor cannot be checkpointed", async () => {
    const record = await saved("failed");
    const report = vi.spyOn(toast, "danger").mockReturnValue("test-toast");
    render(
      <DraftRecoveryNotice
        kind="thread"
        ownerId="t"
        pending={false}
        onRestore={(draft) => composerDraftStorage()!.save("thread", "t", draft)}
      />,
    );
    const button = await screen.findByRole("button", { name: "Restore" });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("quota exceeded");
    });
    fireEvent.click(button);
    await waitFor(() => expect(report).toHaveBeenCalled());
    expect(await readClientSubmission(record.id)).toMatchObject({ state: "failed" });
    set.mockRestore();
  });

  it("does not ask about a receipt that an earlier build kept as staged", async () => {
    await saved("staged");
    const listed = vi.spyOn(clientDraftDatabase, "listClientSubmissionsForDraft");
    render(<DraftRecoveryNotice kind="thread" ownerId="t" pending={false} onRestore={() => {}} />);
    await waitFor(() => expect(listed).toHaveBeenCalled());
    await act(async () => {
      await listed.mock.results[0]?.value;
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it.each(["dispatching", "uncertain"] as const)(
    "makes %s work visible without replaying or deleting it on restore",
    async (state) => {
      const record = await saved(state);
      const restore = vi.fn<(draft: typeof content) => void>((draft) =>
        composerDraftStorage()!.save("thread", "t", draft),
      );
      render(<DraftRecoveryNotice kind="thread" ownerId="t" pending={false} onRestore={restore} />);
      fireEvent.click(await screen.findByRole("button", { name: "Restore a copy" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Restore a copy" })).toBeDisabled(),
      );
      expect(restore).toHaveBeenCalledExactlyOnceWith(content);
      expect(await readClientSubmission(record.id)).toMatchObject({ state });
      fireEvent.click(screen.getByRole("button", { name: "Discard saved copy" }));
      await waitFor(async () => expect(await readClientSubmission(record.id)).toBeUndefined());
      expect(composerDraftStorage()!.load("thread").t).toEqual(content);
    },
  );

  it("stays hidden when a failed submission matches the draft already saved in the composer, while keeping uncertain thread notices visible", async () => {
    composerDraftStorage()!.save("thread", "t", content);
    await composerDraftStorage()!.flushRequired();
    const failed = await saved("failed");
    const listed = vi.spyOn(clientDraftDatabase, "listClientSubmissionsForDraft");
    const view = render(
      <DraftRecoveryNotice kind="thread" ownerId="t" pending={false} onRestore={() => {}} />,
    );
    await waitFor(() => expect(listed).toHaveBeenCalled());
    await act(async () => {
      await listed.mock.results[0]?.value;
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await clientDraftDatabase.discardClientSubmission(failed.id, true);
    view.unmount();

    await saved("uncertain");
    render(<DraftRecoveryNotice kind="thread" ownerId="t" pending={false} onRestore={() => {}} />);
    expect(await screen.findByRole("button", { name: "Restore a copy" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Discard saved copy" })).toBeVisible();
  });

  it("keeps a thread send this window is still delivering out of recovery until it settles", async () => {
    const record = await saved("dispatching");
    const release = retainActiveDraftSubmission(record.id, {
      formatVersion: 2,
      draftId: record.draftId,
      revision: record.revision,
      content,
      kind: "thread",
      ownerId: "t",
    });
    const listed = vi.spyOn(clientDraftDatabase, "listClientSubmissionsForDraft");
    render(<DraftRecoveryNotice kind="thread" ownerId="t" pending={false} onRestore={() => {}} />);
    await waitFor(() => expect(listed).toHaveBeenCalled());
    await act(async () => {
      await listed.mock.results[0]?.value;
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Once this window stops delivering it, an unresolved outcome is recoverable.
    act(() => release());
    expect(await screen.findByRole("button", { name: "Restore a copy" })).toBeVisible();
  });

  it.each(["uncertain", "dispatching"] as const)(
    "shows %s project launches for explicit recovery and still surfaces checkpoint conflicts",
    async (state) => {
      const launchId = crypto.randomUUID();
      await preserveClientSubmission({
        formatVersion: 1,
        id: launchId,
        draftId: "draft-project",
        scope: '["project","p"]',
        revision: 1,
        target: '["managed","p"]',
        fingerprint: "launch",
        content: { intent: "launch", recoveryContent: content },
        state,
        assets: [],
      });
      // IndexedDB sorts this checkpoint after the UUID launch ID. It must not
      // hide the uncertain launch even though both have the same project scope.
      await preserveClientSubmission({
        formatVersion: 1,
        id: "z-checkpoint",
        draftId: "draft-conflict",
        scope: '["project","p"]',
        revision: 2,
        target: "local-checkpoint",
        fingerprint: "conflict",
        content: { recoveryContent: content },
        state: "failed",
        assets: [],
      });
      const view = render(
        <DraftRecoveryNotice kind="project" ownerId="p" pending={false} onRestore={() => {}} />,
      );
      expect(await screen.findByRole("button", { name: "Restore a copy" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Discard saved copy" }));
      await waitFor(async () => expect(await readClientSubmission(launchId)).toBeUndefined());
      expect(await screen.findByRole("button", { name: "Restore" })).toBeVisible();
      view.unmount();
    },
  );
});
