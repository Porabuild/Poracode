import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCachedOrStoredCardVariant,
  resolveCardVariant,
  scheduleImageCardVariant,
  setImageCardVariantGenerator,
  setImageCardVariantStoreDir,
} from "./imageCardVariant";

const native = vi.hoisted(() => ({
  entries: [] as { key: string; name: string; bytes: Buffer; modifiedMs: number }[],
  writes: new Map<string, { key: string; totalBytes: number; chunks: Buffer[] }>(),
  calls: [] as string[],
  nextWrite: 0,
  writeGate: null as Promise<void> | null,
  fail: false,
}));

vi.mock("@/host/db/nativeStorage", () => ({
  bindNativeStorage: () => ({
    request: async (op: string, params: Record<string, unknown>) => {
      native.calls.push(op);
      if (native.fail) throw new Error("native host unavailable");
      if (op === "host.imageVariant.list")
        return {
          entries: [...native.entries]
            .sort((a, b) => a.modifiedMs - b.modifiedMs)
            .map(({ name, bytes, modifiedMs }) => ({ name, size: bytes.byteLength, modifiedMs })),
        };
      if (op === "host.imageVariant.readChunk") {
        const key = params.key as string;
        const entry = native.entries.find((candidate) => candidate.key === key);
        if (!entry) return null;
        const offset = params.offset as number;
        return {
          totalBytes: entry.bytes.byteLength,
          dataBase64: entry.bytes.subarray(offset, offset + 2 * 1024 * 1024).toString("base64"),
        };
      }
      if (op === "host.imageVariant.remove") {
        native.entries = native.entries.filter((entry) => entry.key !== params.key);
        return { ok: true };
      }
      if (op === "host.imageVariant.writeBegin") {
        const writeId = String(++native.nextWrite);
        native.writes.set(writeId, {
          key: params.key as string,
          totalBytes: params.totalBytes as number,
          chunks: [],
        });
        return { writeId };
      }
      if (op === "host.imageVariant.writeChunk") {
        const pending = native.writes.get(params.writeId as string);
        if (!pending) throw new Error("unknown write");
        if (native.writeGate) await native.writeGate;
        const bytes = Buffer.from(params.dataBase64 as string, "base64");
        pending.chunks.push(bytes);
        return { received: pending.chunks.reduce((total, chunk) => total + chunk.length, 0) };
      }
      if (op === "host.imageVariant.writeCommit") {
        const writeId = params.writeId as string;
        const pending = native.writes.get(writeId);
        if (!pending) throw new Error("unknown write");
        const bytes = Buffer.concat(pending.chunks);
        if (bytes.length !== pending.totalBytes) throw new Error("incomplete write");
        const name = `${createHash("sha256").update(pending.key, "utf8").digest("hex")}.bin`;
        native.entries = native.entries.filter((entry) => entry.key !== pending.key);
        native.entries.push({ key: pending.key, name, bytes, modifiedMs: Date.now() });
        native.writes.delete(writeId);
        return { ok: true };
      }
      if (op === "host.imageVariant.writeCancel") {
        native.writes.delete(params.writeId as string);
        return { cancelled: true };
      }
      throw new Error(`unexpected operation: ${op}`);
    },
  }),
}));

const dir = "/managed/cache/image-card-variants-v1";

const big = (fill = 1) => ({ mime: "image/png", data: Buffer.alloc(200 * 1024, fill) });

afterEach(async () => {
  setImageCardVariantGenerator(null);
  await setImageCardVariantStoreDir(null);
  native.entries = [];
  native.writes.clear();
  native.calls = [];
  native.nextWrite = 0;
  native.writeGate = null;
  native.fail = false;
});

