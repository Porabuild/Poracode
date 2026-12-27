import { strict as assert } from "node:assert";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { standalone, liveDriver, liveRequest } from "./host.mjs";

await test("native catalog reads the manual-order tail on an isolated SQLite owner", async () => {
  await standalone(
    async ({ link, dir, env }) => {
      const result = spawnSync(liveDriver(), [], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 30000,
        input: liveRequest({ catalog: true, link }),
      });
      assert.equal(result.status, 0, result.stderr?.slice(-250));
      assert.equal(result.stdout.trim(), "PASS bounded catalog manual=107 first=100 retained=0");
    },
    { seedCatalog: true, seedAgent: true },
  );
});
