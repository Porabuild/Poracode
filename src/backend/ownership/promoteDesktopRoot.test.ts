import Database from "@/shared/sqliteCompat";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readHostActivationRecordFromPaths } from "./activationHostRoot";
import {
  HOST_CREDENTIAL_STATE_FILE,
  secretKeyFingerprint,
  writeHostCredentialState,
} from "./hostCredentialState";
import {
  beginHostOperation,
  readHostOperationJournal,
  type HostOperationPlanEvidence,
} from "./hostOperationJournal";
import { HostOwnerLease } from "./hostOwnerLease";
import {
  HOST_ACTIVATION_MANIFEST_VERSION,
  prepareOwnedHostRoot,
  readHostRootManifest,
  writeHostRootManifest,
} from "./hostRootManifest";
import { resolveDesktopHostRootPaths } from "./hostRootPaths";
import { stageHostImport } from "./stageHostImport";
import {
  DesktopRootPromotionRefusalError,
  ensureDesktopOwnedRoot,
  inspectDesktopRootPromotion,
  type DesktopOsSealedKeyCodec,
} from "./promoteDesktopRoot";

const roots: string[] = [];
const leases: HostOwnerLease[] = [];

function scratch(): string {
  const created = mkdtempSync(join(tmpdir(), "poracode-promotion-"));
  roots.push(created);
  return realpathSync.native(created);
}

async function acquireDesktopLease(namespace: string): Promise<HostOwnerLease> {
  const lease = await HostOwnerLease.acquireNative(
    resolveDesktopHostRootPaths(namespace),
    "desktop",
  );
  leases.push(lease);
  return lease;
}

async function releaseDesktopLease(lease: HostOwnerLease): Promise<void> {
  lease.release();
  await lease.nativeProfile?.close();
}

/** A plain pre-unification desktop root: database, settings, OS-sealed key. */
function seedPlainRoot(
  root: string,
  options: { withKeyFile?: boolean; key?: string } = {},
): { namespace: string; key: string; sealed: string; plainDatabaseSha256: string } {
  const namespace = join(root, "profile");
  mkdirSync(namespace, { recursive: true });
  const database = new Database(join(namespace, "state.sqlite"));
  database.exec(
    "CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
      "CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT);" +
      "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);",
  );
  database.prepare("INSERT INTO app_state VALUES ('schema_version', '0')").run();
  database.prepare("INSERT INTO threads VALUES ('thread-1', 'pre-upgrade thread')").run();
  database.prepare("INSERT INTO threads VALUES ('thread-2', 'second thread')").run();
  database.prepare("INSERT INTO projects VALUES ('project-1', 'seeded project')").run();
  database.close();
  writeFileSync(join(namespace, "settings.json"), '{"synthetic":"plain-root"}\n');
  const key = options.key ?? Buffer.alloc(32, 7).toString("base64");
  const sealed = Buffer.from(`sealed:${key}`).toString("base64");
  if (options.withKeyFile !== false) {
    writeFileSync(join(namespace, "secret-key.safe"), `${sealed}\n`);
  }
  return {
    namespace,
    key,
    sealed,
    plainDatabaseSha256: createHash("sha256")
      .update(readFileSync(join(namespace, "state.sqlite")))
      .digest("hex"),
  };
}

/** Desktop key codec over the fixture's `sealed:<base64-key>` blob format. */
function fixtureCodec(expected: {
  key: string;
}): DesktopOsSealedKeyCodec & { unseal: (sealed: string) => Promise<string> } {
  return {
    unseal: vi.fn<(sealed: string) => Promise<string>>(async (sealed: string) => {
      const decoded = Buffer.from(sealed, "base64").toString("utf8");
      if (decoded !== `sealed:${expected.key}`) throw new Error("fixture unseal failure");
      return expected.key;
    }),
  };
}

function threadCount(databasePath: string): number {
  const database = new Database(databasePath, { readonly: true });
  try {
    return database.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM threads").get()?.n ?? -1;
  } finally {
    database.close();
  }
}

