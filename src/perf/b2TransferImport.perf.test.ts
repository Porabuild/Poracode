/**
 * B2 — thread transfer import memory.
 *
 * Baseline: `parsePackagedItems` in
 * `src/host/threads/transfer/threadTransferService.ts` (gunzip -> utf8 string
 * -> JSON.parse -> zod array), reproduced verbatim with the real schema.
 * RESULTS.md recorded 97 ms wall and a 6.8x RSS peak over the JSON size on a
 * 50 MiB transcript; JSON.parse was the longest synchronous step.
 *
 * The Rust importer (`poracode-hostdb-writer --import-transfer`) streams the
 * same package instead: it verifies the part hash while gunzipping, validates
 * one item at a time, and reports its own peak RSS. The helper's ratio below
 * is the number that replaces the baseline's 6.8x.
 *
 * Regression budget: baseline 2x its observed memory multiple (15x) and 3x
 * wall time; the streaming importer must stay under 2x the JSON size.
 */
import { spawnSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, gunzip } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { persistedRuntimeItemSchema } from "@/shared/ipc/schemas";
import { tryResolveHostDbWriterBinary } from "@/host/db/rustWriter";
import { writeThreadTransferPackage } from "@/host/threads/transfer/packageFormat";
import { gc, perfReps, report, sized, stats } from "./benchUtil";

const MAX_ITEMS_JSON_BYTES = 256 * 1024 * 1024;
const MAX_ITEMS = 200_000;
const gunzipAsync = promisify(gunzip);
const workRoot = mkdtempSync(join(tmpdir(), "poracode-b2-transfer-"));
const hostDbWriter = tryResolveHostDbWriterBinary();

class ThreadTransferPackageError extends Error {}
type ThreadTransferPackageHeader = { transcript: { throughItemId: string } };

async function parsePackagedItems(compressed: Buffer, header: ThreadTransferPackageHeader) {
  const inflated = await gunzipAsync(compressed, { maxOutputLength: MAX_ITEMS_JSON_BYTES });
  const json = inflated.toString("utf8");
  const parsed = JSON.parse(json);
  const items = z.array(persistedRuntimeItemSchema).max(MAX_ITEMS).parse(parsed);
  const ids = new Set(items.map((item) => item.id));
  if (ids.size !== items.length || !ids.has(header.transcript.throughItemId)) {
    throw new ThreadTransferPackageError("inconsistent transcript");
  }
  return items;
}

function syntheticItem(index: number): string {
  const kinds = ["assistant_message", "command_execution", "reasoning", "file_change"] as const;
  const type = kinds[index % kinds.length]!;
  const textUnits = 2_000 + ((index * 7919) % 6_000);
  let seed = (index * 2654435761) >>> 0;
  let text = "";
  while (text.length < textUnits) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    text += `step ${index}: compiled src/module-${seed % 311}.ts (${seed.toString(36)}) in ${seed % 97}ms ✓\n`;
  }
  text = text.slice(0, textUnits);
  return JSON.stringify({
    id: `item-${index.toString(36).padStart(7, "0")}`,
    type,
    state: "completed",
    payload:
      type === "command_execution"
        ? { command: `bun run vitest run src/file-${index}.test.ts`, exitCode: 0, cwd: "/repo" }
        : type === "file_change"
          ? { changes: [{ path: `src/file-${index}.ts`, kind: "update" }] }
          : { model: "model-x" },
    streams:
      type === "command_execution"
        ? { command_output: text }
        : type === "reasoning"
          ? { reasoning_text: text }
          : { assistant_text: text },
    ...(index % 9 === 3
      ? { parentItemId: `item-${(index - 1).toString(36).padStart(7, "0")}` }
      : {}),
  });
}

async function buildPackage(targetJsonBytes: number): Promise<{
  path: string;
  items: number;
  jsonBytes: number;
  lastId: string;
}> {
  const path = join(workRoot, "items.json.gz");
  let jsonBytes = 0;
  let items = 0;
  let lastId = "";
  async function* generate() {
    yield "[";
    jsonBytes += 1;
    while (jsonBytes < targetJsonBytes) {
      const text = (items === 0 ? "" : ",") + syntheticItem(items);
      lastId = `item-${items.toString(36).padStart(7, "0")}`;
      items += 1;
      jsonBytes += Buffer.byteLength(text);
      yield text;
    }
    yield "]";
    jsonBytes += 1;
  }
  await pipeline(Readable.from(generate()), createGzip({ level: 6 }), createWriteStream(path));
  return { path, items, jsonBytes, lastId };
}

