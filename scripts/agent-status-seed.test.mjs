import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_STATUS_SEED_ENV, agentStatusSeedEnv } from "./lib/agent-status-seed.mjs";

await test("development hosts start from the newest installed inventory", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "poracode-seed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.deepEqual(agentStatusSeedEnv({}, home), {});

  const save = async (profile, seconds) => {
    const dir = join(home, `${profile}.host-v1`, "cache");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "agent-status-cache.json");
    await writeFile(path, "{}");
    await utimes(path, seconds, seconds);
    return path;
  };
  const stable = await save(".poracode", 200);
  await save(".poracode-nightly", 100);
  assert.deepEqual(agentStatusSeedEnv({}, home), { [AGENT_STATUS_SEED_ENV]: stable });
  const nightly = await save(".poracode-nightly", 300);
  assert.deepEqual(agentStatusSeedEnv({}, home), { [AGENT_STATUS_SEED_ENV]: nightly });

  for (const chosen of ["", "/elsewhere"])
    assert.deepEqual(agentStatusSeedEnv({ [AGENT_STATUS_SEED_ENV]: chosen }, home), {});
});
