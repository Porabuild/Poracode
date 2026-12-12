import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, configureSecretStorageKey } from "@/shared/secretStorage";
import { writeHostCredentialState } from "./hostCredentialState";
import { cleanOwnedKeyFixtures, ownedKeyFixture } from "./fixtures/ownedKeyFixture";
import {
  CREDENTIAL_STORE_SERVICE,
  createCredentialMigrationJournal,
  credentialLegacyArchiveFileName,
  readCredentialMigrationJournal,
  transitionCredentialMigrationJournal,
} from "./credentialMigrationJournal";
import {
  cutoverCredentialsToNativeOnly,
  migrateCredentialsToDualReady,
  migrateHeadlessCredentialsToNativeOnly,
  rollbackCredentialsFromNativeOnly,
  type CredentialMigrationDeps,
} from "./credentialMigration";
import { readHostRootManifest, setHostRootLayoutVersion } from "./hostRootManifest";
import { HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE } from "./hostRootPaths";
import { credStoreSeal, credStoreUnseal, readCredStoreHello } from "./rustCredStore";

const keyA = Buffer.alloc(32, 7).toString("base64");
const keyB = Buffer.alloc(32, 8).toString("base64");
const keyC = Buffer.alloc(32, 9).toString("base64");

const thisDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(thisDirectory, "../../..");
const binaryPath = process.env.PORACODE_CREDSTORE_BIN
  ? resolve(process.env.PORACODE_CREDSTORE_BIN)
  : join(
      repoRoot,
      "native",
      "target",
      "debug",
      process.platform === "win32" ? "poracode-credstore.exe" : "poracode-credstore",
    );

const vaultDirs: string[] = [];

beforeAll(() => {
  if (process.env.PORACODE_CREDSTORE_BIN && existsSync(binaryPath)) return;
  // Exercise the real compiled helper; an incremental Cargo build is a
  // no-op when `cargo test -p poracode-credstore` already built it.
  execFileSync("cargo", ["build", "-p", "poracode-credstore"], {
    cwd: join(repoRoot, "native"),
    stdio: "pipe",
    timeout: 300_000,
    env: process.env,
  });
}, 300_000);