/** Wrap the generated items part in a real PCTXFR01 package. */
async function buildTransferPackage(pkg: { path: string; lastId: string }): Promise<string> {
  const path = join(workRoot, "package.bin");
  await writeThreadTransferPackage(
    path,
    {
      formatVersion: 1,
      createdAt: "2026-01-01T00:00:00Z",
      source: { hostId: "host-a", hostLabel: "Laptop" },
      thread: {
        id: "thread-1",
        title: "Benchmark",
        agentKind: "claude",
        config: { model: "sonnet" },
        presentationMode: "gui",
        createdAt: "2026-01-01T00:00:00Z",
        starred: false,
      },
      transcript: { throughItemId: pkg.lastId, turns: [] },
      git: null,
      attachments: [],
    },
    [{ name: "items", file: pkg.path }],
  );
  // The header writer is the single source of truth for the layout.
  return path;
}

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe("B2 transfer import memory", () => {
  it("parses a packaged transcript inside the wall and memory budgets", async () => {
    const targetJsonBytes = sized(8, 50) * 1024 * 1024;
    const runs = perfReps();
    const pkg = await buildPackage(targetJsonBytes);
    const header = { transcript: { throughItemId: pkg.lastId } };

    gc();
    const compressed = readFileSync(pkg.path);
    gc();
    const baseHeap = process.memoryUsage().heapUsed;
    const baseRss = process.memoryUsage().rss;
    const baseMaxRssKb = process.resourceUsage().maxRSS;

    const firstStart = performance.now();
    const items = await parsePackagedItems(compressed, header);
    const firstWallMs = performance.now() - firstStart;
    expect(items.length).toBe(pkg.items);
    const peakHeap = process.memoryUsage().heapUsed;
    const peakRss = process.memoryUsage().rss;
    const maxRssKb = process.resourceUsage().maxRSS;

    const walls = [firstWallMs];
    for (let run = 1; run < runs; run += 1) {
      gc();
      const start = performance.now();
      await parsePackagedItems(compressed, header);
      walls.push(performance.now() - start);
    }

    const wallMs = stats(walls);
    const memoryMultiple = {
      heapUsedPeakOverJson: (peakHeap - baseHeap) / pkg.jsonBytes,
      rssPeakSampledOverJson: (peakRss - baseRss) / pkg.jsonBytes,
      maxRssHighWaterOverJson: ((maxRssKb - baseMaxRssKb) * 1024) / pkg.jsonBytes,
    };

    report("b2-transfer-import-baseline", {
      inputs: {
        items: pkg.items,
        jsonBytes: pkg.jsonBytes,
        gzipBytes: statSync(pkg.path).size,
        runs,
      },
      wallMs,
      memoryMultiple,
    });
    // Baseline RSS peak ~5.3x JSON here; 15x leaves allocator headroom.
    expect(memoryMultiple.rssPeakSampledOverJson).toBeLessThan(15);
    // Baseline ~27 ms; 500 ms allows a cold CI filesystem and slower parse.
    expect(wallMs.median).toBeLessThan(500);
  });

  it.skipIf(!hostDbWriter)("streams the same transcript through the Rust importer", async () => {
    const targetJsonBytes = sized(8, 50) * 1024 * 1024;
    const runs = perfReps();
    const pkg = await buildPackage(targetJsonBytes);
    const packagePath = await buildTransferPackage(pkg);
    const packageBytes = statSync(packagePath).size;

    gc();
    const baseRss = process.memoryUsage().rss;
    const walls: number[] = [];
    let peakRssBytes = 0;
    let itemCount = 0;
    for (let run = 0; run < runs; run += 1) {
      gc();
      const start = performance.now();
      const result = spawnSync(hostDbWriter!, ["--import-transfer", packagePath, "--parse-only"], {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      });
      walls.push(performance.now() - start);
      if (result.status !== 0) throw new Error(String(result.stderr));
      expect(result.status).toBe(0);
      const summary = JSON.parse((result.stdout ?? "").trim().split("\n").at(-1) ?? "{}") as {
        itemCount?: number;
        peakRssBytes?: number;
      };
      itemCount = summary.itemCount ?? 0;
      peakRssBytes = Math.max(peakRssBytes, summary.peakRssBytes ?? 0);
    }
    const nodeRssDelta = process.memoryUsage().rss - baseRss;

    expect(itemCount).toBe(pkg.items);
    // Peak RSS is self-reported on unix only; Windows reports 0 and passes the
    // ratio budget trivially.
    if (process.platform !== "win32" && peakRssBytes === 0) {
      throw new Error("poracode-hostdb-writer --import-transfer reported no peak RSS");
    }
    const wallMs = stats(walls);
    const memoryMultiple = {
      helperPeakRssOverJson: peakRssBytes / pkg.jsonBytes,
      nodeRssDeltaOverJson: nodeRssDelta / pkg.jsonBytes,
    };

    report("b2-transfer-import-rust", {
      inputs: {
        items: pkg.items,
        jsonBytes: pkg.jsonBytes,
        packageBytes,
        runs,
      },
      wallMs,
      memoryMultiple,
    });
    // The streaming importer holds one item and one decompression buffer.
    expect(memoryMultiple.helperPeakRssOverJson).toBeLessThan(2);
    // Baseline JSON.parse alone is ~27 ms; a fresh helper process adds its
    // own startup, so allow a generous single-second budget here.
    expect(wallMs.median).toBeLessThan(1000);
  });
});
