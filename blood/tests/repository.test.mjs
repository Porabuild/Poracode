import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { standalone, liveDriver, liveRequest } from "./host.mjs";

import { makeRepository } from "./git-fixture.mjs";

await test("native Git operations round trip through hostd with exact staged and unstaged diffs", async () => {
  await standalone(async (host) => {
    const { dir, env, pair } = host;
    const { repository, worktree, git, base, filename } = await makeRepository(host);
    const child = spawn(liveDriver(), [], { cwd: dir, env, timeout: 60000, killSignal: "SIGKILL" });
    const result = once(child, "close");
    let output = "",
      reason = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      reason += data;
    });
    child.stdin.end(liveRequest({ link: pair(), repository, worktree }));
    const [exit] = await result;
    assert.equal(exit, 0, reason.slice(0, 200));
    assert.equal(
      output.trim(),
      "PASS diff stage unstage commit worktree checkout watch-null-save-delete",
    );
    assert.equal(git("log", "-1", "--format=%s"), "Update the garden");
    assert.equal(git("rev-parse", "HEAD^"), base);
    assert.equal(git("rev-list", "--count", "HEAD"), "2");
    assert.equal(git("show", "HEAD:" + filename), "# Garden\nCafé 🌱");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("branch", "--show-current"), "garden-side");
    assert.equal(git("rev-parse", "main"), git("rev-parse", "garden-side"));
    assert.equal(existsSync(worktree), false);
  });
});