afterEach(() => {
  cleanOwnedKeyFixtures();
  for (const dir of vaultDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sealedForm(keyBase64: string): string {
  return Buffer.from(`sealed:${keyBase64}`).toString("base64");
}

function syntheticUnsealer(sealedBase64: string): string {
  return Buffer.from(sealedBase64, "base64").toString("utf8").slice("sealed:".length);
}

interface Fixture {
  readonly fx: ReturnType<typeof ownedKeyFixture>;
  readonly sealed: string;
  readonly vault: string;
  readonly deps: CredentialMigrationDeps;
  readonly ciphertext: string;
}

function osSealedFixture(
  overrides: { readonly unsealLegacyBlob?: CredentialMigrationDeps["unsealLegacyBlob"] } = {},
): Fixture {
  const fx = ownedKeyFixture("desktop");
  const vault = mkdtempSync(join(tmpdir(), "poracode-credstore-vault-"));
  vaultDirs.push(vault);
  const sealed = sealedForm(keyA);
  writeFileSync(join(fx.paths.dataRoot, "secret-key.safe"), sealed);
  writeHostCredentialState(fx.lease, "os-sealed", keyA);
  configureSecretStorageKey(keyA);
  const ciphertext = encryptSecret(fx.paths.dataRoot, "synthetic-provider-token-value");
  writeFileSync(
    join(fx.paths.dataRoot, "settings.json"),
    `${JSON.stringify({ secret: ciphertext })}\n`,
  );
  const deps: CredentialMigrationDeps = {
    unsealLegacyBlob: overrides.unsealLegacyBlob ?? syntheticUnsealer,
    binaryPath,
    env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: vault },
  };
  return { fx, sealed, vault, deps, ciphertext };
}

function decrypts(fixture: Fixture): string {
  configureSecretStorageKey(keyA);
  const stored = JSON.parse(
    readFileSync(join(fixture.fx.paths.dataRoot, "settings.json"), "utf8"),
  ) as { secret: string };
  expect(stored.secret).toBe(fixture.ciphertext);
  return decryptSecret(fixture.fx.paths.dataRoot, stored.secret);
}

describe("credential migration lifecycle against the real poracode-credstore binary", () => {
  it("runs prepared -> dual-ready -> cutover-prepared -> native-only -> rollback without rewriting ciphertext", async () => {
    const fixture = osSealedFixture();
    const { fx } = fixture;
    const hello = await readCredStoreHello(fixture.deps);
    expect(hello.helper).toBe("poracode-credstore");
    expect(hello.protocolVersion).toBe(1);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");

    const dual = await migrateCredentialsToDualReady(fx.lease, fixture.deps);
    expect(dual.phase).toBe("dual-ready");
    expect(dual.revision).toBe(2);
    expect(dual.backend).toBe(hello.backend);
    expect(dual.sourceSealedDigest).toBe(
      createHash("sha256").update(fixture.sealed, "utf8").digest("hex"),
    );
    // Legacy wrapper and fingerprint state are untouched; layout still 1.
    expect(readFileSync(join(fx.paths.dataRoot, "secret-key.safe"), "utf8")).toBe(fixture.sealed);
    expect(readFileSync(join(fx.paths.dataRoot, "host-credentials.json"), "utf8")).toContain(
      createHash("sha256").update(Buffer.from(keyA, "base64")).digest("hex"),
    );
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(1);
    expect(
      await credStoreUnseal({
        ...fixture.deps,
        service: CREDENTIAL_STORE_SERVICE,
        recordId: dual.recordId,
        rootDir: fx.paths.dataRoot,
      }),
    ).toBe(keyA);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");

    const fenceObservations: Array<{ layout: number; secretExists: boolean }> = [];
    const cutover = await cutoverCredentialsToNativeOnly(fx.lease, {
      ...fixture.deps,
      onOldReaderFencePublished: () => {
        fenceObservations.push({
          layout: readHostRootManifest(fx.paths)?.layoutVersion ?? -1,
          secretExists: existsSync(join(fx.paths.dataRoot, "secret-key.safe")),
        });
      },
    });
    expect(cutover.phase).toBe("native-only");
    expect(cutover.revision).toBe(4);
    // The fence was durable BEFORE the active sealed copy was retired.
    expect(fenceObservations).toEqual([{ layout: 2, secretExists: true }]);
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(2);
    expect(existsSync(join(fx.paths.dataRoot, "secret-key.safe"))).toBe(false);
    const archiveName = credentialLegacyArchiveFileName(cutover.recordId);
    expect(archiveName.startsWith("secret-key.")).toBe(false);
    expect(readFileSync(join(fx.paths.dataRoot, archiveName), "utf8")).toBe(fixture.sealed);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");

    const reopenObservations: Array<{ layout: number; secretExists: boolean }> = [];
    const rolledBack = await rollbackCredentialsFromNativeOnly(fx.lease, {
      ...fixture.deps,
      onLegacyCopyRestoredBeforeFenceReopen: () => {
        reopenObservations.push({
          layout: readHostRootManifest(fx.paths)?.layoutVersion ?? -1,
          secretExists: existsSync(join(fx.paths.dataRoot, "secret-key.safe")),
        });
      },
    });
    expect(rolledBack.phase).toBe("dual-ready");
    // The legacy copy was restored BEFORE layout 1 was republished.
    expect(reopenObservations).toEqual([{ layout: 2, secretExists: true }]);
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(1);
    expect(readFileSync(join(fx.paths.dataRoot, "secret-key.safe"), "utf8")).toBe(fixture.sealed);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");
    expect(readCredentialMigrationJournal(fx.paths)?.phase).toBe("dual-ready");
  }, 60_000);

  it("refuses a colliding native record and leaves the legacy key untouched", async () => {
    const fixture = osSealedFixture();
    const { fx } = fixture;
    const hello = await readCredStoreHello(fixture.deps);
    const journal = createCredentialMigrationJournal(fx.lease, {
      backend: hello.backend,
      sourceSealedDigest: createHash("sha256").update(fixture.sealed, "utf8").digest("hex"),
    });
    await credStoreSeal({
      ...fixture.deps,
      service: CREDENTIAL_STORE_SERVICE,
      recordId: journal.recordId,
      keyBase64: keyB,
      rootDir: fx.paths.dataRoot,
      createIfAbsent: true,
    });
    await expect(migrateCredentialsToDualReady(fx.lease, fixture.deps)).rejects.toThrow(
      /different OS credential record/u,
    );
    expect(readFileSync(join(fx.paths.dataRoot, "secret-key.safe"), "utf8")).toBe(fixture.sealed);
    expect(readCredentialMigrationJournal(fx.paths)?.phase).toBe("prepared");
    expect(
      await credStoreUnseal({
        ...fixture.deps,
        service: CREDENTIAL_STORE_SERVICE,
        recordId: journal.recordId,
        rootDir: fx.paths.dataRoot,
      }),
    ).toBe(keyB);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");
  }, 60_000);

  it("refuses a fingerprint mismatch without journaling, sealing, or rotating the key", async () => {
    const fixture = osSealedFixture({
      unsealLegacyBlob: () => keyC,
    });
    await expect(migrateCredentialsToDualReady(fixture.fx.lease, fixture.deps)).rejects.toThrow(
      /does not match the recorded fingerprint/u,
    );
    const { fx } = fixture;
    expect(readFileSync(join(fx.paths.dataRoot, "secret-key.safe"), "utf8")).toBe(fixture.sealed);
    expect(readCredentialMigrationJournal(fx.paths)).toBeUndefined();
    expect(readdirSync(fixture.vault).filter((name) => name.startsWith("vault-"))).toEqual([]);
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(1);
  }, 60_000);

  it("rolls back from cutover-prepared after the fence was published", async () => {
    const fixture = osSealedFixture();
    const { fx } = fixture;
    const dual = await migrateCredentialsToDualReady(fx.lease, fixture.deps);
    // Reproduce the crash point inside cutover: the sealed archive exists,
    // the journal reached `cutover-prepared`, and the layout-2 fence landed,
    // but `native-only` was never published.
    writeFileSync(
      join(fx.paths.dataRoot, credentialLegacyArchiveFileName(dual.recordId)),
      fixture.sealed,
    );
    transitionCredentialMigrationJournal(fx.lease, "cutover-prepared");
    setHostRootLayoutVersion(fx.paths, fx.lease, HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE);
    expect(readCredentialMigrationJournal(fx.paths)?.phase).toBe("cutover-prepared");
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(2);

    const rolledBack = await rollbackCredentialsFromNativeOnly(fx.lease, fixture.deps);
    expect(rolledBack.phase).toBe("dual-ready");
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(1);
    expect(readFileSync(join(fx.paths.dataRoot, "secret-key.safe"), "utf8")).toBe(fixture.sealed);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");
  }, 60_000);

  it("migrates a headless-file installation to native-only and retires the plaintext key", async () => {
    const fx = ownedKeyFixture("headless");
    const vault = mkdtempSync(join(tmpdir(), "poracode-credstore-vault-"));
    vaultDirs.push(vault);
    writeFileSync(join(fx.paths.dataRoot, "secret-key.headless"), `${keyA}\n`);
    writeHostCredentialState(fx.lease, "headless-file", keyA);
    configureSecretStorageKey(keyA);
    const ciphertext = encryptSecret(fx.paths.dataRoot, "synthetic-provider-token-value");
    writeFileSync(
      join(fx.paths.dataRoot, "settings.json"),
      `${JSON.stringify({ secret: ciphertext })}\n`,
    );
    const deps = { binaryPath, env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: vault } };

    const journal = await migrateHeadlessCredentialsToNativeOnly(fx.lease, deps);

    expect(journal?.phase).toBe("native-only");
    expect(journal?.revision).toBe(4);
    expect(existsSync(join(fx.paths.dataRoot, "secret-key.headless"))).toBe(false);
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(2);
    const state = JSON.parse(
      readFileSync(join(fx.paths.dataRoot, "host-credentials.json"), "utf8"),
    ) as { mode: string; keyFingerprint: string };
    expect(state.mode).toBe("os-sealed");
    expect(state.keyFingerprint).toBe(
      createHash("sha256").update(Buffer.from(keyA, "base64")).digest("hex"),
    );
    expect(
      await credStoreUnseal({
        ...deps,
        service: CREDENTIAL_STORE_SERVICE,
        recordId: journal!.recordId,
        rootDir: fx.paths.dataRoot,
      }),
    ).toBe(keyA);
    configureSecretStorageKey(keyA);
    expect(decryptSecret(fx.paths.dataRoot, ciphertext)).toBe("synthetic-provider-token-value");
    // A clean native-only root carries no headless evidence any more; the
    // caller keeps OS-native custody through its normal eligibility path.
    expect(await migrateHeadlessCredentialsToNativeOnly(fx.lease, deps)).toBeUndefined();
  }, 60_000);

  it("preserves the headless key untouched when the OS credential store is unavailable", async () => {
    const fx = ownedKeyFixture("headless");
    const vault = mkdtempSync(join(tmpdir(), "poracode-credstore-vault-"));
    vaultDirs.push(vault);
    writeFileSync(join(fx.paths.dataRoot, "secret-key.headless"), `${keyA}\n`);
    writeHostCredentialState(fx.lease, "headless-file", keyA);

    await expect(
      migrateHeadlessCredentialsToNativeOnly(fx.lease, {
        binaryPath: join(vault, "missing-poracode-credstore"),
        env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: vault },
      }),
    ).rejects.toThrow(/unavailable/u);

    expect(readFileSync(join(fx.paths.dataRoot, "secret-key.headless"), "utf8")).toBe(`${keyA}\n`);
    const state = JSON.parse(
      readFileSync(join(fx.paths.dataRoot, "host-credentials.json"), "utf8"),
    ) as { mode: string };
    expect(state.mode).toBe("headless-file");
    expect(readCredentialMigrationJournal(fx.paths)).toBeUndefined();
    expect(readHostRootManifest(fx.paths)?.layoutVersion).toBe(1);
  }, 60_000);

  it("idempotently retires a leftover secret-key.safe on a native-only cutover retry", async () => {
    const fixture = osSealedFixture();
    const { fx } = fixture;
    await migrateCredentialsToDualReady(fx.lease, fixture.deps);
    const cutover = await cutoverCredentialsToNativeOnly(fx.lease, fixture.deps);
    expect(cutover.phase).toBe("native-only");
    expect(existsSync(join(fx.paths.dataRoot, "secret-key.safe"))).toBe(false);

    // Simulate a crash after journaling `native-only` but before the unlink:
    // the legacy copy is still present, and a retry must retire it.
    writeFileSync(join(fx.paths.dataRoot, "secret-key.safe"), fixture.sealed);
    const retried = await cutoverCredentialsToNativeOnly(fx.lease, fixture.deps);
    expect(retried.phase).toBe("native-only");
    expect(retried.revision).toBe(cutover.revision);
    expect(existsSync(join(fx.paths.dataRoot, "secret-key.safe"))).toBe(false);
    expect(decrypts(fixture)).toBe("synthetic-provider-token-value");
  }, 60_000);
});
