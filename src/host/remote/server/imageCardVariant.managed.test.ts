import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeNativeManagedHostTestOperation,
  useNativeManagedHostFixture as createNativeManagedHostFixture,
} from "@/host/managedHost.testFixtures";
import {
  readCachedOrStoredCardVariant,
  resolveCardVariant,
  setImageCardVariantGenerator,
  setImageCardVariantStoreDir,
} from "./imageCardVariant";

const state = vi.hoisted(() => ({ root: "", commit: Promise.withResolvers<unknown>() }));

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("@/host/managedHost.testFixtures");
  const writer = {
    executeOp: <T>(op: string, params: Record<string, unknown>) => {
      const result = fixture.executeNativeManagedHostTestOperation<T>(state.root, op, params);
      if (op === "host.imageVariant.writeCommit") state.commit.resolve(result);
      return result;
    },
  };
  return {
    ...actual,
    getAsyncDatabaseWrites: () => (state.root ? writer : null),
  };
});

const managedHost = createNativeManagedHostFixture();
const dirFor = (root: string) => join(root, "cache", "image-card-variants-v1");
const variantFileName = (key: string) =>
  `${createHash("sha256").update(key, "utf8").digest("hex")}.bin`;

describe("managed image card variant persistence", () => {
  afterEach(async () => {
    state.root = "";
    setImageCardVariantGenerator(null);
    await setImageCardVariantStoreDir(null);
  });

  it("writes and reloads a multi-chunk variant through the owning hostd profile", async () => {
    const { root, paths } = managedHost();
    state.root = root;
    const dir = dirFor(root);
    state.commit = Promise.withResolvers<unknown>();
    const variant = { mime: "image/webp", data: Buffer.alloc(3 * 1024 * 1024 + 17, 0x5a) };
    const generator = vi.fn<() => { mime: string; data: Buffer }>(() => variant);
    setImageCardVariantGenerator(generator);
    await setImageCardVariantStoreDir(dir);

    const full = { mime: "image/png", data: Buffer.alloc(4 * 1024 * 1024 + 1, 0x2a) };
    expect(await resolveCardVariant(full, "blob:managed-card-variant")).toEqual(variant);
    await expect(state.commit.promise).resolves.toMatchObject({ ok: true });
    await setImageCardVariantStoreDir(null);

    const first = await executeNativeManagedHostTestOperation<{
      totalBytes: number;
      dataBase64: string;
    } | null>(root, "host.imageVariant.readChunk", {
      dir,
      key: "blob:managed-card-variant",
      offset: 0,
    });
    expect(first?.totalBytes).toBeGreaterThan(3 * 1024 * 1024);
    expect(Buffer.from(first!.dataBase64, "base64").byteLength).toBeLessThanOrEqual(
      2 * 1024 * 1024,
    );
    const storedFiles = await readdir(dir);
    const storedEnvelope = await readFile(join(dir, variantFileName("blob:managed-card-variant")));
    expect(storedFiles).toContain(variantFileName("blob:managed-card-variant"));
    expect(storedEnvelope.subarray(0, 4).toString("ascii")).toBe("PCV1");
    expect(paths.baseDir).toBe(root);

    setImageCardVariantGenerator(
      vi.fn(() => {
        throw new Error("cached variant should avoid regeneration");
      }),
    );
    await setImageCardVariantStoreDir(dir);
    expect(await readCachedOrStoredCardVariant("blob:managed-card-variant")).toEqual(variant);
  });

  it("prunes disposable PCV1 variants past the native 512-file retention limit", async () => {
    const { root } = managedHost();
    state.root = root;
    const dir = dirFor(root);
    await executeNativeManagedHostTestOperation(root, "host.imageVariant.list", { dir });

    // Seed valid PCV1 files directly so this retention test exercises one real
    // hostd listing/prune request instead of issuing 1,500 write operations.
    const mime = Buffer.from("image/webp", "utf8");
    const envelope = Buffer.concat([
      Buffer.from("PCV1", "ascii"),
      Buffer.from([mime.length]),
      mime,
      Buffer.from([0x5a]),
    ]);
    const baseTime = Date.UTC(2024, 0, 1) / 1000;
    const keys = Array.from(
      { length: 513 },
      (_, index) => `retention-fixture-${index.toString().padStart(3, "0")}`,
    );
    await mkdir(dir, { recursive: true });
    for (const [index, key] of keys.entries()) {
      const path = join(dir, variantFileName(key));
      await writeFile(path, envelope);
      const modified = baseTime + index;
      await utimes(path, modified, modified);
    }

    const retained = await executeNativeManagedHostTestOperation<{
      entries: { name: string; size: number; modifiedMs: number }[];
    }>(root, "host.imageVariant.list", { dir });
    const namesOnDisk = await readdir(dir);
    expect(retained.entries).toHaveLength(512);
    expect(retained.entries.at(-1)?.name).toBe(variantFileName(keys[512]!));
    expect(namesOnDisk).toHaveLength(512);
    expect(namesOnDisk).not.toContain(variantFileName(keys[0]!));
    expect(namesOnDisk).toContain(variantFileName(keys[512]!));
    expect(retained.entries.every(({ size }) => size === envelope.byteLength)).toBe(true);
  });
});
