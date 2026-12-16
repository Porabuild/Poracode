import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "@/shared/atomicFile";
import type { NativeSecretValue } from "@/shared/hostCredentialProtocol";
export type { NativeSecretValue } from "@/shared/hostCredentialProtocol";
import {
  CREDENTIAL_STORE_SERVICE,
  readCredentialMigrationJournal,
} from "./credentialMigrationJournal";
import type { HostOwnerLease } from "./hostOwnerLease";
import {
  prepareOwnedHostRoot,
  readHostRootManifest,
  setHostRootLayoutVersion,
} from "./hostRootManifest";
import { HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE } from "./hostRootPaths";
import {
  readHostCredentialState,
  secretKeyFingerprint,
  writeHostCredentialState,
  type HostCredentialMode,
} from "./hostCredentialState";
import {
  CredStoreError,
  credStoreSeal,
  credStoreUnseal,
  type CredStoreCallOptions,
} from "./rustCredStore";

/** Native code transforms bytes only. It never receives a root or key-file path. */
export interface NativeSecretCodec {
  seal(request: NativeSecretValue): Promise<NativeSecretValue>;
  unseal(request: NativeSecretValue): Promise<NativeSecretValue>;
}

export type OwnedSecretKeyOptions =
  | { readonly mode: "headless"; readonly environmentKey?: string }
  | {
      readonly mode: "os-sealed";
      readonly codec: NativeSecretCodec;
      /**
       * OS-native custody (`poracode-credstore`) used when a migration
       * journal records this root as `native-only`; ignored otherwise
       * (the `secret-key.safe` path stays authoritative pre-cutover).
       */
      readonly credStore?: CredStoreCallOptions;
      /**
       * Explicit ownership activation for a root that already carries a
       * database but no credential state: permit minting a fresh key
       * instead of refusing. Honored only when the root holds no
       * `secret-key.*` file, so it never infers provenance from an
       * existing key file. Defaults to `false` (the guard stays on).
       * The desktop shell sets this for a root its promotion already
       * activated with the `fresh-key-sign-in-again` outcome.
       */
      readonly allowExistingUnclaimedDatabase?: boolean;
    }
  /**
   * Brand-new roots starting directly in OS-native custody. Recorded in
   * `host-credentials.json` as `HostCredentialMode "os-sealed"` (existing
   * format v1), so no credential-state version bump is needed; no
   * `secret-key.*` file is ever created or read in this mode.
   */
  | {
      readonly mode: "os-native";
      readonly credStore?: CredStoreCallOptions;
      /** See `allowExistingUnclaimedDatabase` on the `os-sealed` variant. */
      readonly allowExistingUnclaimedDatabase?: boolean;
    }
  | {
      readonly mode: "session-only";
      /** See `allowExistingUnclaimedDatabase` on the `os-sealed` variant. */
      readonly allowExistingUnclaimedDatabase?: boolean;
    };

const initializing = new WeakMap<HostOwnerLease, { signature: string; result: Promise<string> }>();

function isBase64(value: string): boolean {
  return value.length > 0 && Buffer.from(value, "base64").toString("base64") === value;
}
function validKey(value: string): boolean {
  return isBase64(value) && Buffer.from(value, "base64").length === 32;
}

function readKeyFile(root: string, name: string): string | undefined {
  const path = join(root, name);
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 16_384) {
      throw new Error("Invalid stored credential key file; it was not replaced.");
    }
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

async function transformNativeKey(
  lease: HostOwnerLease,
  codec: NativeSecretCodec,
  operation: "seal" | "unseal",
  value: string,
): Promise<string> {
  const ownerGeneration = lease.generation;
  lease.assertActive(ownerGeneration);
  let reply: NativeSecretValue;
  try {
    reply = await codec[operation]({ ownerGeneration, value });
  } catch {
    lease.assertActive(ownerGeneration);
    throw new Error("OS-backed credential key operation failed; the existing key was preserved.");
  }
  lease.assertActive(ownerGeneration);
  if (!reply || typeof reply.ownerGeneration !== "string" || typeof reply.value !== "string")
    throw new Error("Invalid OS-backed credential key response.");
  lease.assertActive(reply.ownerGeneration);
  return reply.value;
}

