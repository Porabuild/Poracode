import {
  registerClientDraftWindow as registerWindow,
  ownsOnlyActiveDraftWindow as ownsOnlyActiveWindow,
  reconcileClientDraftWindows,
  onClientDraftWindowReady,
  WINDOW_LEASE_PREFIX,
} from "./clientDraftWindows";
export { registerClientDraftWindow } from "./clientDraftWindows";
import {
  CLIENT_ASSET_PREFIX,
  isClientDraftAsset,
  MAX_CLIENT_DRAFT_ATTACHMENT_BYTES,
} from "@/shared/clientDraftAssets";
import { SINGLE_REQUEST_ATTACHMENT_BYTES } from "@/shared/attachmentUpload";
import { clientDraftAttachmentTooLargeError } from "./persistenceError";
import {
  transact,
  writeDeadlineMs,
  CLIENT_DRAFT_FORMAT_VERSION as FORMAT_VERSION,
} from "./clientDraftDb";
import type { ClientDraftSubmission } from "./clientDraftSubmissions";
import {
  resetClientDraftAssetPreviewsForTest,
  revokeClientDraftAssetPreview,
} from "./clientDraftAssetPreviews";
export { CLIENT_ASSET_PREFIX, isClientDraftAsset };

export interface ClientDraftAsset {
  formatVersion: 1;
  path: string;
  name: string;
  mimeType: string;
  blob: Blob;
}

const staged = new Map<
  string,
  {
    asset: Promise<ClientDraftAsset>;
    saved: Promise<void>;
    reload: () => Promise<ClientDraftAsset>;
    retire: () => void;
  }
>();

/**
 * The in-flight device save of a staged asset, or undefined once saved or when
 * the path was never staged by this window. Rejects when the save fails.
 */
export function pendingClientDraftAssetSave(path: string): Promise<void> | undefined {
  return staged.get(path)?.saved;
}

/** Resolves when every staged save among `paths` has settled; never rejects. */
export async function settleClientDraftAssetSaves(paths: readonly string[]): Promise<void> {
  const saves = paths.flatMap((path) => {
    const saved = staged.get(path)?.saved;
    return saved ? [saved] : [];
  });
  await Promise.allSettled(saves);
}

/** Reserve the stable path synchronously, before a composer can unmount. */
export function stageClientDraftAsset(
  blob: Blob | (() => Promise<Blob>),
  name: string,
  existingPath?: string,
) {
  registerWindow();
  const path =
    existingPath ?? `${CLIENT_ASSET_PREFIX}${crypto.randomUUID()}/${encodeURIComponent(name)}`;
  if (!isClientDraftAsset(path)) throw new Error("Invalid client asset path.");
  const reload = async (): Promise<ClientDraftAsset> => {
    const value = await (typeof blob === "function" ? blob() : blob);
    if (value.size > MAX_CLIENT_DRAFT_ATTACHMENT_BYTES)
      throw clientDraftAttachmentTooLargeError(name);
    return {
      formatVersion: FORMAT_VERSION,
      path,
      name,
      mimeType: value.type || "application/octet-stream",
      blob: value,
    };
  };
  let retired = false;
  const asset = reload();
  const saved = asset.then(async (value) => {
    const inline = value.blob.size <= SINGLE_REQUEST_ATTACHMENT_BYTES;
    const data = inline ? new Uint8Array(await value.blob.arrayBuffer()) : undefined;
    if (retired) return;
    await transact<void>(
      ["assets"],
      "readwrite",
      (tx) => {
        const store = tx.objectStore("assets");
        const request = store.get(path);
        request.onsuccess = () => {
          if (retired) return;
          if (request.result) {
            if (request.result.formatVersion !== FORMAT_VERSION) tx.abort();
            return;
          }
          const { blob: fileBlob, ...metadata } = value;
          store.add(inline ? { ...metadata, data } : { ...metadata, blob: fileBlob });
        };
      },
      // Copying a large Blob into IndexedDB takes time proportional to its size.
      writeDeadlineMs(value.blob.size),
    );
  });
  const entry = {
    asset,
    saved,
    reload,
    retire: () => {
      retired = true;
    },
  };
  staged.set(path, entry);
  void saved.then(
    () => {
      if (staged.get(path) === entry) staged.delete(path);
    },
    () => undefined,
  );
  return { path, saved };
}

