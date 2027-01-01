import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Swatinem/rust-cache v2.9.3 ends each key with environment and dependency
// hashes. Only the latter may differ within one restore prefix and cache version.
const rustKey =
  /^(blood-v1-helpers|blood-v1-windows_helpers|blood-writer-v1-blood-writer|server-fast-ci-server-host|v0-rust-release-host|web-build-ci-typecheck|test-helpers-ci-test_native_helpers|git-helper-ci-git_helper|host-services-ci-host_services|rust-helper-ci-rust_helper|v0-rust-mcp_relay)-(Linux|Darwin|Windows_NT)-(x64|arm64)-[a-f0-9]{8}-[a-f0-9]{8}$/u;

export function supersededRustCaches(caches) {
  const groups = new Map();
  for (const cache of caches) {
    if (
      cache.ref !== "refs/heads/master" ||
      !cache.version ||
      !rustKey.test(cache.key) ||
      !Number.isSafeInteger(cache.id) ||
      !(cache.size_in_bytes > 0)
    )
      continue;
    const group = cache.version + ":" + cache.key.slice(0, -8);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(cache);
  }
  const obsolete = [];
  for (const group of groups.values()) {
    const [latest, ...older] = group.sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    );
    const saved = Date.parse(latest.created_at);
    for (const cache of older) {
      // Keep older generations still being restored after the replacement landed.
      if (Date.parse(cache.created_at) < saved && Date.parse(cache.last_accessed_at) < saved)
        obsolete.push(cache);
    }
  }
  return obsolete;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const path = `repos/${process.env.GITHUB_REPOSITORY}/actions/caches`;
  const pages = JSON.parse(
    execFileSync(
      "gh",
      ["api", "--paginate", "--slurp", `${path}?ref=refs/heads/master&per_page=100`],
      { encoding: "utf8" },
    ),
  );
  const obsolete = supersededRustCaches(pages.flatMap((page) => page.actions_caches));
  for (const cache of obsolete) {
    execFileSync("gh", ["api", "--method", "DELETE", `${path}/${cache.id}`]);
    console.log(`Removed ${cache.id} ${cache.key} (${cache.size_in_bytes} bytes)`);
  }
  console.log(`Removed ${obsolete.length} superseded Rust caches`);
}