function credStoreCallOptions(options: CredStoreCallOptions | undefined): CredStoreCallOptions {
  return {
    ...(options?.binaryPath ? { binaryPath: options.binaryPath } : {}),
    ...(options?.env ? { env: options.env } : {}),
  };
}

/**
 * Stable OS-store record ID for a root that started in `os-native` mode.
 * The host-root manifest carries no `hostRootId` field, so the record is
 * keyed by a digest of `manifest.dataRoot` — the same stable root identity
 * the migration journal records as `rootId` — which is stable across
 * restarts of the same owned root and carries no path separators.
 */
function osNativeRecordId(dataRoot: string): string {
  return `os-native-${createHash("sha256").update(dataRoot, "utf8").digest("hex")}`;
}

async function credStoreUnsealKey(
  lease: HostOwnerLease,
  generation: string,
  credStore: CredStoreCallOptions | undefined,
  recordId: string,
): Promise<string> {
  lease.assertActive(generation);
  let key: string;
  try {
    key = await credStoreUnseal({
      ...credStoreCallOptions(credStore),
      service: CREDENTIAL_STORE_SERVICE,
      recordId,
      rootDir: lease.paths.dataRoot,
    });
  } catch {
    lease.assertActive(generation);
    throw new Error("OS-native credential key operation failed; the existing key was preserved.");
  }
  lease.assertActive(generation);
  return key;
}

async function credStoreSealKey(
  lease: HostOwnerLease,
  generation: string,
  credStore: CredStoreCallOptions | undefined,
  recordId: string,
  keyBase64: string,
): Promise<void> {
  lease.assertActive(generation);
  try {
    await credStoreSeal({
      ...credStoreCallOptions(credStore),
      service: CREDENTIAL_STORE_SERVICE,
      recordId,
      keyBase64,
      rootDir: lease.paths.dataRoot,
      createIfAbsent: true,
    });
  } catch {
    lease.assertActive(generation);
    throw new Error("OS-native credential key operation failed; the existing key was preserved.");
  }
  lease.assertActive(generation);
}

