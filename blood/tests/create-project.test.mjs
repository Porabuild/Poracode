import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { makeRepository } from "./git-fixture.mjs";
import { liveDriver, liveRequest, standalone } from "./host.mjs";

await test("a real owner creates and clones projects and registers both repositories of a shared workspace", async () => {
  await standalone(async (host) => {
    const { dir, env, pair } = host;
    const { repository, filename, base } = await makeRepository(host);
    const projectRoot = join(dir, "Projects Ω");
    await mkdir(projectRoot);
    const members = ["backend", "frontend"].map((name) => join(dir, name));
    for (const member of members)
      execFileSync("git", ["clone", "--quiet", "--", repository, member], { cwd: dir, env });
    const child = spawn(liveDriver(), [], { cwd: dir, env, timeout: 60000, killSignal: "SIGKILL" });
    const finished = once(child, "close");
    let output = "",
      reason = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (reason += chunk));
    child.stdin.end(
      liveRequest({ link: pair(), projectRoot, origin: pathToFileURL(repository).href, members }),
    );
    const [exit] = await finished;
    assert.equal(exit, 0, reason.slice(0, 200));
    assert.equal(
      output.trim(),
      "PASS created cloned and verified two distinct repositories in one project",
    );
    assert.ok(existsSync(join(projectRoot, "Fresh")));
    assert.equal(existsSync(join(projectRoot, "Second")), false);
    for (const cwd of [join(projectRoot, "Checkout"), ...members]) {
      const current = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd,
        env,
        encoding: "utf8",
      }).trim();
      assert.equal(current, base);
      assert.equal(await readFile(join(cwd, filename), "utf8"), "# Garden\nOriginal\n");
    }
    assert.equal(await readFile(join(repository, filename), "utf8"), "# Garden\nCafé 🌱\n");
  });
});