/**
 * IndexedDB returns the stored Blob. A same-realm Blob with no type is retyped
 * with the record's MIME type. A Blob from another realm is returned as-is so
 * its bytes are not stringified by `new Blob([foreignBlob])`.
 */
function blobFromDraftRecord(value: unknown, mimeType: string): Blob | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as { arrayBuffer?: unknown; size?: unknown; type?: unknown };
  if (typeof candidate.arrayBuffer !== "function" || typeof candidate.size !== "number")
    return undefined;
  if (value instanceof Blob) return value.type ? value : new Blob([value], { type: mimeType });
  return value as Blob;
}

/**
 * Wraps stored inline bytes without an element-wise copy. A typed array from
 * another realm (structured clone in some environments) is copied first so the
 * Blob constructor never stringifies it.
 */
function blobFromStoredBytes(data: Uint8Array, mimeType: string): Blob {
  // IndexedDB hands back ArrayBuffer-backed views, never SharedArrayBuffer ones.
  const bytes =
    data instanceof Uint8Array ? (data as Uint8Array<ArrayBuffer>) : Uint8Array.from(data);
  return new Blob([bytes], { type: mimeType });
}

export async function readClientDraftAsset(path: string): Promise<ClientDraftAsset> {
  registerWindow();
  const pending = staged.get(path);
  if (pending) return pending.asset;
  return transact<ClientDraftAsset>(["assets"], "readonly", (tx, done) => {
    const request = tx.objectStore("assets").get(path);
    request.onsuccess = () => {
      const asset = request.result as
        | (Omit<ClientDraftAsset, "blob"> & { data?: Uint8Array; blob?: Blob })
        | undefined;
      if (!asset || asset.formatVersion !== FORMAT_VERSION) {
        tx.abort();
        return;
      }
      const storedBlob = blobFromDraftRecord(asset.blob, asset.mimeType);
      if (storedBlob) {
        done({ ...asset, blob: storedBlob });
        return;
      }
      if (!ArrayBuffer.isView(asset.data)) {
        tx.abort();
        return;
      }
      done({ ...asset, blob: blobFromStoredBytes(asset.data, asset.mimeType) });
    };
  });
}

export async function ensureClientDraftAssetsSaved(paths: readonly string[]) {
  await Promise.all(
    paths.map(async (path) => {
      const pending = staged.get(path);
      if (!pending) return;
      try {
        await pending.saved;
      } catch {
        const asset = await pending.asset.catch(pending.reload);
        await stageClientDraftAsset(asset.blob, asset.name, path).saved;
      }
    }),
  );
}
/** Reclaim only assets with no saved draft or unsettled submission reference. */
export async function reclaimClientDraftAssets(
  paths: readonly string[],
  draftReferences: ReadonlySet<string> | (() => ReadonlySet<string>),
): Promise<string[]> {
  const candidates = paths.filter(isClientDraftAsset);
  if (candidates.length === 0 || !ownsOnlyActiveWindow()) return [];
  const removed: string[] = [];
  const retireAfterCommit: Array<() => void> = [];
  await transact<void>(["assets", "submissions"], "readwrite", (tx) => {
    const operation = { transaction: tx, paths: new Set(candidates) };
    activeReclamations.add(operation);
    const release = () => activeReclamations.delete(operation);
    tx.addEventListener("complete", release, { once: true });
    tx.addEventListener("abort", release, { once: true });
    const request = tx.objectStore("submissions").getAll();
    request.onsuccess = () => {
      if (!ownsOnlyActiveWindow()) return;
      const references =
        typeof draftReferences === "function" ? draftReferences() : draftReferences;
      const retained = new Set(
        (request.result as ClientDraftSubmission[]).flatMap((record) =>
          record.formatVersion !== FORMAT_VERSION
            ? candidates
            : record.state === "accepted"
              ? []
              : record.assets,
        ),
      );
      for (const path of candidates)
        if (!retained.has(path) && !activeAssets.has(path) && !references.has(path)) {
          const assets = tx.objectStore("assets");
          const asset = assets.get(path);
          asset.onsuccess = () => {
            if (
              !ownsOnlyActiveWindow() ||
              (asset.result && asset.result.formatVersion !== FORMAT_VERSION)
            )
              return;
            assets.delete(path);
            const pending = staged.get(path);
            retireAfterCommit.push(() => {
              pending?.retire();
              if (staged.get(path) === pending) staged.delete(path);
              revokeClientDraftAssetPreview(path);
            });
            removed.push(path);
          };
        }
    };
  });
  for (const retire of retireAfterCommit) retire();
  return removed;
}

