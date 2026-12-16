import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "@/shared/atomicFile";
import { restrictToOwner } from "@/shared/restrictToOwner";
import {
  readHostCredentialState,
  secretKeyFingerprint,
  writeHostCredentialState,
  type HostCredentialState,
} from "./hostCredentialState";
import type { HostOwnerLease } from "./hostOwnerLease";
import {
  HOST_ROOT_LAYOUT_VERSION,
  HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE,
  type HostRootPaths,
} from "./hostRootPaths";
import { readHostRootManifest, setHostRootLayoutVersion } from "./hostRootManifest";
import {
  CREDENTIAL_STORE_SERVICE,
  createCredentialMigrationJournal,
  credentialLegacyArchiveFileName,
  readCredentialMigrationJournal,
  transitionCredentialMigrationJournal,
  type CredentialMigrationJournal,
} from "./credentialMigrationJournal";
import {
  credStoreSeal,
  credStoreStatus,
  credStoreUnseal,
  readCredStoreHello,
  type CredStoreBackend,
  type CredStoreCallOptions,
} from "./rustCredStore";

/**
 * Electron-assisted credential custody migration:
 * `safeStorage`-sealed key → OS-native custody (`poracode-credstore`),
 * dual-ready coexistence, fenced cutover to native-only, and verified
 * rollback. The 32-byte key and every `lc-safe:v1:` ciphertext stay
 * byte-identical; only their custody wrapper changes. No plaintext key
 * is ever written to disk — the rollback archive holds the original
 * sealed blob only.
 */
export interface CredentialMigrationDeps extends CredStoreCallOptions {
  /**
   * Injected Electron `safeStorage` unsealer: sealed base64 blob in,
   * base64 32-byte key out. The only component that touches the legacy
   * OS identity; this module never sees Electron itself.
   */
  readonly unsealLegacyBlob: (sealedBase64: string) => Promise<string> | string;
  /** Test seam: runs after the old-reader fence is durable, before retirement. */
  readonly onOldReaderFencePublished?: () => void;
  /** Test seam: runs after the legacy copy is restored, before layout 1 is republished. */
  readonly onLegacyCopyRestoredBeforeFenceReopen?: () => void;
}

export type { CredentialMigrationJournal };

const LEGACY_SEALED_FILE = "secret-key.safe";
const MAX_SEALED_BYTES = 16_384;