describe("resolveCardVariant", () => {
  it("serves full bytes without a generator, and for passthrough formats and small images", async () => {
    const full = big();
    expect(await resolveCardVariant(full)).toBe(full);
    const calls = vi.fn<() => null>(() => null);
    setImageCardVariantGenerator(calls);
    const svg = { mime: "image/svg+xml", data: Buffer.alloc(200 * 1024, 1) };
    expect(await resolveCardVariant(svg)).toBe(svg);
    const gif = { mime: "image/gif", data: Buffer.alloc(200 * 1024, 1) };
    expect(await resolveCardVariant(gif)).toBe(gif);
    const small = { mime: "image/png", data: Buffer.alloc(1024, 1) };
    expect(await resolveCardVariant(small)).toBe(small);
    expect(calls).not.toHaveBeenCalled();
  });

  it("generates once per source content and caches by hash", async () => {
    const variant = { mime: "image/webp", data: Buffer.alloc(10 * 1024, 7) };
    const calls = vi.fn<() => typeof variant>(() => variant);
    setImageCardVariantGenerator(calls);
    const first = await resolveCardVariant(big(1));
    const second = await resolveCardVariant(big(1));
    expect(first).toEqual(variant);
    expect(second).toBe(variant);
    expect(calls).toHaveBeenCalledTimes(1);
    // Different source bytes are a different entry.
    await resolveCardVariant(big(2));
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("single-flights concurrent generation for the same source", async () => {
    const held = Promise.withResolvers<{ mime: string; data: Buffer }>();
    const calls = vi.fn<() => Promise<{ mime: string; data: Buffer }>>(() => held.promise);
    setImageCardVariantGenerator(calls);
    const pending = [resolveCardVariant(big(3)), resolveCardVariant(big(3))];
    held.resolve({ mime: "image/webp", data: Buffer.alloc(8 * 1024, 9) });
    const [a, b] = await Promise.all(pending);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(a!.mime).toBe("image/webp");
    expect(b).toBe(a);
  });

  it("joins concurrent resolves that interleave with the disk-store read", async () => {
    {
      const held = Promise.withResolvers<{ mime: string; data: Buffer }>();
      const calls = vi.fn<() => typeof held.promise>(() => held.promise);
      setImageCardVariantGenerator(calls);
      await setImageCardVariantStoreDir(dir);

      // With a store installed both calls pass the inFlight check before
      // either has created a job, then queue on the disk read; the second
      // to resume must join the first's job instead of generating again.
      const full = big(51);
      const a = resolveCardVariant(full, "blob:join-51");
      const b = resolveCardVariant(full, "blob:join-51");
      held.resolve({ mime: "image/webp", data: Buffer.alloc(8 * 1024, 8) });
      const [ra, rb] = await Promise.all([a, b]);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(ra!.mime).toBe("image/webp");
      expect(rb).toBe(ra);
      await setImageCardVariantStoreDir(null);
    }
  });

  it("falls back to full bytes when generation fails or does not shrink", async () => {
    setImageCardVariantGenerator(() => {
      throw new Error("corrupt");
    });
    const full = big(4);
    expect(await resolveCardVariant(full)).toBe(full);
    setImageCardVariantGenerator(() => ({ mime: "image/webp", data: Buffer.alloc(300 * 1024, 1) }));
    expect(await resolveCardVariant(big(5))).toEqual(big(5));
  });

  it("falls back at the active-job bound and retries after jobs settle", async () => {
    const held = Promise.withResolvers<{ mime: string; data: Buffer }>();
    const calls = vi.fn<() => typeof held.promise>(() => held.promise);
    setImageCardVariantGenerator(calls);
    const pending = Array.from({ length: 4 }, (_, i) => resolveCardVariant(big(i)));
    await Promise.resolve();
    setImageCardVariantGenerator(calls);
    const overflow = big(9);
    expect(await resolveCardVariant(overflow)).toBe(overflow);
    expect(calls).toHaveBeenCalledTimes(4);
    held.resolve({ mime: "image/webp", data: Buffer.alloc(1024) });
    await Promise.all(pending);
    await resolveCardVariant(overflow);
    expect(calls).toHaveBeenCalledTimes(5);
  });

  it("bounds retained source bytes even below the active-job limit", async () => {
    const held = Promise.withResolvers<{ mime: string; data: Buffer }>();
    const calls = vi.fn<() => typeof held.promise>(() => held.promise);
    setImageCardVariantGenerator(calls);
    const pending = resolveCardVariant({ mime: "image/png", data: Buffer.alloc(24 * 1024 * 1024) });
    const overflow = { mime: "image/png", data: Buffer.alloc(9 * 1024 * 1024, 1) };
    expect(await resolveCardVariant(overflow)).toBe(overflow);
    expect(calls).toHaveBeenCalledTimes(1);
    held.resolve({ mime: "image/webp", data: Buffer.alloc(1024) });
    await pending;
  });

  it("keeps old work charged and prevents publication or flight deletion after reset", async () => {
    const old = Promise.withResolvers<{ mime: string; data: Buffer }>();
    setImageCardVariantGenerator(() => old.promise);
    const full = big(3);
    const oldWork = resolveCardVariant(full);
    await Promise.resolve();
    const current = Promise.withResolvers<{ mime: string; data: Buffer }>();
    const calls = vi.fn<() => typeof current.promise>(() => current.promise);
    setImageCardVariantGenerator(calls);
    const currentWork = resolveCardVariant(full);
    old.resolve({ mime: "image/webp", data: Buffer.alloc(1024, 1) });
    expect(await oldWork).toBe(full);
    const joined = resolveCardVariant(full);
    await Promise.resolve();
    expect(calls).toHaveBeenCalledTimes(1);
    const variant = { mime: "image/webp", data: Buffer.alloc(1024, 2) };
    current.resolve(variant);
    expect(await currentWork).toBe(variant);
    expect(await joined).toBe(variant);
    expect(await resolveCardVariant(full)).toBe(variant);
  });

  it("cancels an in-progress native write when the store is uninstalled", async () => {
    const held = Promise.withResolvers<void>();
    native.writeGate = held.promise;
    setImageCardVariantGenerator(() => ({ mime: "image/webp", data: Buffer.alloc(1024 * 1024) }));
    await setImageCardVariantStoreDir(dir);
    await resolveCardVariant(
      { mime: "image/png", data: Buffer.alloc(2 * 1024 * 1024, 1) },
      "blob:cancel-write",
    );
    await vi.waitFor(() => expect(native.writes.size).toBe(1));

    const uninstalling = setImageCardVariantStoreDir(null);
    held.resolve();
    await uninstalling;
    expect(native.entries).toHaveLength(0);
    expect(native.writes.size).toBe(0);
    expect(native.calls).toContain("host.imageVariant.writeCancel");
  });

  it("keeps serving generated variants when managed persistence is unavailable", async () => {
    native.fail = true;
    const variant = { mime: "image/webp", data: Buffer.alloc(1024) };
    setImageCardVariantGenerator(() => variant);
    await setImageCardVariantStoreDir(dir);
    expect(await resolveCardVariant({ mime: "image/png", data: Buffer.alloc(200 * 1024) })).toEqual(
      variant,
    );
    expect(native.calls).toContain("host.imageVariant.writeBegin");
  });

  it("persists variants to disk and serves cold restarts without regenerating or reading source bytes", async () => {
    {
      const variant = { mime: "image/webp", data: Buffer.from("webp-card-bytes") };
      const firstGen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(firstGen);
      await setImageCardVariantStoreDir(dir);

      const full = big(11);
      expect(await resolveCardVariant(full, "blob:hash-11")).toEqual(variant);
      expect(firstGen).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(native.entries.some(({ key }) => key === "blob:hash-11")).toBe(true),
      );
      // Simulate a full process cold start after the fire-and-forget cache write settles.
      await setImageCardVariantStoreDir(null);
      expect(native.entries).toHaveLength(1);

      const coldStartGen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(coldStartGen);
      await setImageCardVariantStoreDir(dir);

      // Direct key hit skips SQLite raw_bytes read AND skips generator completely.
      expect(await readCachedOrStoredCardVariant("blob:hash-11")).toEqual(variant);
      expect(coldStartGen).not.toHaveBeenCalled();

      // Clear in-memory cache via fresh generator and verify resolveCardVariant also hits disk.
      setImageCardVariantGenerator(coldStartGen);
      await setImageCardVariantStoreDir(dir);
      expect(await resolveCardVariant(full, "blob:hash-11")).toEqual(variant);
      expect(coldStartGen).not.toHaveBeenCalled();
      await setImageCardVariantStoreDir(null);
    }
  });

  it("discards corrupt or unknown-version stored envelopes and regenerates cleanly", async () => {
    {
      const variant = { mime: "image/webp", data: Buffer.from("fresh-webp") };
      const gen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);
      const full = big(21);
      await resolveCardVariant(full, "blob:corrupt-target");
      await vi.waitFor(() =>
        expect(native.entries.some(({ key }) => key === "blob:corrupt-target")).toBe(true),
      );
      await setImageCardVariantStoreDir(null);

      // Overwrite with an unknown future magic header ("PCV9").
      native.entries[0]!.bytes = Buffer.from("PCV9\x0aimage/webpbad");

      gen.mockClear();
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);
      expect(await readCachedOrStoredCardVariant("blob:corrupt-target")).toBeNull();
      expect(await resolveCardVariant(full, "blob:corrupt-target")).toEqual(variant);
      expect(gen).toHaveBeenCalledTimes(1);
      await setImageCardVariantStoreDir(null);
    }
  });

  it("discards a stored variant that is not smaller than the source and regenerates", async () => {
    {
      const variant = { mime: "image/webp", data: Buffer.alloc(120 * 1024, 6) };
      const gen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);

      // Persist a 120 KiB variant generated from a 200 KiB source.
      await resolveCardVariant(big(61), "blob:stale-61");
      await vi.waitFor(() =>
        expect(native.entries.some(({ key }) => key === "blob:stale-61")).toBe(true),
      );
      await setImageCardVariantStoreDir(null);
      expect(native.entries).toHaveLength(1);

      // Cold restart against the same dir, with in-memory state cleared.
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);
      gen.mockClear();

      // A 110 KiB source under the same key makes the stored 120 KiB
      // variant stale: it must be dropped, not served, and regeneration
      // yields the same oversized variant so the full bytes are returned.
      const small = { mime: "image/png", data: Buffer.alloc(110 * 1024, 7) };
      expect(await resolveCardVariant(small, "blob:stale-61")).toBe(small);
      expect(gen).toHaveBeenCalledTimes(1);
      expect(native.entries).toHaveLength(0);
      expect(await readCachedOrStoredCardVariant("blob:stale-61")).toBeNull();
      await setImageCardVariantStoreDir(null);
    }
  });

  it("warms card variants in the background off the critical path once per key", async () => {
    {
      const variant = { mime: "image/webp", data: Buffer.from("warmed-webp") };
      const gen = vi.fn<() => typeof variant>(() => variant);
      const decode = vi.fn<() => ReturnType<typeof big>>(() => big(31));
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);

      expect(scheduleImageCardVariant("blob:bg-31", 200 * 1024, decode)).toBe(true);
      expect(scheduleImageCardVariant("blob:bg-31", 200 * 1024, decode)).toBe(false);
      await vi.waitFor(async () => {
        expect(await readCachedOrStoredCardVariant("blob:bg-31")).toEqual(variant);
      });
      expect(decode).toHaveBeenCalledTimes(1);
      expect(gen).toHaveBeenCalledTimes(1);
      expect(scheduleImageCardVariant("blob:bg-31", 200 * 1024, decode)).toBe(false);
      await setImageCardVariantStoreDir(null);
    }
  });
});