/** Whether the asset is committed to the device store, without reading its bytes. */
export async function hasStoredClientDraftAsset(path: string): Promise<boolean> {
  return transact<boolean>(["assets"], "readonly", (tx, done) => {
    const request = tx.objectStore("assets").getKey(path);
    request.onsuccess = () => done(request.result !== undefined);
  });
}

const activeAssets = new Map<string, number>();
export function retainClientDraftAsset(path: string): () => void {
  registerWindow();
  protectClientDraftReferences([path]);
  activeAssets.set(path, (activeAssets.get(path) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (activeAssets.get(path) ?? 0) - 1;
    if (count > 0) activeAssets.set(path, count);
    else activeAssets.delete(path);
    queueClientDraftAssetReclamation([path]);
  };
}
let referenceReader: (() => ReadonlySet<string> | undefined) | undefined;
const reclamationCandidates = new Set<string>();
let reclaiming = false;
let reconcilingWindows = false;
let reclamationRequested = false;
export function setClientDraftAssetReferences(reader: () => ReadonlySet<string> | undefined) {
  referenceReader = reader;
  queueClientDraftAssetReclamation([]);
}
export function queueClientDraftAssetReclamation(paths: readonly string[]) {
  for (const path of paths) if (isClientDraftAsset(path)) reclamationCandidates.add(path);
  if (reclaiming) {
    reclamationRequested = true;
    return;
  }
  if (reclamationCandidates.size === 0) return;
  if (!ownsOnlyActiveWindow()) {
    if (!reconcilingWindows) {
      reconcilingWindows = true;
      void reconcileClientDraftWindows()
        .then((removed) => {
          if (removed) queueClientDraftAssetReclamation([]);
        })
        .catch(() => undefined)
        .finally(() => {
          reconcilingWindows = false;
        });
    }
    return;
  }
  reclaiming = true;
  queueMicrotask(() => {
    const candidates = [...reclamationCandidates];
    void (async () => {
      for (let index = 0; index < candidates.length; index += 64) {
        const batch = candidates.slice(index, index + 64);
        await reclaimClientDraftAssets(batch, () => referenceReader?.() ?? new Set(batch));
        // Owners re-queue on metadata removal, outbox retirement and lease release.
        for (const path of batch) reclamationCandidates.delete(path);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        reclaiming = false;
        if (reclamationRequested) {
          reclamationRequested = false;
          queueClientDraftAssetReclamation([]);
        }
      });
  });
}

/** Streams keys, never attachment bodies, to recover interrupted reclamation. */
export async function scanClientDraftAssetBacklog(): Promise<void> {
  await reconcileClientDraftWindows();
  const keys: string[] = [];
  await transact<void>(["assets"], "readonly", (tx) => {
    const cursor = tx.objectStore("assets").openKeyCursor();
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      if (typeof entry.key === "string") keys.push(entry.key);
      entry.continue();
    };
  });
  queueClientDraftAssetReclamation(keys);
}

const activeReclamations = new Set<{ transaction: IDBTransaction; paths: ReadonlySet<string> }>();
export function protectClientDraftReferences(paths: readonly string[]) {
  for (const operation of activeReclamations)
    if (paths.some((path) => operation.paths.has(path))) {
      try {
        operation.transaction.abort();
      } catch {
        /* already committed */
      }
    }
}
if (typeof window !== "undefined")
  window.addEventListener("storage", (event) => {
    if (event.key?.startsWith(WINDOW_LEASE_PREFIX)) queueClientDraftAssetReclamation([]);
  });

export function resetClientDraftAssetsForTest() {
  staged.clear();
  activeAssets.clear();
  reclamationCandidates.clear();
  activeReclamations.clear();
  referenceReader = undefined;
  reclaiming = false;
  reclamationRequested = false;
  resetClientDraftAssetPreviewsForTest();
}

onClientDraftWindowReady(() => queueClientDraftAssetReclamation([]));
