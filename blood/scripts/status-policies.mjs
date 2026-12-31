// Differential test data only. The client never bundles a provider registry.
// Run the renderer's actual migration before assigning opaque test IDs.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const file = new URL("../contracts/status-policies.json", import.meta.url);
const script = buildSync({
  stdin: {
    contents: `
      export * as policies from "./src/shared/agents/statusCachePolicies.ts";
      export {isAgentStatusCacheEntryCompatible as accepts} from "./src/shared/agentStatusCacheRegistry.ts";
      export {STATUS_CACHE_VERSION as current} from "./src/shared/agentStatusCache.ts";
      export {migrateAgentStatusCache as migrate} from "./src/renderer/state/agentStatusCacheMigration.ts";
    `,
    resolveDir: repo,
    loader: "ts",
  },
  absWorkingDir: repo,
  platform: "node",
  format: "esm",
  target: "node26",
  bundle: true,
  write: false,
  alias: { "@": repo + "src" },
});
const { policies, accepts, current, migrate } = await import(
  "data:text/javascript;base64," + Buffer.from(script.outputFiles[0].contents).toString("base64")
);
const read = (path) => readFileSync(repo + path, "utf8");
const store = read("src/renderer/state/agentStatusesStore.ts");
const registration = store.match(/name:\s*"([^"]+)",\s*version:\s*(\d+),/u);
assert.ok(registration, "Missing persisted status registration");
const [, storageKey, v] = registration;
const version = Number(v);
const minimum = Number(
  read("src/shared/agentStatusCache.ts").match(
    /const MINIMUM_COMPATIBLE_STATUS_CACHE_VERSION = (\d+)/u,
  )?.[1],
);
const host = read("native/hostd/src/native_supervisor/detection/status_cache.rs");
assert.equal(Number(host.match(/const STATUS_CACHE_VERSION:\s*u32\s*=\s*(\d+)/u)?.[1]), current);
assert.equal(
  Number(host.match(/const MIN_COMPAT_STATUS_CACHE_VERSION:\s*u32\s*=\s*(\d+)/u)?.[1]),
  minimum,
);
const migration = read("src/renderer/state/agentStatusCacheMigration.ts");
const map = migration.match(/const hostVersions:[^{]+\{([^}]+)\}/u);
assert.ok(map, "Missing persisted-to-host generation table");
const versions = new Map(
  Array.from(map[1].matchAll(/(\d+):\s*(\d+)/gu), (m) => [Number(m[1]), Number(m[2])]),
);
assert.equal(versions.get(version), current);
const aliases = new Map();
function alias(identity) {
  return identity
    .split(":")
    .map((part) => {
      if (!aliases.has(part)) aliases.set(part, "entry" + String(aliases.size + 1));
      return aliases.get(part);
    })
    .join(":");
}
const entries = Object.values(policies);
assert.ok(entries.length > 0);
const names = [
  ...new Set(
    entries
      .flatMap(({ kind, retiredKinds = [] }) => [kind, ...retiredKinds])
      .flatMap((kind) => [kind, kind + ":profile"]),
  ),
  "fixture-unregistered",
];
const status = (kind) => ({
  kind,
  label: "Sample",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [],
    efforts: [],
    modelEfforts: {},
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal",
    presentationMode: "terminal",
    settingDefs: [],
  },
});
const ids = names.map(alias);
const matrix = Array.from({ length: version + 2 }, (_, from) => {
  const prior = versions.get(from) ?? 1;
  const expected = names.filter(
    (name) => prior >= minimum && prior <= current && accepts(name, prior),
  );
  const sample = migrate(
    {
      agentStatuses: names.map(status),
      wslAgentStatuses: names.map(status),
      windowsLoaded: true,
      wslLoaded: true,
    },
    from,
  );
  assert.deepEqual(
    sample.agentStatuses.map((r) => r.kind),
    expected,
  );
  assert.deepEqual(
    sample.wslAgentStatuses.map((r) => r.kind),
    expected,
  );
  assert.equal(sample.windowsLoaded, false);
  assert.equal(sample.wslLoaded, false);
  assert.equal(sample.hasCompletedDiscovery, true);
  return { from, host: prior, retained: expected.map(alias) };
});
const rows = entries.map(({ kind, minimumVersion, retiredKinds = [] }) => ({
  id: alias(kind),
  minimum: minimumVersion,
  retired: retiredKinds.map(alias),
}));
const snapshot = { storageKey, version, minimum, current, rows, ids, matrix };
const payload = JSON.stringify(snapshot, null, 2) + "\n";
if (process.argv[2] === "--write") writeFileSync(file, payload);
else
  assert.deepEqual(
    JSON.parse(readFileSync(file, "utf8")),
    snapshot,
    "Regenerate status policies from the current renderer",
  );
console.log(
  "Status policies",
  rows.length,
  "registered,",
  matrix.length,
  "generations,",
  ids.length * matrix.length * 2,
  "pool decisions",
);