async function initializeKey(
  lease: HostOwnerLease,
  options: OwnedSecretKeyOptions,
): Promise<string> {
  const generation = lease.generation;
  const environmentKey = options.mode === "headless" ? options.environmentKey?.trim() : undefined;
  if (environmentKey !== undefined && !validKey(environmentKey)) {
    throw new Error("PORACODE_SECRET_STORAGE_KEY must be a base64-encoded 32-byte key.");
  }
  prepareOwnedHostRoot(lease);
  const manifest = readHostRootManifest(lease.paths);
  const state = readHostCredentialState(lease);
  const keyFiles = readdirSync(lease.paths.dataRoot).filter((name) =>
    name.startsWith("secret-key."),
  );
  if (
    keyFiles.length > 1 ||
    keyFiles.some((name) => name !== "secret-key.safe" && name !== "secret-key.headless")
  ) {
    throw new Error("Unknown or conflicting credential key files; no key was replaced.");
  }
  // An existing database with no credential state normally refuses: minting
  // a key here would silently orphan the credentials sealed under the
  // original one. The sole exception is explicit activation — and even
  // then only with no `secret-key.*` file present, because an existing key
  // file is exactly the provenance this guard refuses to infer. Headless
  // mode never carries the opt-in, so unclaimed headless roots stay refused.
  const allowUnclaimed =
    options.mode !== "headless" &&
    options.allowExistingUnclaimedDatabase === true &&
    keyFiles.length === 0;
  if (!state && !allowUnclaimed && existsSync(join(lease.paths.dataRoot, "state.sqlite"))) {
    throw new Error(
      "Existing database credentials require explicit ownership activation; no key was created.",
    );
  }
  let mode: HostCredentialMode =
    options.mode === "headless"
      ? environmentKey === undefined
        ? "headless-file"
        : "headless-environment"
      : options.mode === "os-native"
        ? "os-sealed"
        : options.mode;
  // Matching explicit injection may reuse an existing file-backed installation;
  // removing that injection on its next restart must not silently change modes.
  if (
    options.mode === "headless" &&
    (state?.mode === "headless-file" || (!state && keyFiles[0] === "secret-key.headless"))
  )
    mode = "headless-file";
  if (state && state.mode !== mode)
    throw new Error(
      "Credential mode change requires explicit activation; the existing key was preserved.",
    );
  if (
    (keyFiles[0] === "secret-key.safe" && mode !== "os-sealed") ||
    (keyFiles[0] === "secret-key.headless" && mode !== "headless-file")
  ) {
    throw new Error(
      "Stored credential key belongs to another mode; the existing key was preserved.",
    );
  }
  let key: string;
  if (mode === "session-only") {
    key = randomBytes(32).toString("base64");
  } else if (mode === "headless-file" || mode === "headless-environment") {
    const stored = readKeyFile(lease.paths.dataRoot, "secret-key.headless");
    if (stored !== undefined && !validKey(stored))
      throw new Error("Invalid stored headless credential key; it was not replaced.");
    if (environmentKey !== undefined && stored !== undefined && environmentKey !== stored) {
      throw new Error("Injected and stored credential keys differ; neither key was replaced.");
    }
    if (mode === "headless-environment") key = environmentKey!;
    else if (stored !== undefined) key = stored;
    else {
      if (state)
        throw new Error("The recorded headless credential key is missing; it was not regenerated.");
      key = randomBytes(32).toString("base64");
      writeFileAtomic(join(lease.paths.dataRoot, "secret-key.headless"), key, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
  } else if (options.mode === "os-native") {
    // OS-native custody only: never create or read `secret-key.safe` /
    // `secret-key.headless`, and fail closed on any conflicting file. The one
    // exception is a leftover `secret-key.safe` from a crash between
    // journaling `native-only` and unlinking it: native custody is already
    // authoritative there, so boot proceeds from the credstore record and
    // the leftover is ignored (never unsealed through the legacy codec).
    const journal = readCredentialMigrationJournal(lease.paths);
    const nativeOnlyLeftoverSafe =
      journal?.phase === "native-only" &&
      keyFiles.length === 1 &&
      keyFiles[0] === "secret-key.safe";
    if (keyFiles.length > 0 && !nativeOnlyLeftoverSafe) {
      throw new Error(
        "OS-native credential storage conflicts with an existing secret-key file; no key was read or replaced.",
      );
    }
    const recordId =
      journal?.phase === "native-only"
        ? journal.recordId
        : osNativeRecordId(manifest?.dataRoot ?? lease.paths.dataRoot);
    if (state) {
      key = await credStoreUnsealKey(lease, generation, options.credStore, recordId);
      if (!validKey(key)) throw new Error("Invalid unsealed credential key; it was not replaced.");
    } else {
      // Fence older v1 readers out before minting or adopting a key, so a
      // legacy reader cannot create a competing key beside this record.
      if (manifest?.layoutVersion !== HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE) {
        setHostRootLayoutVersion(lease.paths, lease, HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE);
        lease.assertActive(generation);
      }
      // A crash between sealing and writing credential state leaves a
      // record with no state: adopt the existing deterministic record
      // instead of minting a fresh key that would collide forever.
      let adoptedKey: string | undefined;
      try {
        adoptedKey = await credStoreUnseal({
          ...credStoreCallOptions(options.credStore),
          service: CREDENTIAL_STORE_SERVICE,
          recordId,
          rootDir: lease.paths.dataRoot,
        });
        lease.assertActive(generation);
      } catch (error) {
        lease.assertActive(generation);
        if (!(error instanceof CredStoreError) || error.code !== "not_found") {
          throw new Error(
            "OS-native credential key operation failed; the existing key was preserved.",
            { cause: error },
          );
        }
      }
      if (adoptedKey !== undefined) {
        if (!validKey(adoptedKey))
          throw new Error("Invalid unsealed credential key; it was not replaced.");
        key = adoptedKey;
      } else {
        key = randomBytes(32).toString("base64");
        await credStoreSealKey(lease, generation, options.credStore, recordId, key);
      }
    }
  } else {
    if (options.mode !== "os-sealed")
      throw new Error("OS-backed credential storage is unavailable.");
    const journal = readCredentialMigrationJournal(lease.paths);
    if (journal?.phase === "native-only") {
      // Cut over to native-only custody: `secret-key.safe` was retired by
      // the fence-first cutover and must not be read here (a leftover from
      // a crash after journaling `native-only` is simply ignored); the
      // Electron codec is not consulted either. The recorded fingerprint
      // check below anchors the unsealed key to this root.
      key = await credStoreUnsealKey(lease, generation, options.credStore, journal.recordId);
      if (!validKey(key)) throw new Error("Invalid unsealed credential key; it was not replaced.");
      if (state && state.keyFingerprint !== secretKeyFingerprint(key)) {
        throw new Error("The credential key no longer matches this profile; no key was replaced.");
      }
    } else {
      const stored = readKeyFile(lease.paths.dataRoot, "secret-key.safe");
      if (stored !== undefined) {
        if (!isBase64(stored))
          throw new Error("Invalid sealed credential key; it was not replaced.");
        key = await transformNativeKey(lease, options.codec, "unseal", stored);
        if (!validKey(key))
          throw new Error("Invalid unsealed credential key; it was not replaced.");
      } else {
        if (state)
          throw new Error(
            "The recorded OS-backed credential key is missing; it was not regenerated.",
          );
        key = randomBytes(32).toString("base64");
        const sealed = await transformNativeKey(lease, options.codec, "seal", key);
        if (!isBase64(sealed) || sealed.length > 16_384)
          throw new Error("Invalid sealed credential key response.");
        writeFileAtomic(join(lease.paths.dataRoot, "secret-key.safe"), sealed, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    }
  }
  lease.assertActive(generation);
  if (state && mode !== "session-only" && state.keyFingerprint !== secretKeyFingerprint(key)) {
    throw new Error("The credential key no longer matches this profile; no key was replaced.");
  }
  if (!state) writeHostCredentialState(lease, mode, key);
  return key;
}

/** One immutable key initialization per owner generation, including native waits. */
export async function getOwnedSecretStorageKey(
  lease: HostOwnerLease,
  options: OwnedSecretKeyOptions,
): Promise<string> {
  lease.assertActive();
  if (
    options.mode === "headless" &&
    options.environmentKey !== undefined &&
    !validKey(options.environmentKey.trim())
  )
    throw new Error("PORACODE_SECRET_STORAGE_KEY must be a base64-encoded 32-byte key.");
  const signature =
    options.mode === "headless"
      ? `${options.mode}:${options.environmentKey === undefined ? "absent" : `present:${options.environmentKey.trim()}`}`
      : `${options.mode}:${options.allowExistingUnclaimedDatabase ? "allow-unclaimed" : "strict"}`;
  const existing = initializing.get(lease);
  if (existing) {
    if (existing.signature !== signature)
      throw new Error("Credential initialization options changed within one owner generation.");
    return existing.result;
  }
  // Register before invoking even a synchronous native callback implementation.
  const result = Promise.resolve().then(() => initializeKey(lease, options));
  initializing.set(lease, { signature, result });
  return result;
}
