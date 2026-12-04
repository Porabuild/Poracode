import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCachedOrStoredCardVariant,
  resolveCardVariant,
  scheduleImageCardVariant,
  setImageCardVariantGenerator,
  setImageCardVariantStoreDir,
} from "./imageCardVariant";

const big = (fill = 1) => ({ mime: "image/png", data: Buffer.alloc(200 * 1024, fill) });

afterEach(async () => {
  setImageCardVariantGenerator(null);
  await setImageCardVariantStoreDir(null);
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
    const dir = mkdtempSync(join(tmpdir(), "poracode-card-variants-join-"));
    try {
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
    } finally {
      await setImageCardVariantStoreDir(null);
      rmSync(dir, { recursive: true, force: true });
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

  it("persists variants to disk and serves cold restarts without regenerating or reading source bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-card-variants-"));
    try {
      const variant = { mime: "image/webp", data: Buffer.from("webp-card-bytes") };
      const firstGen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(firstGen);
      await setImageCardVariantStoreDir(dir);

      const full = big(11);
      expect(await resolveCardVariant(full, "blob:hash-11")).toEqual(variant);
      expect(firstGen).toHaveBeenCalledTimes(1);
      // Tear down store to flush pending writes, then simulate a full process cold start.
      await setImageCardVariantStoreDir(null);
      expect(readdirSync(dir).filter((f) => f.endsWith(".bin"))).toHaveLength(1);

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
    } finally {
      await setImageCardVariantStoreDir(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards corrupt or unknown-version stored envelopes and regenerates cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-card-variants-corrupt-"));
    try {
      const variant = { mime: "image/webp", data: Buffer.from("fresh-webp") };
      const gen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);
      const full = big(21);
      await resolveCardVariant(full, "blob:corrupt-target");
      await setImageCardVariantStoreDir(null);

      const storedFile = readdirSync(dir).find((f) => f.endsWith(".bin"))!;
      // Overwrite with an unknown future magic header ("PCV9").
      writeFileSync(join(dir, storedFile), Buffer.from("PCV9\x0aimage/webpbad"));

      gen.mockClear();
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);
      expect(await readCachedOrStoredCardVariant("blob:corrupt-target")).toBeNull();
      expect(await resolveCardVariant(full, "blob:corrupt-target")).toEqual(variant);
      expect(gen).toHaveBeenCalledTimes(1);
    } finally {
      await setImageCardVariantStoreDir(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards a stored variant that is not smaller than the source and regenerates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-card-variants-stale-"));
    try {
      const variant = { mime: "image/webp", data: Buffer.alloc(120 * 1024, 6) };
      const gen = vi.fn<() => typeof variant>(() => variant);
      setImageCardVariantGenerator(gen);
      await setImageCardVariantStoreDir(dir);

      // Persist a 120 KiB variant generated from a 200 KiB source.
      await resolveCardVariant(big(61), "blob:stale-61");
      await setImageCardVariantStoreDir(null);
      expect(readdirSync(dir).filter((f) => f.endsWith(".bin"))).toHaveLength(1);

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
      expect(readdirSync(dir).filter((f) => f.endsWith(".bin"))).toHaveLength(0);
      expect(await readCachedOrStoredCardVariant("blob:stale-61")).toBeNull();
    } finally {
      await setImageCardVariantStoreDir(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warms card variants in the background off the critical path once per key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-card-variants-bg-"));
    try {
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
    } finally {
      await setImageCardVariantStoreDir(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
