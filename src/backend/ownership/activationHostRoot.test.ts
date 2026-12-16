import Database from "@/shared/sqliteCompat";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostOwnerController } from "./HostOwnerController";
import { ExecutionCustodyJournal } from "../executionCustody/ExecutionCustodyJournal.testFixtures";
import { readAndValidateSchema } from "../executionCustody/schema";
import { createSchema as createV1Schema } from "../executionCustody/schema.v1.fixture";
import { HostOwnerLease } from "./hostOwnerLease";
import {
  HOST_ACTIVATION_ARCHIVE_DIR,
  HOST_ACTIVATION_RECORD_FILE,
  HostActivationCooperationRequiredError,
  HostActivationInterruptedError,
  HostActivationNativeCustodyError,
  HostStagedImportMissingError,
  activateStagedHostRoot,
  readHostActivationRecord,
} from "./activationHostRoot";
import { HOST_CREDENTIAL_STATE_FILE, secretKeyFingerprint } from "./hostCredentialState";
import {
  beginHostOperation,
  HOST_OPERATION_JOURNAL_FILE,
  type HostOperationPlanEvidence,
} from "./hostOperationJournal";
import {
  HOST_ACTIVATION_MANIFEST_VERSION,
  readHostRootManifest,
  writeHostRootManifest,
} from "./hostRootManifest";
import { resolveDesktopHostRootPaths, resolveHostRootPaths } from "./hostRootPaths";
import { readHostImportReceiptFromPaths, stageHostImport } from "./stageHostImport";
import {
  HOST_KEY_ADOPTION_OFFER_FILE,
  HostCredentialAdoptionService,
  requestNativeKeyAdoption,
} from "./nativeSecretKey";

const roots: string[] = [];

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "poracode-activation-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function buildOfflineBackup(root: string, keyFile?: { name: string; value: string }): string {
  const source = join(root, "backup");
  mkdirSync(source, { recursive: true });
  const database = new Database(join(source, "state.sqlite"));
  database.exec("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  database.prepare("INSERT INTO app_state (key, value) VALUES ('schema_version', '0')").run();
  database.close();
  writeFileSync(join(source, "settings.json"), '{"synthetic":true}\n');
  if (keyFile) writeFileSync(join(source, keyFile.name), keyFile.value);
  return source;
}

function addExecutionCustody(source: string): void {
  const journal = ExecutionCustodyJournal.open({
    path: join(source, "execution-custody.sqlite"),
    ownerGeneration: randomUUID(),
    writerGeneration: randomUUID(),
  });
  journal.close();
}

async function stageBackup(namespace: string, source: string): Promise<void> {
  const lease = HostOwnerLease.acquire(resolveHostRootPaths(namespace), "headless");
  try {
    await stageHostImport(lease, { sourceBackupPath: source, sourceDeclaredOffline: true });
  } finally {
    lease.release();
  }
}

function headlessKey(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64");
}

/** Seed a running activation journal record the way a crashed attempt left it. */
function seedInterruptedActivation(
  namespace: string,
  operationId: string,
  plan: HostOperationPlanEvidence,
): void {
  const lease = HostOwnerLease.acquire(resolveHostRootPaths(namespace), "headless");
  try {
    beginHostOperation(lease, { operation: "activation", operationId, plan });
  } finally {
    lease.release();
  }
}

function stagedReceiptCreatedAt(namespace: string): string {
  const paths = resolveHostRootPaths(namespace);
  const receipt = JSON.parse(readFileSync(join(paths.dataRoot, "host-import.json"), "utf8")) as {
    createdAt: string;
  };
  return receipt.createdAt;
}

