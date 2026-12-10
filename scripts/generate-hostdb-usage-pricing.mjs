#!/usr/bin/env bun

// Generate native/hostdb-writer/src/writer/usage_pricing.json from the
// TypeScript pricing source of truth. The Rust usage ledger includes this
// snapshot at compile time, so historical cost estimation stays byte-for-byte
// aligned with `packages/agents-usage/src/historicalPricing.ts`.
//
// Run with Bun: `bun scripts/generate-hostdb-usage-pricing.mjs`
// Verify freshness: `bun scripts/generate-hostdb-usage-pricing.mjs --check`

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { HISTORICAL_PRICES } from "../packages/agents-usage/src/historicalPricing.ts";
import {
  OPENROUTER_REVIEWED,
  openRouterCatalogEntries,
} from "../packages/agents-usage/src/openRouterPricing.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = join(repoRoot, "native", "hostdb-writer", "src", "writer", "usage_pricing.json");

const openRouterRates = openRouterCatalogEntries()
  .map(([key, rate]) => ({
    key,
    model: rate.model,
    input: rate.input,
    output: rate.output,
    cacheRead: rate.cacheRead,
    cacheWrite: rate.cacheWrite,
    cacheWrite1h: rate.cacheWrite1h,
    ...(rate.longContext ? { longContext: rate.longContext } : {}),
  }))
  .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));

const payload = {
  formatVersion: 1,
  openRouterReviewed: OPENROUTER_REVIEWED,
  prices: HISTORICAL_PRICES.map((price) => ({ ...price })),
  openRouterRates,
};

const serialized = `${JSON.stringify(payload, null, 2)}\n`;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outputPath, "utf8");
  } catch {
    current = "";
  }
  if (current !== serialized) {
    console.error(
      `usage_pricing.json is stale; run: bun scripts/generate-hostdb-usage-pricing.mjs (${outputPath})`,
    );
    process.exit(1);
  }
} else {
  writeFileSync(outputPath, serialized);
}