function promotionRecords(namespace: string): readonly { phase: string; operationId: string }[] {
  const journal = readHostOperationJournal(resolveDesktopHostRootPaths(namespace));
  return (journal?.operations ?? []).map((record) => ({
    phase: record.phase,
    operationId: record.operationId,
  }));
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const lease of leases.splice(0)) await releaseDesktopLease(lease);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("desktop data-root promotion (V5 plan 1.3)", () => {
  it("refuses promotion while a WAL reader pins the source and preserves every committed thread on retry", async () => {
    const seed = seedPlainRoot(scratch());
    const owner = await acquireDesktopLease(seed.namespace);
    const source = join(seed.namespace, "state.sqlite");
    const writer = new Database(source);
    try {
      writer.pragma("journal_mode = WAL");
      writer.pragma("wal_autocheckpoint = 0");
      const reader = new Database(source, { readonly: true });
      try {
        reader.exec("BEGIN");
        expect(reader.prepare("SELECT count(*) FROM threads").pluck().get()).toBe(2);
        writer.prepare("INSERT INTO threads VALUES (?, ?)").run("new-thread", "durable WAL row");
        await expect(
          ensureDesktopOwnedRoot(owner, { osSealedKey: fixtureCodec(seed) }),
        ).rejects.toThrow(/checkpoint|busy|locked/i);
        expect(existsSync(join(owner.paths.dataRoot, "state.sqlite"))).toBe(false);
        expect(writer.prepare("SELECT count(*) FROM threads").pluck().get()).toBe(3);
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
    await releaseDesktopLease(owner);
    const retry = await acquireDesktopLease(seed.namespace);
    await ensureDesktopOwnedRoot(retry, { osSealedKey: fixtureCodec(seed) });
    expect(threadCount(join(retry.paths.dataRoot, "state.sqlite"))).toBe(3);
    expect(threadCount(source)).toBe(3);
  });

  it("promotes a seeded plain-root profile on the first managed launch and is a no-op on the second", async () => {
    const root = scratch();
    const seed = seedPlainRoot(root);
    const paths = resolveDesktopHostRootPaths(seed.namespace);
    const codec = fixtureCodec(seed);

    // First launch: the lease the admission holds is on the NEW root, and
    // the promotion makes every seeded thread visible from it.
    const firstLease = await acquireDesktopLease(seed.namespace);
    expect(firstLease.paths.dataRoot).toBe(`${seed.namespace}.host-v1`);
    const prepared = await ensureDesktopOwnedRoot(firstLease, { osSealedKey: codec });
    expect(prepared.baseDir).toBe(`${seed.namespace}.host-v1`);

    expect(threadCount(join(paths.dataRoot, "state.sqlite"))).toBe(2);
    expect(readFileSync(join(paths.dataRoot, "settings.json"), "utf8")).toContain("plain-root");
    expect(readFileSync(join(paths.dataRoot, "secret-key.safe"), "utf8").trim()).toBe(seed.sealed);
    expect(readHostRootManifest(paths)?.source).toMatchObject({
      kind: "offline-backup",
      activation: "ready",
      activationVersion: HOST_ACTIVATION_MANIFEST_VERSION,
    });
    const state = JSON.parse(
      readFileSync(join(paths.dataRoot, HOST_CREDENTIAL_STATE_FILE), "utf8"),
    ) as { mode: string; keyFingerprint: string };
    expect(state.mode).toBe("os-sealed");
    expect(state.keyFingerprint).toBe(
      "4bb06f8e4e3a7715d201d573d0aa423762e55dabd61a2c02278fa56cc6d294e0",
    );
    const record = readHostActivationRecordFromPaths(paths);
    expect(record?.sourceBackupPath).toBe(seed.namespace);
    expect(record?.credentialOutcome).toBe("desktop-os-sealed-key");
    expect(record?.resumedAt).toBeUndefined();
    expect(promotionRecords(seed.namespace)).toEqual([
      { phase: "completed", operationId: expect.any(String) },
    ]);
    // The plain root is the preserved pre-promotion copy, byte-identical.
    expect(
      createHash("sha256")
        .update(readFileSync(join(seed.namespace, "state.sqlite")))
        .digest("hex"),
    ).toBe(seed.plainDatabaseSha256);
    expect(existsSync(join(seed.namespace, "host-root.json"))).toBe(false);

    // Second launch: re-acquire under a fresh generation and ensure again —
    // no re-staging, no second journal record, no duplicated data.
    await releaseDesktopLease(firstLease);
    const secondLease = await acquireDesktopLease(seed.namespace);
    await expect(ensureDesktopOwnedRoot(secondLease, { osSealedKey: codec })).resolves.toEqual(
      prepared,
    );
    expect(codec.unseal).toHaveBeenCalledTimes(1);
    expect(threadCount(join(paths.dataRoot, "state.sqlite"))).toBe(2);
    expect(promotionRecords(seed.namespace)).toEqual([
      { phase: "completed", operationId: expect.any(String) },
    ]);
    expect(readHostActivationRecordFromPaths(paths)?.resumedAt).toBeUndefined();
  });

  it("resumes an interrupted promotion whose credential state landed but manifest did not flip", async () => {
    const root = scratch();
    const seed = seedPlainRoot(root);
    const paths = resolveDesktopHostRootPaths(seed.namespace);
    const lease = await acquireDesktopLease(seed.namespace);
    await stageHostImport(lease, {
      sourceBackupPath: seed.namespace,
      sourceDeclaredOffline: true,
      promoteProfileNamespaceSource: true,
    });
    // Crash window: the custody mutation wrote the credential state, but the
    // manifest flip, activation record and journal completion never ran.
    const plan: HostOperationPlanEvidence = {
      credentialOutcome: "desktop-os-sealed-key",
      archivedKeyFiles: [],
      keyFingerprint: secretKeyFingerprint(seed.key),
    };
    const receipt = JSON.parse(readFileSync(join(paths.dataRoot, "host-import.json"), "utf8")) as {
      createdAt: string;
    };
    beginHostOperation(lease, {
      operation: "promotion",
      operationId: receipt.createdAt,
      plan,
    });
    writeHostCredentialState(lease, "os-sealed", seed.key);
    await releaseDesktopLease(lease);

    const resumedLease = await acquireDesktopLease(seed.namespace);
    await expect(
      ensureDesktopOwnedRoot(resumedLease, { osSealedKey: fixtureCodec(seed) }),
    ).resolves.toMatchObject({ baseDir: paths.dataRoot });

    expect(readHostRootManifest(paths)?.source.activation).toBe("ready");
    expect(threadCount(join(paths.dataRoot, "state.sqlite"))).toBe(2);
    const record = readHostActivationRecordFromPaths(paths);
    expect(record?.credentialOutcome).toBe("desktop-os-sealed-key");
    // The redo path re-applies the (deterministic) custody from re-verified
    // staged evidence: a fresh application, not a resumed completion marker.
    expect(record?.resumedAt).toBeUndefined();
    expect(promotionRecords(seed.namespace)).toEqual([
      { phase: "completed", operationId: expect.any(String) },
    ]);
  });

  it("resumes an interrupted promotion whose manifest flipped but whose record and journal did not settle", async () => {
    const root = scratch();
    const seed = seedPlainRoot(root);
    const paths = resolveDesktopHostRootPaths(seed.namespace);
    const lease = await acquireDesktopLease(seed.namespace);
    await stageHostImport(lease, {
      sourceBackupPath: seed.namespace,
      sourceDeclaredOffline: true,
      promoteProfileNamespaceSource: true,
    });
    const receipt = JSON.parse(readFileSync(join(paths.dataRoot, "host-import.json"), "utf8")) as {
      createdAt: string;
      sourceBackupPath: string;
    };
    const plan: HostOperationPlanEvidence = {
      credentialOutcome: "desktop-os-sealed-key",
      archivedKeyFiles: [],
      keyFingerprint: secretKeyFingerprint(seed.key),
    };
    beginHostOperation(lease, { operation: "promotion", operationId: receipt.createdAt, plan });
    writeHostCredentialState(lease, "os-sealed", seed.key);
    const manifest = readHostRootManifest(paths);
    if (manifest === undefined || manifest.source.kind !== "offline-backup") {
      throw new Error("fixture staging manifest missing");
    }
    writeHostRootManifest(lease, {
      ...manifest,
      source: {
        kind: "offline-backup",
        activation: "ready",
        receiptSha256: manifest.source.receiptSha256,
        activationVersion: HOST_ACTIVATION_MANIFEST_VERSION,
        activatedAt: new Date().toISOString(),
      },
    });
    await releaseDesktopLease(lease);

    const resumedLease = await acquireDesktopLease(seed.namespace);
    await ensureDesktopOwnedRoot(resumedLease, { osSealedKey: fixtureCodec(seed) });

    expect(threadCount(join(paths.dataRoot, "state.sqlite"))).toBe(2);
    expect(readHostActivationRecordFromPaths(paths)?.resumedAt).toBeDefined();
    expect(promotionRecords(seed.namespace)).toEqual([
      { phase: "completed", operationId: receipt.createdAt },
    ]);
  });

  it("refuses loudly when both roots exist with data and the owned root is not this promotion", async () => {
    const root = scratch();
    const namespace = join(root, "profile");
    const paths = resolveDesktopHostRootPaths(namespace);
    // An independent, already-activated owned root (for example created by
    // the standalone server), and only then a database in the plain root.
    const lease = await acquireDesktopLease(namespace);
    prepareOwnedHostRoot(lease);
    const seed = seedPlainRoot(root);

    expect(inspectDesktopRootPromotion(paths).kind).toBe("refuse");
    await expect(
      ensureDesktopOwnedRoot(lease, { osSealedKey: fixtureCodec(seed) }),
    ).rejects.toBeInstanceOf(DesktopRootPromotionRefusalError);
    // Nothing was changed: the independent owned root stays as it was.
    expect(readHostRootManifest(paths)?.source).toMatchObject({ kind: "empty" });
    expect(existsSync(join(paths.dataRoot, "state.sqlite"))).toBe(false);
  });

  it("never auto-activates a foreign staged import", async () => {
    const root = scratch();
    const seed = seedPlainRoot(root);
    const paths = resolveDesktopHostRootPaths(seed.namespace);
    const foreign = join(root, "offline-backup");
    mkdirSync(foreign);
    const foreignDatabase = new Database(join(foreign, "state.sqlite"));
    foreignDatabase.exec("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    foreignDatabase.close();
    const lease = await acquireDesktopLease(seed.namespace);
    await stageHostImport(lease, { sourceBackupPath: foreign, sourceDeclaredOffline: true });

    expect(inspectDesktopRootPromotion(paths).kind).toBe("refuse");
    await expect(ensureDesktopOwnedRoot(lease)).rejects.toThrow(/poracode-server activate/u);
  });

  it("records honest session-only custody when OS-backed secret storage is unavailable", async () => {
    const root = scratch();
    const seed = seedPlainRoot(root);
    const paths = resolveDesktopHostRootPaths(seed.namespace);
    const lease = await acquireDesktopLease(seed.namespace);

    await expect(ensureDesktopOwnedRoot(lease)).resolves.toMatchObject({
      baseDir: paths.dataRoot,
    });

    expect(readHostRootManifest(paths)?.source.activation).toBe("ready");
    const state = JSON.parse(
      readFileSync(join(paths.dataRoot, HOST_CREDENTIAL_STATE_FILE), "utf8"),
    ) as { mode: string; keyFingerprint: string | null };
    expect(state.mode).toBe("session-only");
    expect(state.keyFingerprint).toBeNull();
    // The sealed key file is preserved untouched for a later healthy launch.
    expect(readFileSync(join(paths.dataRoot, "secret-key.safe"), "utf8").trim()).toBe(seed.sealed);
  });

  it("starts a fresh owned root for a namespace without promotable data and copies no key", async () => {
    const root = scratch();
    const namespace = join(root, "profile");
    const lease = await acquireDesktopLease(namespace);

    const prepared = await ensureDesktopOwnedRoot(lease);

    const paths = resolveDesktopHostRootPaths(namespace);
    expect(prepared.baseDir).toBe(paths.dataRoot);
    expect(readHostRootManifest(paths)?.source).toMatchObject({
      kind: "empty",
      activation: "ready",
    });
    expect(existsSync(join(paths.dataRoot, HOST_CREDENTIAL_STATE_FILE))).toBe(false);
    expect(promotionRecords(namespace)).toEqual([]);
  });

  it("classifies decisions without a lease", () => {
    const root = scratch();
    const namespace = join(root, "profile");
    const paths = resolveDesktopHostRootPaths(namespace);
    expect(inspectDesktopRootPromotion(paths)).toEqual({ kind: "fresh" });

    seedPlainRoot(root);
    expect(inspectDesktopRootPromotion(paths)).toEqual({ kind: "required" });
  });

  it("classifies a nonempty namespace WITHOUT a database as fresh (non-custodial state only)", async () => {
    // The desktop namespace legitimately holds non-custodial state — the
    // Electron userData directory lives inside it by construction, and
    // harnesses stage exactly such partial profiles. No state.sqlite means
    // no custody lineage: the owned root starts empty and the namespace is
    // left untouched (regression for the g4-probe refusal + modal wedge).
    const root = scratch();
    const namespace = join(root, "profile");
    mkdirSync(join(namespace, "userData", "Session Storage"), { recursive: true });
    writeFileSync(join(namespace, "userData", "Cookies"), "junk");
    const paths = resolveDesktopHostRootPaths(namespace);
    expect(inspectDesktopRootPromotion(paths)).toEqual({ kind: "fresh" });

    const lease = await acquireDesktopLease(namespace);
    const prepared = await ensureDesktopOwnedRoot(lease);
    expect(prepared.baseDir).toBe(paths.dataRoot);
    expect(readHostRootManifest(paths)?.source).toMatchObject({
      kind: "empty",
      activation: "ready",
    });
    // The staged non-custodial namespace state is untouched.
    expect(existsSync(join(namespace, "userData", "Cookies"))).toBe(true);
  });

  it("excludes Chromium caches, copies a nested SingletonLock file, and reports size preflight", async () => {
    const root = scratch();
    const seed = seedPlainRoot(root);
    mkdirSync(join(seed.namespace, "userData", "Cache"), { recursive: true });
    writeFileSync(join(seed.namespace, "userData", "Cache", "data_0"), "cached");
    mkdirSync(join(seed.namespace, "userData", "Code Cache"), { recursive: true });
    writeFileSync(join(seed.namespace, "userData", "Code Cache", "js"), "code-cache");
    mkdirSync(join(seed.namespace, "userData", "GPUCache"), { recursive: true });
    writeFileSync(join(seed.namespace, "userData", "GPUCache", "data_1"), "gpu");
    mkdirSync(join(seed.namespace, "userData", "GPUPersistentCache", "DawnGraphiteCache"), {
      recursive: true,
    });
    writeFileSync(
      join(seed.namespace, "userData", "GPUPersistentCache", "DawnGraphiteCache", "cache.db"),
      "dawn",
    );
    mkdirSync(join(seed.namespace, "userData", "Service Worker", "ScriptCache"), {
      recursive: true,
    });
    writeFileSync(join(seed.namespace, "userData", "Service Worker", "ScriptCache", "index"), "sw");
    mkdirSync(join(seed.namespace, "userData", "Partitions", "p1", "Cache"), { recursive: true });
    writeFileSync(join(seed.namespace, "userData", "Partitions", "p1", "Cache", "x"), "part");
    mkdirSync(join(seed.namespace, "notes"), { recursive: true });
    writeFileSync(join(seed.namespace, "notes", "SingletonLock"), "user-lock-file");
    mkdirSync(join(seed.namespace, "notes", "Cache"), { recursive: true });
    writeFileSync(join(seed.namespace, "notes", "Cache", "keep-me"), "project-cache");
    symlinkSync("poracode-1000.sock", join(seed.namespace, "userData", "SingletonLock"));
    const sizes: number[] = [];
    const progress: Array<[number, number]> = [];
    const paths = resolveDesktopHostRootPaths(seed.namespace);

    const lease = await acquireDesktopLease(seed.namespace);
    await ensureDesktopOwnedRoot(lease, {
      osSealedKey: fixtureCodec(seed),
      onSizePreflight: (bytes) => sizes.push(bytes),
      onCopyProgress: (copied, total) => progress.push([copied, total]),
    });

    const record = readHostActivationRecordFromPaths(paths);
    expect(sizes).toHaveLength(1);
    expect(sizes[0]).toBe(record?.verified.fileBytes);
    expect(progress.at(-1)?.[0]).toBe(record?.verified.fileBytes);
    expect(record?.verified.fileBytes).toBeGreaterThan(0);
    expect(existsSync(join(paths.dataRoot, "userData", "Cache"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, "userData", "Code Cache"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, "userData", "GPUCache"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, "userData", "GPUPersistentCache"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, "userData", "Service Worker"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, "userData", "Partitions", "p1", "Cache"))).toBe(false);
    expect(readFileSync(join(paths.dataRoot, "notes", "SingletonLock"), "utf8")).toBe(
      "user-lock-file",
    );
    expect(readFileSync(join(paths.dataRoot, "notes", "Cache", "keep-me"), "utf8")).toBe(
      "project-cache",
    );
    expect(existsSync(join(paths.dataRoot, "userData", "SingletonLock"))).toBe(false);
  });

  it("skips Chromium runtime singleton symlinks when promoting a live desktop root", async () => {
    // A live desktop's Electron userData holds SingletonCookie/Lock/Socket
    // symlinks naming the RUNNING process's lock/socket. They are process
    // pointers, not data: the promotion must skip them instead of refusing
    // the whole profile (regression for the probe staging refusal), and the
    // promoted root never contains the stale pointers.
    const root = scratch();
    const seed = seedPlainRoot(root);
    mkdirSync(join(seed.namespace, "userData"), { recursive: true });
    symlinkSync("poracode-1000.sock", join(seed.namespace, "userData", "SingletonCookie"));
    symlinkSync("poracode-1000.sock", join(seed.namespace, "userData", "SingletonSocket"));
    const paths = resolveDesktopHostRootPaths(seed.namespace);

    const lease = await acquireDesktopLease(seed.namespace);
    const prepared = await ensureDesktopOwnedRoot(lease, { osSealedKey: fixtureCodec(seed) });
    expect(prepared.baseDir).toBe(paths.dataRoot);
    expect(threadCount(join(paths.dataRoot, "state.sqlite"))).toBe(2);
    // Copied userData content arrives; the runtime pointers do not.
    expect(existsSync(join(paths.dataRoot, "userData"))).toBe(true);
    expect(existsSync(join(paths.dataRoot, "userData", "SingletonCookie"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, "userData", "SingletonSocket"))).toBe(false);
    // The namespace keeps its originals untouched.
    expect(lstatSync(join(seed.namespace, "userData", "SingletonCookie")).isSymbolicLink()).toBe(
      true,
    );
  });

  it("promotes a profile whose managed Node runtime ships relative symlinks", async () => {
    // Regression for the 2.0.0-nightly startup failure: the official Node
    // archive extracted under runtime/ ships bin/corepack, bin/npm and
    // bin/npx as relative links into ../lib/node_modules, and the promotion
    // inventory refused them, so the desktop could not start at all. The
    // links are contained in the walked root, so the promotion preserves
    // them verbatim and the promoted runtime keeps working.
    const root = scratch();
    const seed = seedPlainRoot(root);
    const runtimeBin = join(seed.namespace, "runtime", "node-v22.14.0-darwin-arm64", "bin");
    const runtimeLib = join(
      seed.namespace,
      "runtime",
      "node-v22.14.0-darwin-arm64",
      "lib",
      "node_modules",
    );
    mkdirSync(runtimeBin, { recursive: true });
    mkdirSync(join(runtimeLib, "corepack", "dist"), { recursive: true });
    writeFileSync(join(runtimeBin, "node"), "node-binary");
    writeFileSync(join(runtimeLib, "corepack", "dist", "corepack.js"), "corepack");
    symlinkSync("../lib/node_modules/corepack/dist/corepack.js", join(runtimeBin, "corepack"));
    const paths = resolveDesktopHostRootPaths(seed.namespace);

    const lease = await acquireDesktopLease(seed.namespace);
    const prepared = await ensureDesktopOwnedRoot(lease, { osSealedKey: fixtureCodec(seed) });
    expect(prepared.baseDir).toBe(paths.dataRoot);
    expect(threadCount(join(paths.dataRoot, "state.sqlite"))).toBe(2);
    // The runtime survives the promotion with its links intact and resolving
    // inside the promoted root.
    const promotedBin = join(paths.dataRoot, "runtime", "node-v22.14.0-darwin-arm64", "bin");
    expect(lstatSync(join(promotedBin, "corepack")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(promotedBin, "corepack"), "utf8")).toBe("corepack");
    // The plain root is the preserved pre-promotion copy, links untouched.
    expect(lstatSync(join(runtimeBin, "corepack")).isSymbolicLink()).toBe(true);
  });
});
