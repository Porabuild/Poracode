// Run from the repository root with the desktop toolchain on PATH.
// This test requires a desktop session so the second window can be drawn.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { standalone } from "./host.mjs";

await standalone(
  async ({ link, env }) => {
    assert.equal(env.PORACODE_MOCK_AGENTS, "1");
    assert.equal(new URL(link).hostname, "127.0.0.1");
    const result = spawnSync("python3", ["blood/tests/quick_window.py", "--owner"], {
      env: { ...process.env, PORACODE_MOCK_AGENTS: "1" },
      input: link,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, (result.stderr + result.stdout).slice(-1800));
    assert.match(
      result.stdout + result.stderr,
      /executed=2 passed=2 failed=0 skipped=0 refused=0/u,
    );
    process.stdout.write(result.stdout + result.stderr);
  },
  { seedAgent: true },
);
