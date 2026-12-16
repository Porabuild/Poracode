import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  settingsSubjectId,
  type SettingsMutationResult,
  type SettingsSnapshot,
  type SettingsSubject,
} from "@/shared/settingsTransactions";
import { SettingsAuthority, type SettingsAuthorityOptions } from "./SettingsAuthority";
import * as persistence from "./persistSettingsDocument";
import { configureSettingsTestManagedHost } from "./settingsAuthority.testFixtures";

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("./settingsTestManagedHost");
  return {
    ...actual,
    getAsyncDatabaseWrites: () =>
      fixture.getSettingsTestAsyncDatabaseWrites(
        actual.getAsyncDatabaseWrites() as never,
      ) as ReturnType<typeof actual.getAsyncDatabaseWrites>,
  };
});
vi.mock("@/host/managedHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/managedHost")>();
  const fixture = await import("./settingsTestManagedHost");
  return { ...actual, bindManagedHost: fixture.bindSettingsTestManagedHost };
});

describe("settings authority admission and publication", () => {
  let root: string;
  const authorities: SettingsAuthority[] = [];
  const releases: Array<() => void> = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "settings-admission-"));
    configureSettingsTestManagedHost(root);
  });
  afterEach(async () => {
    releases.splice(0).forEach((release) => release());
    await Promise.all(authorities.splice(0).map((authority) => authority.close()));
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  async function open(options: Partial<Omit<SettingsAuthorityOptions, "lease">> = {}) {
    const authority = await SettingsAuthority.open({
      // Explicit unit admission stub; this suite does not qualify SQLite preparation.
      assertPreparedDatabaseForWrite: () => {},
      lease: { paths: { dataRoot: root }, generation: randomUUID(), assertActive: () => {} },
      ...options,
    });
    authorities.push(authority);
    return authority;
  }
  function request(
    snapshot: SettingsSnapshot,
    field: "themeMode" | "guiChatFontSize" | "crossagentRoutingGuide",
    value: string | number,
  ) {
    const subject = { kind: "field", field } as const;
    return {
      version: 1,
      authorityId: snapshot.authorityId,
      edits: [
        {
          subject,
          expectedRevision: snapshot.revisions[settingsSubjectId(subject)],
          operation: "set",
          value,
        },
      ],
    };
  }
  function holdFirstWrite() {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    releases.push(release.resolve);
    const actual = persistence.persistSettingsDocument;
    vi.spyOn(persistence, "persistSettingsDocument").mockImplementationOnce(async (...args) => {
      ready.resolve();
      await release.promise;
      await actual(...args);
    });
    return { ready: ready.promise, release: release.resolve };
  }
  async function immediate<T>(result: Promise<T>): Promise<T | "still queued"> {
    return Promise.race([
      result,
      new Promise<"still queued">((resolve) => setTimeout(() => resolve("still queued"), 50)),
    ]);
  }
  async function expectCommitted(
    pending: Promise<SettingsMutationResult>,
    commit: {
      sequence: number;
      authorityId: string;
      subject: SettingsSubject;
      value: unknown;
    },
  ): Promise<void> {
    const result = await pending;
    expect(result).toMatchObject({
      status: "committed",
      sequence: commit.sequence,
      authorityId: commit.authorityId,
      changes: [
        {
          subject: commit.subject,
          revision: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
          value: commit.value,
        },
      ],
    });
    if (result.status !== "committed") throw new Error("Expected a commit");
    expect(result.revisions).toEqual({
      [settingsSubjectId(commit.subject)]: expect.stringMatching(/^s1:[a-f0-9]{64}$/),
    });
  }

  it("bounds in-flight plus queued count and releases capacity after commit", async () => {
    const authority = await open({ admissionLimits: { maxPendingTransactions: 2 } });
    const snapshot = authority.snapshot();
    const hold = holdFirstWrite();
    const first = authority.mutate(request(snapshot, "themeMode", "light"), () => true);
    await hold.ready;
    const queued = authority.mutate(request(snapshot, "guiChatFontSize", 18), () => true);
    await expect(
      immediate(
        authority.mutate(request(snapshot, "crossagentRoutingGuide", "fixture"), () => true),
      ),
    ).resolves.toMatchObject({ status: "overloaded", reason: "queue-full", sequence: 0 });
    await expect(readFile(join(root, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
    hold.release();
    await expectCommitted(first, {
      sequence: 1,
      authorityId: snapshot.authorityId,
      subject: { kind: "field", field: "themeMode" },
      value: "light",
    });
    await expectCommitted(queued, {
      sequence: 2,
      authorityId: snapshot.authorityId,
      subject: { kind: "field", field: "guiChatFontSize" },
      value: 18,
    });
    await expectCommitted(
      authority.mutate(request(snapshot, "crossagentRoutingGuide", "fixture"), () => true),
      {
        sequence: 3,
        authorityId: snapshot.authorityId,
        subject: { kind: "field", field: "crossagentRoutingGuide" },
        value: "fixture",
      },
    );
    expect(authority.readSettings()).toMatchObject({ themeMode: "light", guiChatFontSize: 18 });
  });

  it("bounds queued UTF-8 bytes, not only character counts", async () => {
    const authority = await open({
      admissionLimits: { maxPendingBytes: 1536, maxTransactionBytes: 2048 },
    });
    const snapshot = authority.snapshot();
    const input = request(snapshot, "crossagentRoutingGuide", "é".repeat(400));
    expect(JSON.stringify(input).length * 2).toBeLessThan(1536);
    expect(Buffer.byteLength(JSON.stringify(input), "utf8") * 2).toBeGreaterThan(1536);
    const hold = holdFirstWrite();
    const first = authority.mutate(input, () => true);
    await hold.ready;
    await expect(immediate(authority.mutate(input, () => true))).resolves.toMatchObject({
      status: "overloaded",
      reason: "queue-full",
    });
    hold.release();
    await first;
  });

  it("rejects oversized requests before admission and does not retain failed-parse capacity", async () => {
    const authority = await open({
      admissionLimits: { maxPendingTransactions: 1, maxTransactionBytes: 300 },
    });
    const snapshot = authority.snapshot();
    await expect(
      authority.mutate(
        request(snapshot, "crossagentRoutingGuide", "large".repeat(1000)),
        () => true,
      ),
    ).resolves.toMatchObject({ status: "overloaded", reason: "request-too-large" });
    await expect(authority.mutate({}, () => true)).rejects.toThrow("Invalid input");
    await expectCommitted(
      authority.mutate(request(snapshot, "themeMode", "light"), () => true),
      {
        sequence: 1,
        authorityId: snapshot.authorityId,
        subject: { kind: "field", field: "themeMode" },
        value: "light",
      },
    );
  });

  it("releases all rejected transaction paths without advancing the commit sequence", async () => {
    const authority = await open({ admissionLimits: { maxPendingTransactions: 1 } });
    const snapshot = authority.snapshot();
    await expect(
      authority.mutate(request(snapshot, "themeMode", "light"), () => false),
    ).rejects.toThrow("not authorized");
    vi.spyOn(persistence, "persistSettingsDocument").mockRejectedValueOnce(
      new Error("Fixture persistence refused"),
    );
    await expect(
      authority.mutate(request(snapshot, "themeMode", "light"), () => true),
    ).rejects.toThrow("Fixture persistence refused");
    expect(authority.snapshot().sequence).toBe(0);
    await expectCommitted(
      authority.mutate(request(snapshot, "themeMode", "light"), () => true),
      {
        sequence: 1,
        authorityId: snapshot.authorityId,
        subject: { kind: "field", field: "themeMode" },
        value: "light",
      },
    );
    await expect(
      authority.mutate(request(snapshot, "themeMode", "dark"), () => true),
    ).resolves.toMatchObject({ status: "conflict", sequence: 1 });
    await expectCommitted(
      authority.mutate(request(snapshot, "guiChatFontSize", 18), () => true),
      {
        sequence: 2,
        authorityId: snapshot.authorityId,
        subject: { kind: "field", field: "guiChatFontSize" },
        value: 18,
      },
    );
  });

  it("returns ancestor revisions without sending ancestor values and resets sequence for a new authority", async () => {
    const authority = await open();
    const snapshot = authority.snapshot();
    const subject: SettingsSubject = { kind: "entry", field: "hiddenModels", key: "fixture" };
    const field: SettingsSubject = { kind: "field", field: "hiddenModels" };
    const result = await authority.mutate(
      {
        version: 1,
        authorityId: snapshot.authorityId,
        edits: [{ operation: "set", subject, expectedRevision: "missing", value: ["model"] }],
      },
      () => true,
    );
    if (result.status !== "committed") throw new Error("Expected a commit");
    const current = authority.snapshot();
    expect(result.sequence).toBe(current.sequence);
    expect(result.revisions).toEqual({
      [settingsSubjectId(subject)]: current.revisions[settingsSubjectId(subject)],
      [settingsSubjectId(field)]: current.revisions[settingsSubjectId(field)],
    });
    expect(result.revisions[settingsSubjectId(field)]).not.toBe(
      snapshot.revisions[settingsSubjectId(field)],
    );
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]?.subject).toEqual(subject);
    await authority.close();
    const next = await open();
    expect(next.snapshot()).toMatchObject({
      sequence: 0,
      settings: { hiddenModels: { fixture: ["model"] } },
    });
    expect(next.authorityId).not.toBe(snapshot.authorityId);
  });

  it("updates descendant revisions when a containing field replaces or deletes entries", async () => {
    const authority = await open();
    const first = authority.snapshot();
    const field: SettingsSubject = { kind: "field", field: "hiddenModels" };
    const entry: SettingsSubject = { kind: "entry", field: "hiddenModels", key: "fixture" };
    const commit = (snapshot: SettingsSnapshot, value: unknown) =>
      authority.mutate(
        {
          version: 1,
          authorityId: snapshot.authorityId,
          edits: [
            {
              operation: "set",
              subject: field,
              value,
              expectedRevision: snapshot.revisions[settingsSubjectId(field)],
            },
          ],
        },
        () => true,
      );
    const created = await commit(first, { fixture: ["model"] });
    if (created.status !== "committed") throw new Error("Expected a commit");
    expect(created.revisions[settingsSubjectId(entry)]).toBe(
      authority.snapshot().revisions[settingsSubjectId(entry)],
    );
    const deleted = await commit(authority.snapshot(), {});
    if (deleted.status !== "committed") throw new Error("Expected a commit");
    expect(deleted.revisions[settingsSubjectId(entry)]).toBe("missing");
    expect(deleted.changes).toHaveLength(1);
    expect(deleted.changes[0]?.subject).toEqual(field);
  });

  it("requires prepared admission only after authorization and CAS, never for reads", async () => {
    const assertion = vi.fn<() => void>(() => {
      throw new Error("fixture database unavailable");
    });
    const authority = await open({ assertPreparedDatabaseForWrite: assertion });
    const snapshot = authority.snapshot();
    expect(authority.readSettings()).toEqual(snapshot.settings);
    expect(assertion).not.toHaveBeenCalled();
    await expect(
      authority.mutate(request(snapshot, "themeMode", "light"), () => false),
    ).rejects.toThrow("not authorized");
    await expect(
      authority.mutate(
        { ...request(snapshot, "themeMode", "light"), authorityId: randomUUID() },
        () => true,
      ),
    ).resolves.toMatchObject({ status: "conflict" });
    const stale = request(snapshot, "themeMode", "light");
    stale.edits[0]!.expectedRevision = `s1:${"0".repeat(64)}`;
    await expect(authority.mutate(stale, () => true)).resolves.toMatchObject({
      status: "conflict",
    });
    expect(assertion).not.toHaveBeenCalled();
    await expect(
      authority.mutate(request(snapshot, "themeMode", "light"), () => true),
    ).rejects.toThrow("fixture database unavailable");
    expect(assertion).toHaveBeenCalledOnce();
  });

  it("fails closed for a runtime caller omitting the required callback while reads remain available", async () => {
    const options = {
      lease: { paths: { dataRoot: root }, generation: "fixture", assertActive: () => {} },
    };
    // Intentionally model an untyped caller; the TypeScript interface must reject omission.
    // @ts-expect-error Prepared database admission is required.
    const authority = await SettingsAuthority.open(options);
    authorities.push(authority);
    const snapshot = authority.snapshot();
    expect(authority.readSettings()).toEqual(snapshot.settings);
    await expect(
      authority.mutate(request(snapshot, "themeMode", "light"), () => true),
    ).rejects.toThrow("assertPreparedDatabaseForWrite");
    expect(await readdir(root)).toEqual([]);
  });

  it.each([1, 2])(
    "revalidates database admission before managed settings checkpoint %s without advancing state on refusal",
    async (checkpoint) => {
      const original = '{"themeMode":"dark"}\n';
      await writeFile(join(root, "settings.json"), original);
      let calls = 0;
      const onCommitted = vi.fn<() => void>();
      const authority = await open({
        assertPreparedDatabaseForWrite: () => {
          if (++calls === checkpoint) throw new Error("fixture database changed");
        },
        onCommitted,
      });
      const snapshot = authority.snapshot();
      await expect(
        authority.mutate(request(snapshot, "themeMode", "light"), () => true),
      ).rejects.toThrow("fixture database changed");
      expect(calls).toBe(checkpoint);
      expect(authority.snapshot()).toEqual(snapshot);
      expect(onCommitted).not.toHaveBeenCalled();
      expect(await readFile(join(root, "settings.json"), "utf8")).toBe(original);
      expect(await readdir(root)).toEqual(["settings.json"]);
      await expectCommitted(
        authority.mutate(request(snapshot, "themeMode", "light"), () => true),
        {
          sequence: 1,
          authorityId: snapshot.authorityId,
          subject: { kind: "field", field: "themeMode" },
          value: "light",
        },
      );
      expect(calls).toBe(checkpoint + 2);
    },
  );

  it("rechecks queued commits and drains admitted work after close", async () => {
    let prepared = true;
    const authority = await open({
      assertPreparedDatabaseForWrite: () => {
        if (!prepared) throw new Error("fixture database changed");
      },
    });
    const snapshot = authority.snapshot();
    const hold = holdFirstWrite();
    const first = authority.mutate(request(snapshot, "themeMode", "light"), () => true);
    await hold.ready;
    const queued = authority.mutate(request(snapshot, "guiChatFontSize", 18), () => true);
    const results = Promise.allSettled([first, queued]);
    const closing = authority.close();
    prepared = false;
    hold.release();
    await closing;
    expect(await results).toEqual([
      { status: "rejected", reason: new Error("fixture database changed") },
      { status: "rejected", reason: new Error("fixture database changed") },
    ]);
    expect(await readdir(root)).toEqual([]);
  });

  // The defaults match the 16 MiB settings-write route cap so a write that replaces
  // a crew library at the raised crew limits is not refused as too large.
  it("admits a 5 MiB transaction and refuses one above 16 MiB with the default limits", async () => {
    const authority = await open();
    const snapshot = authority.snapshot();
    const mib = 1024 * 1024;
    await expectCommitted(
      authority.mutate(
        request(snapshot, "crossagentRoutingGuide", "a".repeat(5 * mib)),
        () => true,
      ),
      {
        sequence: 1,
        authorityId: snapshot.authorityId,
        subject: { kind: "field", field: "crossagentRoutingGuide" },
        value: "a".repeat(5 * mib),
      },
    );
    const next = authority.snapshot();
    await expect(
      authority.mutate(
        request(next, "crossagentRoutingGuide", "a".repeat(16 * mib + 1)),
        () => true,
      ),
    ).resolves.toMatchObject({ status: "overloaded", reason: "request-too-large" });
    expect(authority.readSettings().crossagentRoutingGuide).toHaveLength(5 * mib);
  });
});
