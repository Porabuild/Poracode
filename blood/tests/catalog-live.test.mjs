import { strict as assert } from "node:assert";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { standalone, liveDriver } from "./host.mjs";

await test("native catalog reads the manual-order tail on an isolated SQLite owner", async () => {
  const contract = await readFile(new URL("../contracts/v3.schema", import.meta.url), "utf8");
  await standalone(
    async ({ link, dir, env }) => {
      const result = spawnSync(liveDriver(), [], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 30000,
        input: JSON.stringify({ catalog: true, link, contract }),
      });
      assert.equal(result.status, 0, result.stderr?.slice(-250));
      assert.equal(result.stdout.trim(), "PASS bounded catalog manual=107 first=100 retained=0");
    },
    { seedCatalog: true, seedAgent: true },
  );
});
