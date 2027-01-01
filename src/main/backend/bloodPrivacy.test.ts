import { expect, it, vi } from "vitest";
import { desktopPrivacyReply, desktopPickerReply, type PrivacyAuthority } from "./bloodPrivacy";
const authorityId = "00000000-0000-4000-8000-000000000001";
const privacy = {
  productAnalytics: true,
  crashReports: false,
  nativeCrashDumps: false,
  consentDecided: true,
};
const subject = { kind: "field", field: "privacy" };
const edit = { subject, operation: "set", expectedRevision: "missing", value: privacy };
const mutation = { version: 1, authorityId, edits: [edit] };
const request = { type: "privacy-v1", id: 2, mutation };
const snapshot = {
  authorityId,
  settings: { privacy, privateKey: "excluded" },
  revisions: { '["field","privacy"]': "new" },
};
it("projects just desktop consent and reads back the authoritative revision after commit", async () => {
  const owner = {
    read: async () => snapshot,
    mutate: vi.fn<PrivacyAuthority["mutate"]>(async () => ({
      status: "committed" as const,
      authorityId,
      sequence: 1,
      changes: [],
      revisions: {},
    })),
  };
  expect(await desktopPrivacyReply(request, owner, {})).toEqual({
    type: request.type,
    id: 2,
    ok: true,
    snapshot: { authorityId, revision: "new", privacy },
  });
  expect(owner.mutate).toHaveBeenCalledWith(mutation);
  expect(await desktopPrivacyReply({ type: "ready" }, owner, {})).toBeUndefined();
  expect(
    await desktopPrivacyReply({ ...request, mutation: null }, owner, { CI: "true" }),
  ).toMatchObject({ ok: true });
  expect(owner.mutate).toHaveBeenCalledTimes(1);
});
it("rejects hard-off, unrelated writes, mixed transactions and raw dumps without crash consent", async () => {
  const owner = { read: async () => snapshot, mutate: vi.fn<PrivacyAuthority["mutate"]>() };
  for (const env of [{ CI: "yes" }, { DO_NOT_TRACK: "1" }, { PORACODE_TELEMETRY_ENABLED: "off" }])
    expect(await desktopPrivacyReply(request, owner, env)).toMatchObject({ ok: false });
  for (const edits of [
    [edit, edit],
    [{ ...edit, subject: { ...subject, field: "themeMode" } }],
    [{ ...edit, value: { ...privacy, nativeCrashDumps: true } }],
  ]) {
    expect(
      await desktopPrivacyReply({ ...request, mutation: { ...mutation, edits } }, owner, {}),
    ).toMatchObject({ ok: false });
  }
  expect(owner.mutate).not.toHaveBeenCalled();
});

it("keeps the picker projection separate from private consent and fences stale edits", async () => {
  const favorites = [{ agentKind: "sample", modelId: "small", presentationMode: "gui" as const }];
  const owner = {
    read: async () => ({
      ...snapshot,
      settings: { ...snapshot.settings, favoriteModels: favorites },
    }),
    mutate: vi.fn<PrivacyAuthority["mutate"]>(),
  };
  const pickerRequest = {
    type: "picker-v1",
    id: 1,
    change: { revision: 1, key: "favoriteModels", base: "[]", patch: { favoriteModels: [] } },
  };
  expect(await desktopPickerReply(pickerRequest, owner)).toEqual({
    type: "picker-v1",
    id: 1,
    ok: false,
    snapshot: { favoriteModels: favorites },
  });
  expect(
    await desktopPickerReply(
      { ...pickerRequest, change: { ...pickerRequest.change, key: "privacy" } },
      owner,
    ),
  ).toBeUndefined();
  expect(owner.mutate).not.toHaveBeenCalled();
});