describe("staged host activation (Gate 2.5 S5.1)", () => {
  it("stages and activates a v1 custody snapshot before migrating it on journal open", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const source = buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(4) });
    const sourceCustody = join(source, "execution-custody.sqlite");
    const rootId = randomUUID();
    const authorityId = randomUUID();
    const ownerGeneration = randomUUID();
    const writerGeneration = randomUUID();
    const executionId = randomUUID();
    const digest = "a".repeat(64);
    const original = new Database(sourceCustody);
    try {
      createV1Schema(original);
      original
        .prepare("INSERT INTO execution_authority VALUES (1, ?, 1, ?, ?, ?, 1, 1)")
        .run(rootId, authorityId, ownerGeneration, writerGeneration);
      original
        .prepare("INSERT INTO execution_epochs VALUES (1, ?, ?, ?, ?, 1)")
        .run(rootId, authorityId, ownerGeneration, writerGeneration);
      original
        .prepare(`INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind,
        scope_key, launch_digest, launch_schema_version, state, desired_state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', 'offline-thread', ?, 1, 'dispatching', 'run', 1, 1)`)
        .run(executionId, rootId, digest);
      original
        .prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id,
        scope_kind, scope_key, kind, request_digest, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', 'offline-thread', 'launch', ?, 'dispatching', 1, 1)`)
        .run(executionId, executionId, digest);
    } finally {
      original.close();
    }

    await stageBackup(namespace, source);
    const paths = resolveHostRootPaths(namespace);
    const stagedPath = join(paths.dataRoot, "execution-custody.sqlite");
    const stagedBytes = readFileSync(stagedPath);
    expect(readHostImportReceiptFromPaths(paths)).toMatchObject({
      formatVersion: 2,
      executionCustodySha256: createHash("sha256").update(stagedBytes).digest("hex"),
    });
    const staged = new Database(stagedPath, { readonly: true });
    try {
      expect(readAndValidateSchema(staged)).toBe(1);
      expect(staged.prepare("SELECT scope_key FROM execution_claims").pluck().get()).toBe(
        "offline-thread",
      );
    } finally {
      staged.close();
    }

    const result = await activateStagedHostRoot({ profileNamespace: namespace });
    expect(result.dataRoot).toBe(paths.dataRoot);
    expect(readFileSync(stagedPath)).toEqual(stagedBytes);
    const journal = ExecutionCustodyJournal.open({
      path: stagedPath,
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    try {
      expect(journal.authority).toMatchObject({ rootId, rootEpoch: 2 });
      expect(journal.getClaim(executionId)).toMatchObject({
        scopeKey: "offline-thread",
        state: "dispatching",
        rootEpoch: null,
      });
      expect(journal.getOperation(executionId)).toMatchObject({
        state: "dispatching",
        rootEpoch: null,
      });
    } finally {
      journal.close();
    }
    const migrated = new Database(stagedPath, { readonly: true });
    const sourceCopy = new Database(sourceCustody, { readonly: true });
    try {
      expect(readAndValidateSchema(migrated)).toBe(6);
      expect(readAndValidateSchema(sourceCopy)).toBe(1);
    } finally {
      migrated.close();
      sourceCopy.close();
    }
  });

  it("refuses an uninitialized custody snapshot", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const source = buildOfflineBackup(root);
    const custody = new Database(join(source, "execution-custody.sqlite"));
    custody.exec("CREATE TABLE temporary_custody (value TEXT); DROP TABLE temporary_custody");
    custody.close();
    await expect(stageBackup(namespace, source)).rejects.toThrow(/unsupported schema version/u);
    expect(existsSync(resolveHostRootPaths(namespace).dataRoot)).toBe(false);
  });

  it("activates an intact staged execution custody snapshot", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const source = buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(4) });
    addExecutionCustody(source);
    await stageBackup(namespace, source);
    const result = await activateStagedHostRoot({ profileNamespace: namespace });
    const snapshot = new Database(join(result.dataRoot, "execution-custody.sqlite"), {
      readonly: true,
    });
    try {
      expect(snapshot.prepare("SELECT root_epoch FROM execution_authority").pluck().get()).toBe(1);
    } finally {
      snapshot.close();
    }
  });

  it.each(["tampered", "missing", "journal"] as const)(
    "refuses staged execution custody that is %s",
    async (change) => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const source = buildOfflineBackup(root, {
        name: "secret-key.headless",
        value: headlessKey(4),
      });
      addExecutionCustody(source);
      await stageBackup(namespace, source);
      const paths = resolveHostRootPaths(namespace);
      const custody = join(paths.dataRoot, "execution-custody.sqlite");
      if (change === "tampered") appendFileSync(custody, "tampered");
      if (change === "missing") rmSync(custody);
      if (change === "journal") writeFileSync(`${custody}-wal`, "unresolved");
      await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
        /execution custody|execution-custody/iu,
      );
      expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    },
  );

  it("does not silently ignore custody added to a pre-upgrade v1 receipt", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const source = buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(4) });
    await stageBackup(namespace, source);
    const paths = resolveHostRootPaths(namespace);
    addExecutionCustody(paths.dataRoot);
    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      /execution custody/u,
    );
    expect(readHostRootManifest(paths)?.source.activation).toBe("required");
  });
  it("adopts a staged headless-file key and keeps it across owner restarts", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const key = headlessKey(3);
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.headless", value: key }),
    );

    const result = await activateStagedHostRoot({ profileNamespace: namespace });

    expect(result.credentialOutcome).toBe("adopted-existing-key");
    expect(result.keyFingerprint).toBe(
      "648aa5c579fb30f38af744d97d6ec840c7a91277a499a0d780f3e7314eca090b",
    );
    expect(readFileSync(join(result.dataRoot, "secret-key.headless"), "utf8").trim()).toBe(key);
    // Restart custody: the controller-owned initialization adopts the activated
    // key in one owner generation and again after a full restart.
    const first = HostOwnerController.acquire(namespace, "headless");
    const runtime = await first.initialize({ mode: "headless" });
    expect(runtime.secretStorageKey).toBe(key);
    expect(runtime.credentialCapabilities.canPersistSecrets).toBe(true);
    await first.close();
    const second = HostOwnerController.acquire(namespace, "headless");
    expect((await second.initialize({ mode: "headless" })).secretStorageKey).toBe(key);
    await second.close();
  });

  it("adopts an OS-sealed key through the one-time desktop cooperation protocol", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    mkdirSync(namespace, { recursive: true });
    const key = headlessKey(5);
    const sealed = Buffer.from(`sealed:${key}`).toString("base64");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
    );

    const desktopLease = HostOwnerLease.acquire(resolveDesktopHostRootPaths(namespace), "desktop");
    const service = new HostCredentialAdoptionService({
      lease: desktopLease,
      unseal: async (value, generation) => {
        expect(generation).toBe(desktopLease.generation);
        return Buffer.from(value, "base64").toString().slice("sealed:".length);
      },
    });
    await service.start();
    try {
      const result = await activateStagedHostRoot({
        profileNamespace: namespace,
        unsealCooperation: (sealedKey) =>
          requestNativeKeyAdoption(resolveDesktopHostRootPaths(namespace), sealedKey),
        leasePollMs: 10,
        // The cooperating desktop holds the shared lease; quitting it is the
        // operator action the bounded wait exists for.
        onOwnerWait: () => desktopLease.release(),
      });
      expect(result.credentialOutcome).toBe("adopted-os-sealed-key");
      expect(result.keyFingerprint).toBe(
        "f849d67325facf04177bc663b2dc544051831c589ef581d412f2eba44834e77c",
      );
      // The safe blob was archived out of the key-file scan and the offer was
      // retired before the answer was returned.
      expect(existsSync(join(result.dataRoot, "secret-key.safe"))).toBe(false);
      expect(
        readFileSync(
          join(result.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "secret-key.safe"),
          "utf8",
        ).trim(),
      ).toBe(sealed);
      expect(existsSync(join(namespace, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(false);
      // The adopted key material keeps the imported payloads decryptable.
      const controller = HostOwnerController.acquire(namespace, "headless");
      expect((await controller.initialize({ mode: "headless" })).secretStorageKey).toBe(key);
      await controller.close();
    } finally {
      await service.dispose().catch(() => undefined);
      desktopLease.release();
    }
  });

  it("archives the staged OS-sealed key and starts fresh on the sign-in-again fallback", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const previousKey = headlessKey(7);
    const sealed = Buffer.from(`sealed:${previousKey}`).toString("base64");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
    );

    const result = await activateStagedHostRoot({
      profileNamespace: namespace,
      fallback: "sign-in-again",
    });

    expect(result.credentialOutcome).toBe("fresh-key-sign-in-again");
    expect(result.keyFingerprint).not.toBe(
      "4bb06f8e4e3a7715d201d573d0aa423762e55dabd61a2c02278fa56cc6d294e0",
    );
    expect(existsSync(join(result.dataRoot, "secret-key.safe"))).toBe(false);
    expect(existsSync(join(result.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "secret-key.safe"))).toBe(
      true,
    );
    // A fresh key means imported sealed values can no longer decrypt; the
    // controller-owned path uses the fresh key consistently across restarts.
    const controller = HostOwnerController.acquire(namespace, "headless");
    const fresh = (await controller.initialize({ mode: "headless" })).secretStorageKey;
    expect(secretKeyFingerprint(fresh)).toBe(result.keyFingerprint);
    await controller.close();
    const restarted = HostOwnerController.acquire(namespace, "headless");
    expect((await restarted.initialize({ mode: "headless" })).secretStorageKey).toBe(fresh);
    await restarted.close();
  });

  it("refuses an OS-sealed staged root when cooperation is unavailable", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const sealed = Buffer.from(`sealed:${headlessKey(9)}`).toString("base64");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
    );
    const paths = resolveHostRootPaths(namespace);

    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      HostActivationCooperationRequiredError,
    );
    // Refused-by-default-until-activated stays, and the staged root is intact.
    expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    expect(existsSync(join(paths.dataRoot, "secret-key.safe"))).toBe(true);
    expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
  });

  it("refuses and changes nothing when the staged database no longer matches its hash", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(11) }),
    );
    const paths = resolveHostRootPaths(namespace);
    appendFileSync(join(paths.dataRoot, "state.sqlite"), "tampered");

    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      /staged database no longer matches/u,
    );
    expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
    expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    expect(existsSync(join(paths.dataRoot, "secret-key.headless"))).toBe(true);
  });

  it("refuses when the staged file inventory no longer matches its receipt", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(13) }),
    );
    const paths = resolveHostRootPaths(namespace);
    writeFileSync(join(paths.dataRoot, "unexpected.txt"), "added after staging");

    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      /no longer matches its verified inventory/u,
    );
    expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
  });

  it("refuses a half-adopted root left by a crashed activation instead of re-activating", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const sealed = Buffer.from(`sealed:${headlessKey(19)}`).toString("base64");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
    );
    const paths = resolveHostRootPaths(namespace);
    // Crash point inside applyActivatedCustody: the staged key was archived and
    // its material adopted as the headless key, but the manifest flip, the
    // activation record and the receipt supersession never ran. The single
    // mutation is deliberately not atomic; re-running must detect the changed
    // root loudly and re-stage, never treat the half-adopted state as staged
    // evidence.
    mkdirSync(join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR), { recursive: true, mode: 0o700 });
    renameSync(
      join(paths.dataRoot, "secret-key.safe"),
      join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "secret-key.safe"),
    );
    writeFileSync(join(paths.dataRoot, "secret-key.headless"), `${headlessKey(21)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      /no longer matches its verified inventory/u,
    );
    expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
    expect(readHostRootManifest(paths)?.source.activation).toBe("required");
  });

  it("refuses an unusable cooperation answer without changing the staged root", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    const sealed = Buffer.from(`sealed:${headlessKey(15)}`).toString("base64");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
    );
    const paths = resolveHostRootPaths(namespace);

    await expect(
      activateStagedHostRoot({
        profileNamespace: namespace,
        unsealCooperation: async () => Buffer.alloc(16).toString("base64"),
      }),
    ).rejects.toThrow(/unusable key material/u);
    expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
  });

  /** An offline backup of an OS-native-only root: no key file, custody metadata only. */
  function buildNativeOnlyBackup(root: string): string {
    const source = buildOfflineBackup(root);
    writeFileSync(
      join(source, "credential-migration.json"),
      `${JSON.stringify({
        formatVersion: 1,
        operationId: "11111111-1111-4111-8111-111111111111",
        rootId: "/source/profile.host-v1",
        phase: "native-only",
        revision: 4,
        recordId: "22222222-2222-4222-8222-222222222222",
        backend: "macos-keychain",
        recordFormatVersion: 1,
        sourceSealedDigest: "a".repeat(64),
        createdAt: "2026-09-16T00:00:00.000Z",
        updatedAt: "2026-09-16T00:00:00.000Z",
      })}\n`,
    );
    writeFileSync(join(source, "credential-legacy-archive-22222222.sealed"), "c2VhbGVkLWtleQ==\n");
    writeFileSync(
      join(source, "host-credentials.json"),
      `${JSON.stringify({
        formatVersion: 1,
        profileNamespace: "/source/profile",
        dataRoot: "/source/profile.host-v1",
        mode: "os-sealed",
        keyFingerprint: "b".repeat(64),
      })}\n`,
    );
    return source;
  }

  it("refuses an OS-native-only staged root by default with an explicit diagnostic", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await stageBackup(namespace, buildNativeOnlyBackup(root));
    const paths = resolveHostRootPaths(namespace);

    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      HostActivationNativeCustodyError,
    );
    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      /OS-native-only custody/u,
    );
    expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    expect(existsSync(join(paths.dataRoot, "credential-migration.json"))).toBe(true);
    expect(existsSync(join(paths.dataRoot, "secret-key.headless"))).toBe(false);
    expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
  });

  it("activates an OS-native-only staged root on sign-in-again, archiving stale custody metadata", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await stageBackup(namespace, buildNativeOnlyBackup(root));
    const paths = resolveHostRootPaths(namespace);

    const result = await activateStagedHostRoot({
      profileNamespace: namespace,
      fallback: "sign-in-again",
    });

    expect(result.credentialOutcome).toBe("fresh-key-sign-in-again");
    expect(result.record.stagedCredentialMode).toBe("unknown");
    expect(result.record.archivedKeyFiles).toEqual([
      "credential-migration.json",
      "credential-legacy-archive-22222222.sealed",
    ]);
    const freshKey = readFileSync(join(result.dataRoot, "secret-key.headless"), "utf8").trim();
    expect(secretKeyFingerprint(freshKey)).toBe(result.keyFingerprint);
    expect(existsSync(join(result.dataRoot, "credential-migration.json"))).toBe(false);
    expect(
      existsSync(join(result.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "credential-migration.json")),
    ).toBe(true);
    expect(
      existsSync(
        join(
          result.dataRoot,
          HOST_ACTIVATION_ARCHIVE_DIR,
          "credential-legacy-archive-22222222.sealed",
        ),
      ),
    ).toBe(true);
    expect(
      JSON.parse(readFileSync(join(result.dataRoot, HOST_CREDENTIAL_STATE_FILE), "utf8")).mode,
    ).toBe("headless-file");
    const controller = HostOwnerController.acquire(namespace, "headless");
    expect((await controller.initialize({ mode: "headless" })).secretStorageKey).toBe(freshKey);
    await controller.close();
    expect(readHostRootManifest(paths)?.source.activation).toBe("ready");
  });

  it("still refuses a staged root with no key file and no native custody evidence", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await stageBackup(namespace, buildOfflineBackup(root));

    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      /exactly one credential key file/u,
    );
  });

  it("reports that nothing is staged instead of activating an empty root", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      HostStagedImportMissingError,
    );
  });

  it("records versioned activation evidence and supersedes the staged receipt", async () => {
    const root = scratch();
    const namespace = join(realpathSync.native(root), "profile");
    await stageBackup(
      namespace,
      buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(17) }),
    );
    const paths = resolveHostRootPaths(namespace);

    const result = await activateStagedHostRoot({ profileNamespace: namespace });

    const recordLease = HostOwnerLease.acquire(paths, "headless");
    const record = readHostActivationRecord(recordLease);
    recordLease.release();
    expect(record.formatVersion).toBe(1);
    expect(record.credentialOutcome).toBe("adopted-existing-key");
    expect(record.verified.databaseSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(record.keyFingerprint).toBe(result.keyFingerprint);
    expect(record.archivedKeyFiles).toEqual([]);
    expect(existsSync(join(paths.dataRoot, "host-import.json"))).toBe(false);
    expect(
      existsSync(join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "host-import.staged.json")),
    ).toBe(true);
    expect(existsSync(join(paths.dataRoot, HOST_CREDENTIAL_STATE_FILE))).toBe(true);
    // A second run reports that nothing is staged; it never re-activates.
    await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
      HostStagedImportMissingError,
    );
  });

  describe("interrupted-activation journal recovery (Gates 2-3 Batch 3)", () => {
    it("resumes a crashed activation whose custody already adopted the staged key", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const key = headlessKey(23);
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.headless", value: key }),
      );
      const paths = resolveHostRootPaths(namespace);
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-existing-key",
        archivedKeyFiles: [],
        keyFingerprint: secretKeyFingerprint(key),
      });

      const result = await activateStagedHostRoot({ profileNamespace: namespace });

      expect(result.credentialOutcome).toBe("adopted-existing-key");
      expect(result.record.resumedAt).toBeDefined();
      expect(readHostRootManifest(paths)?.source.activation).toBe("ready");
      expect(readFileSync(join(paths.dataRoot, "secret-key.headless"), "utf8").trim()).toBe(key);
      expect(
        existsSync(join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "host-import.staged.json")),
      ).toBe(true);
      const recordLease = HostOwnerLease.acquire(paths, "headless");
      expect(readHostActivationRecord(recordLease).keyFingerprint).toBe(
        "78b37abf24aecb9a7dea23f58120c6257872846a097471296c9947182aa1c875",
      );
      recordLease.release();
    });

    it("resumes a crashed OS-sealed activation after the archive and key write landed", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const adopted = headlessKey(29);
      const sealed = Buffer.from(`sealed:${adopted}`).toString("base64");
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
      );
      const paths = resolveHostRootPaths(namespace);
      // Crash point: archive rename and key write landed, credential state,
      // manifest flip, receipt supersession and the record never ran.
      mkdirSync(join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR), {
        recursive: true,
        mode: 0o700,
      });
      renameSync(
        join(paths.dataRoot, "secret-key.safe"),
        join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "secret-key.safe"),
      );
      writeFileSync(join(paths.dataRoot, "secret-key.headless"), `${adopted}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-os-sealed-key",
        archivedKeyFiles: ["secret-key.safe"],
        keyFingerprint: secretKeyFingerprint(adopted),
      });

      const result = await activateStagedHostRoot({ profileNamespace: namespace });

      expect(result.credentialOutcome).toBe("adopted-os-sealed-key");
      expect(result.record.resumedAt).toBeDefined();
      expect(existsSync(join(paths.dataRoot, "secret-key.safe"))).toBe(false);
      const controller = HostOwnerController.acquire(namespace, "headless");
      expect((await controller.initialize({ mode: "headless" })).secretStorageKey).toBe(adopted);
      await controller.close();
    });

    it("resumes after a crash that flipped the manifest to ready but missed the activation marker", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const adopted = headlessKey(37);
      const sealed = Buffer.from(`sealed:${adopted}`).toString("base64");
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
      );
      const paths = resolveHostRootPaths(namespace);
      mkdirSync(join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR), {
        recursive: true,
        mode: 0o700,
      });
      renameSync(
        join(paths.dataRoot, "secret-key.safe"),
        join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "secret-key.safe"),
      );
      writeFileSync(join(paths.dataRoot, "secret-key.headless"), `${adopted}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      const flipLease = HostOwnerLease.acquire(paths, "headless");
      const manifest = readHostRootManifest(paths);
      expect(manifest?.source.kind).toBe("offline-backup");
      if (manifest?.source.kind !== "offline-backup") {
        flipLease.release();
        throw new Error("expected staged offline-backup manifest");
      }
      writeHostRootManifest(flipLease, {
        ...manifest,
        source: {
          kind: "offline-backup",
          activation: "ready",
          receiptSha256: manifest.source.receiptSha256,
          activationVersion: HOST_ACTIVATION_MANIFEST_VERSION,
          activatedAt: "2020-01-01T00:00:00.000Z",
        },
      });
      flipLease.release();
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-os-sealed-key",
        archivedKeyFiles: ["secret-key.safe"],
        keyFingerprint: secretKeyFingerprint(adopted),
      });

      const result = await activateStagedHostRoot({ profileNamespace: namespace });

      expect(result.credentialOutcome).toBe("adopted-os-sealed-key");
      expect(result.record.resumedAt).toBeDefined();
      const source = readHostRootManifest(paths)?.source;
      expect(source).toMatchObject({
        kind: "offline-backup",
        activation: "ready",
        activatedAt: "2020-01-01T00:00:00.000Z",
      });
    });

    it("supersedes a stale journal record and re-activates fresh before any custody", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const sealed = Buffer.from(`sealed:${headlessKey(31)}`).toString("base64");
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
      );
      const staleId = "2000-01-01T00:00:00.000Z";
      seedInterruptedActivation(namespace, staleId, {
        credentialOutcome: "fresh-key-sign-in-again",
        archivedKeyFiles: ["secret-key.safe"],
        keyFingerprint: "c".repeat(64),
      });

      const result = await activateStagedHostRoot({
        profileNamespace: namespace,
        fallback: "sign-in-again",
      });

      expect(result.credentialOutcome).toBe("fresh-key-sign-in-again");
      expect(result.record.resumedAt).toBeUndefined();
      const paths = resolveHostRootPaths(namespace);
      const journal = JSON.parse(
        readFileSync(join(paths.dataRoot, HOST_OPERATION_JOURNAL_FILE), "utf8"),
      ) as { operations: { operationId: string; phase: string; note?: string }[] };
      const stale = journal.operations.find((record) => record.operationId === staleId);
      expect(stale?.phase).toBe("failed");
      expect(stale?.note).toMatch(/superseded by a fresh activation attempt/u);
      expect(
        journal.operations.find((record) => record.operationId === result.record.stagedAt)?.phase,
      ).toBe("completed");
    });

    it("refuses a resume whose adopted key does not match the frozen plan fingerprint", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.headless", value: headlessKey(37) }),
      );
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-existing-key",
        archivedKeyFiles: [],
        keyFingerprint: secretKeyFingerprint(headlessKey(38)),
      });

      await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
        HostActivationInterruptedError,
      );
      expect(readHostRootManifest(resolveHostRootPaths(namespace))?.source.activation).toBe(
        "required",
      );
    });

    it("refuses when the planned archive left the root but the key was never written", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const sealed = Buffer.from(`sealed:${headlessKey(39)}`).toString("base64");
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.safe", value: sealed }),
      );
      const paths = resolveHostRootPaths(namespace);
      mkdirSync(join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR), {
        recursive: true,
        mode: 0o700,
      });
      renameSync(
        join(paths.dataRoot, "secret-key.safe"),
        join(paths.dataRoot, HOST_ACTIVATION_ARCHIVE_DIR, "secret-key.safe"),
      );
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-os-sealed-key",
        archivedKeyFiles: ["secret-key.safe"],
        keyFingerprint: "d".repeat(64),
      });

      await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
        /key material is gone/u,
      );
      expect(existsSync(join(paths.dataRoot, HOST_ACTIVATION_RECORD_FILE))).toBe(false);
    });

    it("refuses a resume whose staged database no longer matches its verified hash", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const key = headlessKey(41);
      await stageBackup(
        namespace,
        buildOfflineBackup(root, { name: "secret-key.headless", value: key }),
      );
      const paths = resolveHostRootPaths(namespace);
      appendFileSync(join(paths.dataRoot, "state.sqlite"), "tampered");
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-existing-key",
        archivedKeyFiles: [],
        keyFingerprint: secretKeyFingerprint(key),
      });

      await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
        /no longer matches its verified hash/u,
      );
      expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    });

    it("refuses a resumed activation when staged execution custody changed", async () => {
      const root = scratch();
      const namespace = join(realpathSync.native(root), "profile");
      const key = headlessKey(41);
      const source = buildOfflineBackup(root, { name: "secret-key.headless", value: key });
      addExecutionCustody(source);
      await stageBackup(namespace, source);
      const paths = resolveHostRootPaths(namespace);
      appendFileSync(join(paths.dataRoot, "execution-custody.sqlite"), "tampered");
      seedInterruptedActivation(namespace, stagedReceiptCreatedAt(namespace), {
        credentialOutcome: "adopted-existing-key",
        archivedKeyFiles: [],
        keyFingerprint: secretKeyFingerprint(key),
      });
      await expect(activateStagedHostRoot({ profileNamespace: namespace })).rejects.toThrow(
        /execution custody/u,
      );
      expect(readHostRootManifest(paths)?.source.activation).toBe("required");
    });
  });
});
