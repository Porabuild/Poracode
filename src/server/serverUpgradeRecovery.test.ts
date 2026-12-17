import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalHostPath } from "@/shared/hostOwnership/hostRootPaths";
import type { ServerUpgradeJournalRead, ServerUpgradePhase } from "./serverUpgradeJournal";
import { defaultUpgradeIo } from "./serverUpgrade";
import { abandonServerUpgrade, resumeServerUpgrade } from "./serverUpgradeRecovery";
import { serverUpgradeLockPath } from "./serverUpgradeLock";

/**
 * V3 regression: `--abandon-journal` must decide from the journal that is
 * present while it holds the prefix lock, never from the record read before
 * the lock. The partial mock scripts `readServerUpgradeJournalState` so the
 * pre-lock inspection and the under-lock re-read can differ deterministically;
 * a real second process cannot produce that interleaving on demand because the
 * read→lock window is a synchronous in-process gap.
 */
const journalMock = vi.hoisted(() => ({ scripted: [] as unknown[] }));

vi.mock("./serverUpgradeJournal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./serverUpgradeJournal")>();
  return {
    ...actual,
    readServerUpgradeJournalState: (prefix: string): ServerUpgradeJournalRead => {
      const next = journalMock.scripted.shift();
      return next === undefined
        ? actual.readServerUpgradeJournalState(prefix)
        : (next as ServerUpgradeJournalRead);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  journalMock.scripted.length = 0;
});

function sandbox(): { prefix: string; releaseDir: string; journalPath: string } {
  const root = mkdtempSync(join(tmpdir(), "poracode-upgrade-recovery-"));
  dirs.push(root);
  const prefix = canonicalHostPath(join(root, "prefix"));
  mkdirSync(prefix, { recursive: true });
  const releaseDir = join(prefix, "releases", "release-interrupted");
  mkdirSync(join(releaseDir, "lib"), { recursive: true });
  mkdirSync(join(releaseDir, "resources"), { recursive: true });
  writeFileSync(join(releaseDir, "package.json"), `${JSON.stringify({ version: "1.1.0" })}\n`);
  writeFileSync(join(releaseDir, "lib", "server.cjs"), "interrupted\n");
  return { prefix, releaseDir, journalPath: join(prefix, "upgrade-journal.json") };
}

function okRead(
  prefix: string,
  releaseDir: string,
  phase: ServerUpgradePhase,
): Extract<ServerUpgradeJournalRead, { state: "ok" }> {
  return {
    state: "ok",
    journal: {
      formatVersion: 1,
      prefix,
      releaseId: "release-interrupted",
      releaseDir,
      previousTarget: null,
      phase,
      updatedAt: "2026-01-01T00:00:00.000Z",
      detail: null,
      backupPath: null,
      expectedVersion: null,
      expectedEntrypointSha256: null,
      forwardOnlyMigration: false,
    },
  };
}

const noOwnerIo = { ...defaultUpgradeIo, probeOwner: async () => null };

describe("server upgrade recovery under the prefix lock (V3)", () => {
  it.runIf(process.platform !== "win32")(
    "refuses an old staged nightly candidate on the stable default profile",
    async () => {
      const { prefix, releaseDir, journalPath } = sandbox();
      const home = canonicalHostPath(join(prefix, ".."));
      vi.stubEnv("HOME", home);
      vi.stubEnv("PORACODE_BASE_DIR", join(home, ".poracode"));
      writeFileSync(
        join(releaseDir, "package.json"),
        JSON.stringify({ version: "2.0.0-nightly.202611091529" }),
      );
      symlinkSync("releases/release-interrupted", join(prefix, "current"));
      writeFileSync(
        journalPath,
        `${JSON.stringify(okRead(prefix, releaseDir, "swapped").journal)}\n`,
      );
      const start = vi.fn<typeof defaultUpgradeIo.startCandidate>();
      await expect(
        resumeServerUpgrade(
          { from: "", prefix, json: true, resume: true, confirm: true },
          { ...noOwnerIo, startCandidate: start },
        ),
      ).rejects.toThrow(/other channel/u);
      expect(start).not.toHaveBeenCalled();
      expect(existsSync(journalPath)).toBe(true);
    },
  );
  it("preserves journal bytes if the prefix lock changes during the awaited owner probe", async () => {
    const { prefix, releaseDir, journalPath } = sandbox();
    const bytes = `${JSON.stringify(okRead(prefix, releaseDir, "staged").journal)}\n`;
    writeFileSync(journalPath, bytes);
    const io = {
      ...noOwnerIo,
      probeOwner: async () => {
        await Promise.resolve();
        const lock = JSON.parse(readFileSync(serverUpgradeLockPath(prefix), "utf8"));
        writeFileSync(
          serverUpgradeLockPath(prefix),
          JSON.stringify({ ...lock, token: "replacement-holder-token-000000000000" }),
        );
        return null;
      },
    };
    await expect(
      abandonServerUpgrade(
        { from: "", prefix, json: true, abandonJournal: true, confirm: true },
        io,
      ),
    ).rejects.toMatchObject({ code: "SERVER_UPGRADE_LOCK_LOST" });
    expect(readFileSync(journalPath, "utf8")).toBe(bytes);
    expect(existsSync(releaseDir)).toBe(true);
  });
  it("refuses to abandon a journal that vanished between inspection and the lock", async () => {
    const { prefix, releaseDir, journalPath } = sandbox();
    writeFileSync(journalPath, `${JSON.stringify(okRead(prefix, releaseDir, "staged").journal)}\n`);
    journalMock.scripted.push(okRead(prefix, releaseDir, "staged"));
    journalMock.scripted.push({ state: "absent" });

    await expect(
      abandonServerUpgrade(
        { from: "", prefix, json: true, abandonJournal: true, confirm: true },
        noOwnerIo,
      ),
    ).rejects.toMatchObject({ code: "SERVER_UPGRADE_REFUSED" });
    // Nothing was removed on the strength of the stale record.
    expect(existsSync(journalPath)).toBe(true);
    expect(existsSync(releaseDir)).toBe(true);
  });

  it("refuses to abandon when the journal was replaced with a readable one after inspection", async () => {
    const { prefix, releaseDir, journalPath } = sandbox();
    writeFileSync(journalPath, "{corrupt\n");
    journalMock.scripted.push({ state: "invalid", path: journalPath, reason: "corrupt" });
    journalMock.scripted.push(okRead(prefix, releaseDir, "staged"));

    await expect(
      abandonServerUpgrade(
        { from: "", prefix, json: true, abandonJournal: true, confirm: true },
        noOwnerIo,
      ),
    ).rejects.toMatchObject({ code: "SERVER_UPGRADE_RECOVERY_REFUSED" });
    expect(existsSync(journalPath)).toBe(true);
  });
});
