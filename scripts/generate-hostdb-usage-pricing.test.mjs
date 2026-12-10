import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const generator = join(repoRoot, "scripts", "generate-hostdb-usage-pricing.mjs");
const snapshotPath = join(
  repoRoot,
  "native",
  "hostdb-writer",
  "src",
  "writer",
  "usage_pricing.json",
);

void test("checked-in hostdb usage pricing snapshot matches the TypeScript source", () => {
  execFileSync(process.env.BUN ?? "bun", [generator, "--check"], {
    cwd: repoRoot,
    stdio: "pipe",
  });
});

void test("snapshot carries reviewed first-party and OpenRouter pricing", () => {
  const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
  assert.equal(snapshot.formatVersion, 1);
  assert.equal(snapshot.openRouterReviewed, "2026-11-21");

  const sonnet = snapshot.prices.find((price) => price.model === "claude-sonnet-4-6");
  assert.ok(sonnet, "claude-sonnet-4-6 snapshot is present");
  assert.equal(sonnet.effectiveFrom, "2026-10-16");
  assert.equal(sonnet.input, 3);
  assert.equal(sonnet.output, 15);

  const routes = new Map(snapshot.openRouterRates.map((rate) => [rate.key, rate]));
  assert.equal(routes.get("qwen/qwen4-max")?.input, 1.425);
  assert.equal(routes.get("gemini-3.1-pro-preview")?.model, "google/gemini-3.1-pro-preview");
});