function callOptions(deps: CredStoreCallOptions): CredStoreCallOptions {
  return {
    ...(deps.binaryPath ? { binaryPath: deps.binaryPath } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  };
}

function isCanonicalBase64(value: string): boolean {
  return value.length > 0 && Buffer.from(value, "base64").toString("base64") === value;
}

function validateKey(keyBase64: string): Buffer {
  if (!isCanonicalBase64(keyBase64)) {
    throw new Error("The unsealed credential key is not valid base64; it was not replaced.");
  }
  const key = Buffer.from(keyBase64, "base64");
  if (key.length !== 32) {
    throw new Error("The unsealed credential key is not 32 bytes; it was not replaced.");
  }
  return key;
}

function fingerprintMatches(
  key: Buffer,
  state: Pick<HostCredentialState, "keyFingerprint">,
): boolean {
  if (!state.keyFingerprint) return false;
  const expected = Buffer.from(state.keyFingerprint, "hex");
  const actual = Buffer.from(secretKeyFingerprint(key.toString("base64")), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function keysEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function sealedDigest(sealedBase64: string): string {
  return createHash("sha256").update(sealedBase64, "utf8").digest("hex");
}

function readSealedFile(dataRoot: string, fileName: string): string {
  const path = join(dataRoot, fileName);
  let metadata;
  try {
    metadata = lstatSync(path);
  } catch {
    throw new Error("The sealed credential key is missing; it was not regenerated.");
  }
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    metadata.size > MAX_SEALED_BYTES
  ) {
    throw new Error("Invalid sealed credential key file; it was not replaced.");
  }
  const sealed = readFileSync(path, "utf8").trim();
  if (!isCanonicalBase64(sealed)) {
    throw new Error("Invalid sealed credential key; it was not replaced.");
  }
  return sealed;
}

function requireOsSealedState(lease: HostOwnerLease): HostCredentialState {
  const state = readHostCredentialState(lease);
  if (!state || state.mode !== "os-sealed" || !state.keyFingerprint) {
    throw new Error(
      "Credential migration requires an initialized os-sealed credential state; nothing was changed.",
    );
  }
  return state;
}

async function requireNativeBackend(
  lease: HostOwnerLease,
  generation: string,
  deps: CredStoreCallOptions,
  expectedBackend?: CredStoreBackend,
): Promise<CredStoreBackend> {
  const options = callOptions(deps);
  const hello = await readCredStoreHello(options);
  lease.assertActive(generation);
  const status = await credStoreStatus({ ...options, rootDir: lease.paths.dataRoot });
  lease.assertActive(generation);
  if (!status.available || status.backend !== hello.backend) {
    throw new Error("The OS credential store is unavailable; migration is pending.");
  }
  if (expectedBackend && hello.backend !== expectedBackend) {
    throw new Error("The OS credential backend changed since migration began.");
  }
  return hello.backend;
}

async function unsealNativeKey(
  lease: HostOwnerLease,
  generation: string,
  deps: CredStoreCallOptions,
  journal: CredentialMigrationJournal,
): Promise<Buffer> {
  const keyBase64 = await credStoreUnseal({
    ...callOptions(deps),
    service: CREDENTIAL_STORE_SERVICE,
    recordId: journal.recordId,
    rootDir: lease.paths.dataRoot,
  });
  lease.assertActive(generation);
  return validateKey(keyBase64);
}

async function unsealLegacyKey(
  lease: HostOwnerLease,
  generation: string,
  deps: CredentialMigrationDeps,
  sealedBase64: string,
): Promise<Buffer> {
  const keyBase64 = await deps.unsealLegacyBlob(sealedBase64);
  lease.assertActive(generation);
  return validateKey(keyBase64);
}

function writeSealedBlob(dataRoot: string, fileName: string, sealedBase64: string): void {
  const path = join(dataRoot, fileName);
  writeFileAtomic(path, sealedBase64, { encoding: "utf8", mode: 0o600, exactMode: true });
  restrictToOwner(path);
}

function ensureArchive(
  paths: HostRootPaths,
  journal: CredentialMigrationJournal,
  sealedBase64: string,
): string {
  const archiveName = credentialLegacyArchiveFileName(journal.recordId);
  const archivePath = join(paths.dataRoot, archiveName);
  if (existsSync(archivePath)) {
    const archived = readSealedFile(paths.dataRoot, archiveName);
    if (archived !== sealedBase64) {
      throw new Error("The credential archive differs from the sealed legacy key; refusing.");
    }
    return archived;
  }
  writeSealedBlob(paths.dataRoot, archiveName, sealedBase64);
  const archived = readSealedFile(paths.dataRoot, archiveName);
  if (archived !== sealedBase64) {
    throw new Error("The credential archive could not be verified after writing.");
  }
  return archived;
}

/**
 * Move an `os-sealed` root to dual custody: journal `prepared`, seal the
 * existing key into OS-native custody with create-if-absent collision
 * refusal, independently read it back through the separately launched
 * helper identity, and publish `dual-ready`. `secret-key.safe` and
 * `host-credentials.json` stay byte-identical throughout.
 */
export async function migrateCredentialsToDualReady(
  lease: HostOwnerLease,
  deps: CredentialMigrationDeps,
): Promise<CredentialMigrationJournal> {
  const generation = lease.generation;
  lease.assertActive(generation);
  const state = requireOsSealedState(lease);
  const sealed = readSealedFile(lease.paths.dataRoot, LEGACY_SEALED_FILE);
  const digest = sealedDigest(sealed);
  const backend = await requireNativeBackend(lease, generation, deps);

  let journal = readCredentialMigrationJournal(lease.paths);
  if (journal) {
    if (journal.sourceSealedDigest !== digest) {
      throw new Error("The sealed legacy key changed since migration began; refusing.");
    }
    if (journal.backend !== backend) {
      throw new Error("The OS credential backend changed since migration began.");
    }
    if (journal.phase === "cutover-prepared" || journal.phase === "native-only") {
      throw new Error("This root already passed dual-ready; use cutover or rollback.");
    }
  }

  const legacyKey = await unsealLegacyKey(lease, generation, deps, sealed);
  if (!fingerprintMatches(legacyKey, state)) {
    throw new Error(
      "The unsealed legacy key does not match the recorded fingerprint; nothing was changed.",
    );
  }

  if (!journal) {
    journal = createCredentialMigrationJournal(lease, {
      backend,
      sourceSealedDigest: digest,
      phase: "prepared",
    });
  } else if (journal.phase === "baseline-prepared") {
    journal = transitionCredentialMigrationJournal(lease, "prepared");
  }

  const options = callOptions(deps);
  if (journal.phase !== "dual-ready") {
    await credStoreSeal({
      ...options,
      service: CREDENTIAL_STORE_SERVICE,
      recordId: journal.recordId,
      keyBase64: legacyKey.toString("base64"),
      rootDir: lease.paths.dataRoot,
      createIfAbsent: true,
    });
    lease.assertActive(generation);
  }

  const nativeKey = await unsealNativeKey(lease, generation, deps, journal);
  if (!keysEqual(nativeKey, legacyKey) || !fingerprintMatches(nativeKey, state)) {
    throw new Error("The native credential record does not match the legacy key; refusing.");
  }

  const resealed = readSealedFile(lease.paths.dataRoot, LEGACY_SEALED_FILE);
  if (resealed !== sealed || sealedDigest(resealed) !== journal.sourceSealedDigest) {
    throw new Error("The sealed legacy key changed during migration; refusing.");
  }

  if (journal.phase !== "dual-ready") {
    journal = transitionCredentialMigrationJournal(lease, "dual-ready");
  }
  lease.assertActive(generation);
  return journal;
}

/**
 * Cut a dual-ready root over to native-only custody: verify both copies,
 * archive the sealed legacy blob (never plaintext), journal
 * `cutover-prepared`, publish the layout-2 old-reader fence, re-verify
 * native custody, publish `native-only`, and only then retire the active
 * `secret-key.safe`. The fence always lands before retirement, and the
 * journal always lands before the unlink.
 */
export async function cutoverCredentialsToNativeOnly(
  lease: HostOwnerLease,
  deps: CredentialMigrationDeps,
): Promise<CredentialMigrationJournal> {
  const generation = lease.generation;
  lease.assertActive(generation);
  const state = requireOsSealedState(lease);
  let journal = readCredentialMigrationJournal(lease.paths);
  if (!journal) {
    throw new Error("Credential cutover requires a migration journal at dual-ready.");
  }
  const secretPath = join(lease.paths.dataRoot, LEGACY_SEALED_FILE);
  if (journal.phase === "native-only") {
    await requireNativeBackend(lease, generation, deps, journal.backend);
    const nativeKey = await unsealNativeKey(lease, generation, deps, journal);
    if (!fingerprintMatches(nativeKey, state)) {
      throw new Error("The native credential record does not match the recorded fingerprint.");
    }
    // Idempotent retirement: a crash between publishing `native-only` and
    // unlinking the legacy copy leaves `secret-key.safe` behind; remove it now.
    if (existsSync(secretPath)) {
      rmSync(secretPath);
    }
    if (existsSync(secretPath)) {
      throw new Error("The active sealed legacy key could not be retired.");
    }
    lease.assertActive(generation);
    return journal;
  }
  if (journal.phase !== "dual-ready" && journal.phase !== "cutover-prepared") {
    throw new Error("Credential cutover requires the dual-ready phase.");
  }
  const backend = await requireNativeBackend(lease, generation, deps, journal.backend);

  const archiveName = credentialLegacyArchiveFileName(journal.recordId);
  const sealed = existsSync(secretPath)
    ? readSealedFile(lease.paths.dataRoot, LEGACY_SEALED_FILE)
    : readSealedFile(lease.paths.dataRoot, archiveName);
  if (sealedDigest(sealed) !== journal.sourceSealedDigest) {
    throw new Error("The sealed legacy key changed since migration began; refusing.");
  }

  const legacyKey = await unsealLegacyKey(lease, generation, deps, sealed);
  if (!fingerprintMatches(legacyKey, state)) {
    throw new Error(
      "The unsealed legacy key does not match the recorded fingerprint; nothing was changed.",
    );
  }
  const nativeKey = await unsealNativeKey(lease, generation, deps, journal);
  if (
    !keysEqual(nativeKey, legacyKey) ||
    !fingerprintMatches(nativeKey, state) ||
    backend !== journal.backend
  ) {
    throw new Error("The native and legacy credential copies differ; refusing cutover.");
  }

  ensureArchive(lease.paths, journal, sealed);

  if (journal.phase !== "cutover-prepared") {
    journal = transitionCredentialMigrationJournal(lease, "cutover-prepared");
  }

  const reverified = await unsealNativeKey(lease, generation, deps, journal);
  if (!keysEqual(reverified, legacyKey) || !fingerprintMatches(reverified, state)) {
    throw new Error("Native custody could not be reverified; the legacy copy was kept.");
  }

  const manifest = readHostRootManifest(lease.paths);
  if (!manifest) {
    throw new Error("The owned root has no host-root manifest to fence.");
  }
  if (manifest.layoutVersion !== HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE) {
    setHostRootLayoutVersion(lease.paths, lease, HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE);
  }
  deps.onOldReaderFencePublished?.();
  lease.assertActive(generation);
  if (
    readHostRootManifest(lease.paths)?.layoutVersion !== HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE
  ) {
    throw new Error("The old-reader fence was not published; the legacy copy was kept.");
  }

  // Journal `native-only` before retiring the legacy copy: a crash between
  // the journal write and the unlink leaves the host bootable via native
  // custody alone, and a later cutover retry idempotently retires any
  // leftover `secret-key.safe` (see the `native-only` early return above).
  journal = transitionCredentialMigrationJournal(lease, "native-only");
  lease.assertActive(generation);

  if (existsSync(secretPath)) {
    rmSync(secretPath);
  }
  if (existsSync(secretPath)) {
    throw new Error("The active sealed legacy key could not be retired.");
  }
  lease.assertActive(generation);
  return journal;
}

/**
 * Roll a fenced native-only (or not-yet-fenced `cutover-prepared`) root
 * back to dual custody: while still at layout 2, restore and verify the
 * archived sealed legacy copy against native custody and the recorded
 * fingerprint, then — last — drop the fence to layout 1 and journal the
 * return to `dual-ready`. A crash between the fence drop and the journal
 * publish resumes idempotently.
 */
export async function rollbackCredentialsFromNativeOnly(
  lease: HostOwnerLease,
  deps: CredentialMigrationDeps,
): Promise<CredentialMigrationJournal> {
  const generation = lease.generation;
  lease.assertActive(generation);
  const state = requireOsSealedState(lease);
  let journal = readCredentialMigrationJournal(lease.paths);
  if (!journal || (journal.phase !== "native-only" && journal.phase !== "cutover-prepared")) {
    throw new Error("Rollback requires a migration journal at native-only or cutover-prepared.");
  }
  await requireNativeBackend(lease, generation, deps, journal.backend);

  const archiveName = credentialLegacyArchiveFileName(journal.recordId);
  const archivedSealed = readSealedFile(lease.paths.dataRoot, archiveName);
  if (sealedDigest(archivedSealed) !== journal.sourceSealedDigest) {
    throw new Error("The archived sealed key does not match the journal digest; refusing.");
  }
  const legacyKey = await unsealLegacyKey(lease, generation, deps, archivedSealed);
  if (!fingerprintMatches(legacyKey, state)) {
    throw new Error("The archived key does not match the recorded fingerprint; refusing.");
  }
  const nativeKey = await unsealNativeKey(lease, generation, deps, journal);
  if (!keysEqual(nativeKey, legacyKey) || !fingerprintMatches(nativeKey, state)) {
    throw new Error("Native custody does not match the archived key; refusing rollback.");
  }

  const manifest = readHostRootManifest(lease.paths);
  if (!manifest) {
    throw new Error("The owned root has no host-root manifest to reopen.");
  }
  const secretPath = join(lease.paths.dataRoot, LEGACY_SEALED_FILE);
  if (manifest.layoutVersion === HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE) {
    if (existsSync(secretPath)) {
      const active = readSealedFile(lease.paths.dataRoot, LEGACY_SEALED_FILE);
      if (active !== archivedSealed) {
        throw new Error("An active sealed legacy key differs from the archive; refusing.");
      }
    } else {
      writeSealedBlob(lease.paths.dataRoot, LEGACY_SEALED_FILE, archivedSealed);
    }
    const restored = readSealedFile(lease.paths.dataRoot, LEGACY_SEALED_FILE);
    if (restored !== archivedSealed || sealedDigest(restored) !== journal.sourceSealedDigest) {
      throw new Error("The restored sealed legacy key could not be verified.");
    }
    deps.onLegacyCopyRestoredBeforeFenceReopen?.();
    lease.assertActive(generation);
    // Reopen old readers last, only after the legacy copy is verified.
    setHostRootLayoutVersion(lease.paths, lease, HOST_ROOT_LAYOUT_VERSION);
  } else if (manifest.layoutVersion === HOST_ROOT_LAYOUT_VERSION) {
    // Resume after a crash between the fence drop and the journal publish.
    const active = readSealedFile(lease.paths.dataRoot, LEGACY_SEALED_FILE);
    if (active !== archivedSealed) {
      throw new Error("An active sealed legacy key differs from the archive; refusing.");
    }
  } else {
    throw new Error("The host-root layout version is unsupported.");
  }

  journal = transitionCredentialMigrationJournal(lease, "dual-ready");
  lease.assertActive(generation);
  return journal;
}

const HEADLESS_KEY_FILE = "secret-key.headless";

/**
 * Migrate an existing headless-file installation to OS-native-only custody:
 * seal the plaintext headless key into `poracode-credstore` (create-if-absent,
 * read back and compared), journal prepared → dual-ready → cutover-prepared,
 * publish the layout-2 fence, journal `native-only`, and only then retire
 * `secret-key.headless` and switch the recorded state to `os-sealed`. The
 * key and every ciphertext stay byte-identical; no plaintext copy is archived
 * (rollback re-derives the headless file from the native record if ever
 * needed through the verified native read).
 *
 * The journal's `sourceSealedDigest` carries the key fingerprint here: a
 * headless root has no sealed blob to digest, and the fingerprint is already
 * the recorded comparison anchor in `host-credentials.json`.
 *
 * Returns the journal when this call migrated (or resumed) the root, and
 * `undefined` when the root carries no headless-file evidence to migrate
 * (brand-new, environment/session-only, or already cleanly OS-sealed/native).
 * Throws before retiring anything when the OS store is unavailable or the
 * native record collides, so callers can fail soft and keep headless custody.
 * Resumable after a crash at any point: the native-only journal plus either
 * the surviving headless file or the still-headless credential state
 * re-identifies the root on the next boot.
 */
export async function migrateHeadlessCredentialsToNativeOnly(
  lease: HostOwnerLease,
  deps: CredStoreCallOptions,
): Promise<CredentialMigrationJournal | undefined> {
  const generation = lease.generation;
  lease.assertActive(generation);
  const dataRoot = lease.paths.dataRoot;
  const headlessPath = join(dataRoot, HEADLESS_KEY_FILE);
  const hasHeadlessFile = existsSync(headlessPath);
  const state = readHostCredentialState(lease);
  if (state?.mode === "headless-environment" || state?.mode === "session-only") {
    return undefined;
  }
  if (!hasHeadlessFile && state?.mode !== "headless-file") {
    return undefined;
  }

  let keyBase64: string | undefined;
  let expectedFingerprint: string;
  if (hasHeadlessFile) {
    keyBase64 = readSealedFile(dataRoot, HEADLESS_KEY_FILE);
    validateKey(keyBase64);
    expectedFingerprint = secretKeyFingerprint(keyBase64);
    if (
      state &&
      (state.mode === "headless-file" || state.mode === "os-sealed") &&
      state.keyFingerprint !== expectedFingerprint
    ) {
      throw new Error(
        "The headless credential key does not match the recorded fingerprint; nothing was changed.",
      );
    }
  } else {
    // Crash window after the headless file was retired but before the
    // credential state switched: the recorded fingerprint is the anchor.
    if (!state?.keyFingerprint) {
      throw new Error("The recorded headless credential key is missing; nothing was changed.");
    }
    expectedFingerprint = state.keyFingerprint;
  }

  let journal = readCredentialMigrationJournal(lease.paths);
  const backend = await requireNativeBackend(lease, generation, deps, journal?.backend);
  if (journal) {
    if (journal.sourceSealedDigest !== expectedFingerprint) {
      throw new Error("The credential key changed since migration began; refusing.");
    }
  } else {
    journal = createCredentialMigrationJournal(lease, {
      backend,
      sourceSealedDigest: expectedFingerprint,
      phase: "prepared",
    });
  }

  const options = callOptions(deps);
  let nativeKey: Buffer;
  if (journal.phase === "native-only") {
    nativeKey = await unsealNativeKey(lease, generation, deps, journal);
    if (!fingerprintMatches(nativeKey, { keyFingerprint: expectedFingerprint })) {
      throw new Error("The native credential record does not match the recorded fingerprint.");
    }
    if (keyBase64 !== undefined && !keysEqual(nativeKey, Buffer.from(keyBase64, "base64"))) {
      throw new Error("The native and headless credential copies differ; refusing.");
    }
  } else {
    if (keyBase64 === undefined) {
      throw new Error("The headless credential key is missing; it was not regenerated.");
    }
    const legacyKey = Buffer.from(keyBase64, "base64");
    await credStoreSeal({
      ...options,
      service: CREDENTIAL_STORE_SERVICE,
      recordId: journal.recordId,
      keyBase64,
      rootDir: dataRoot,
      createIfAbsent: true,
    });
    lease.assertActive(generation);
    nativeKey = await unsealNativeKey(lease, generation, deps, journal);
    if (
      !keysEqual(nativeKey, legacyKey) ||
      !fingerprintMatches(nativeKey, { keyFingerprint: expectedFingerprint })
    ) {
      throw new Error("The native credential record does not match the headless key; refusing.");
    }
    if (journal.phase === "baseline-prepared" || journal.phase === "prepared") {
      journal = transitionCredentialMigrationJournal(lease, "dual-ready");
    }
    if (journal.phase === "dual-ready") {
      journal = transitionCredentialMigrationJournal(lease, "cutover-prepared");
    }
    const reverified = await unsealNativeKey(lease, generation, deps, journal);
    if (!keysEqual(reverified, legacyKey)) {
      throw new Error("Native custody could not be reverified; the headless copy was kept.");
    }
    const manifest = readHostRootManifest(lease.paths);
    if (!manifest) {
      throw new Error("The owned root has no host-root manifest to fence.");
    }
    if (manifest.layoutVersion !== HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE) {
      setHostRootLayoutVersion(lease.paths, lease, HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE);
    }
    lease.assertActive(generation);
    if (
      readHostRootManifest(lease.paths)?.layoutVersion !== HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE
    ) {
      throw new Error("The old-reader fence was not published; the headless copy was kept.");
    }
    // Journal `native-only` before retiring the plaintext copy, mirroring
    // the sealed cutover: a crash here resumes through the native-only arm.
    journal = transitionCredentialMigrationJournal(lease, "native-only");
    lease.assertActive(generation);
  }

  if (existsSync(headlessPath)) {
    rmSync(headlessPath);
  }
  if (existsSync(headlessPath)) {
    throw new Error("The active headless credential key could not be retired.");
  }
  lease.assertActive(generation);
  if (state?.mode !== "os-sealed") {
    writeHostCredentialState(lease, "os-sealed", keyBase64 ?? nativeKey.toString("base64"));
  }
  lease.assertActive(generation);
  return journal;
}
