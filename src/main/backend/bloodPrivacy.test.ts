import { expect, it, vi } from "vitest";
import { BLOOD_FRONTEND_STDIN_LINE_MAX } from "@/shared/bloodFrontend";
import { DEFAULT_TELEMETRY_CONSENT } from "@/shared/telemetryConsent";
import {
  desktopSettingsReceiver,
  desktopPrivacyReply,
  desktopPickerReply,
  type PrivacyAuthority,
} from "./bloodPrivacy";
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
  ).toEqual({ type: "picker-v1", id: 1, ok: false });
  expect(owner.mutate).not.toHaveBeenCalled();
});

it.each([{}, { privacy: { crashReports: false, nativeCrashDumps: true } }])(
  "normalizes pre-consent or partial desktop settings %j",
  async (settings) => {
    const owner = {
      read: async () => ({ ...snapshot, settings }),
      mutate: vi.fn<PrivacyAuthority["mutate"]>(),
    };
    expect(await desktopPrivacyReply({ ...request, mutation: null }, owner, {})).toEqual({
      type: "privacy-v1",
      id: 2,
      ok: true,
      snapshot: { authorityId, revision: "new", privacy: DEFAULT_TELEMETRY_CONSENT },
    });
    expect(owner.mutate).not.toHaveBeenCalled();
  },
);

it("commits typed picker edits without dropping forward-compatible fields", async () => {
  const original = {
    agentKind: "sample",
    modelId: "a",
    presentationMode: "gui" as const,
    metadata: { future: 7 },
  };
  const added = { agentKind: "sample", modelId: "b", presentationMode: "terminal" as const };
  const settings = {
    ...snapshot.settings,
    favoriteModels: [original],
    commitDefaultAction: "commit" as const,
  };
  for (const [key, value] of [
    ["favoriteModels", [original, added]],
    ["commitDefaultAction", "commit-push"],
  ] as const) {
    const read = vi
      .fn<PrivacyAuthority["read"]>()
      .mockResolvedValueOnce({
        ...snapshot,
        settings,
        revisions: { [JSON.stringify(["field", key])]: "current" },
      })
      .mockResolvedValueOnce({ ...snapshot, settings: { ...settings, [key]: value } });
    const mutate = vi.fn<PrivacyAuthority["mutate"]>().mockResolvedValue({
      status: "committed",
      authorityId,
      sequence: 4,
      changes: [],
      revisions: {},
    });
    const reply = await desktopPickerReply(
      {
        type: "picker-v1",
        id: 4,
        change: { revision: 4, key, base: JSON.stringify(settings[key]), patch: { [key]: value } },
      },
      { read, mutate },
    );
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      version: 1,
      authorityId,
      edits: [
        {
          subject: { kind: "field", field: key },
          operation: "set",
          expectedRevision: "current",
          value,
        },
      ],
    });
    expect(reply).toMatchObject({ ok: true, id: 4, snapshot: { [key]: value } });
    expect(reply).not.toHaveProperty("snapshot.privacy");
  }
});

it("pushes the initial picker state and rejects only concurrent work of the same kind", async () => {
  const pending = Promise.withResolvers<typeof snapshot>();
  const send = vi.fn<(reply: object) => void>();
  const read = vi.fn<PrivacyAuthority["read"]>().mockReturnValue(pending.promise);
  const receive = desktopSettingsReceiver(
    send,
    { read, mutate: vi.fn<PrivacyAuthority["mutate"]>() },
    {},
    () => true,
  );
  receive({ type: "picker-v1", id: 7, change: null });
  receive({ ...request, mutation: null });
  receive({ ...request, id: 8, mutation: null });
  expect(read).toHaveBeenCalledTimes(2);
  expect(send.mock.calls).toEqual([
    [{ type: "picker-v1", id: 7, ok: false }],
    [{ type: "privacy-v1", id: 8, ok: false }],
  ]);
  pending.resolve(snapshot);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4));
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ type: "picker-v1", id: 0, ok: true }),
  );
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ type: "privacy-v1", id: 2, ok: true }),
  );
});

it("keeps oversized replies bounded and rejects malformed requests only for positive safe ids", async () => {
  const send = vi.fn<(reply: object) => void>();
  const read = vi.fn<PrivacyAuthority["read"]>().mockResolvedValue({
    ...snapshot,
    settings: {
      ...snapshot.settings,
      favoriteModels: [
        {
          agentKind: "a",
          presentationMode: "gui",
          modelId: "x".repeat(BLOOD_FRONTEND_STDIN_LINE_MAX),
        },
      ],
    },
  });
  const receive = desktopSettingsReceiver(
    send,
    { read, mutate: vi.fn<PrivacyAuthority["mutate"]>() },
    {},
    () => true,
  );
  const invalid = [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1, null, undefined];
  for (const type of ["picker-v1", "privacy-v1"]) for (const id of invalid) receive({ type, id });
  await vi.waitFor(() =>
    expect(send.mock.calls).toEqual([[{ type: "picker-v1", id: 0, ok: false }]]),
  );
  send.mockClear();
  for (const type of ["picker-v1", "privacy-v1"]) {
    receive({ type, id: 12, bad: true });
    for (const id of invalid) receive({ type, id });
  }
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  for (const type of ["picker-v1", "privacy-v1"])
    expect(send).toHaveBeenCalledWith({ type, id: 12, ok: false });
  expect(read).toHaveBeenCalledTimes(1);
});

it("suppresses late replies and new work after retirement", async () => {
  const pending = Promise.withResolvers<typeof snapshot>();
  const send = vi.fn<(reply: object) => void>();
  const read = vi.fn<PrivacyAuthority["read"]>().mockReturnValue(pending.promise);
  let active = true;
  const receive = desktopSettingsReceiver(
    send,
    { read, mutate: vi.fn<PrivacyAuthority["mutate"]>() },
    {},
    () => active,
  );
  receive({ ...request, mutation: null });
  active = false;
  receive(request);
  pending.resolve(snapshot);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(send).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(2);
});
