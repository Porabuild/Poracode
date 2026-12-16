import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface FixtureMessage {
  type: string;
  stage?: string;
  cachedTheme?: string;
  theme?: string;
  sequence?: number;
  diskTheme?: string;
  result?: { status: string };
  message?: string;
  reported?: string[];
}

describe("settings commit process boundaries", () => {
  let root: string;
  let bundleDir: string | undefined;
  let fixtureEntry: string;
  const children: ChildProcess[] = [];
  const original = '{"themeMode":"dark","futureField":{"retain":true}}\n';
  beforeAll(async () => {
    mkdirSync("tmp", { recursive: true });
    bundleDir = mkdtempSync(resolve("tmp/settings-authority-process-"));
    fixtureEntry = join(bundleDir, "SettingsAuthority.processFixture.mjs");
    await build({
      entryPoints: [resolve("src/backend/settings/SettingsAuthority.processFixture.ts")],
      outfile: fixtureEntry,
      bundle: true,
      platform: "node",
      format: "esm",
      alias: {
        "@/host/db/asyncWrites": resolve("src/backend/settings/settingsTestManagedHost.ts"),
        "@/host/managedHost": resolve("src/backend/settings/settingsTestManagedHost.ts"),
        "@": resolve("src"),
      },
      target: "node26",
      logLevel: "silent",
    });
  });
  afterAll(() => {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "settings-process-"));
    await writeFile(join(root, "settings.json"), original);
  });
  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  function launch(mode: string) {
    const child = fork(fixtureEntry, [root, mode], {
      execArgv: ["--disable-warning=ExperimentalWarning"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    children.push(child);
    const messages: FixtureMessage[] = [];
    let stderr = "";
    child.stderr!.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("message", (message) => messages.push(message as FixtureMessage));
    const completion = once(child, "exit");
    function next(type: string): Promise<FixtureMessage> {
      const existing = messages.find((message) => message.type === type);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveMessage, reject) => {
        const timer = setTimeout(
          () => finish(new Error(`Fixture ${type} timed out: ${stderr}`)),
          10_000,
        );
        const onMessage = (message: FixtureMessage) => {
          if (message.type === type) finish(undefined, message);
        };
        const onExit = () => finish(new Error(`Fixture exited before ${type}: ${stderr}`));
        function finish(error?: Error, message?: FixtureMessage): void {
          clearTimeout(timer);
          child.off("message", onMessage);
          child.off("exit", onExit);
          if (error) reject(error);
          else resolveMessage(message!);
        }
        child.on("message", onMessage);
        child.once("exit", onExit);
      });
    }
    return { child, next, completion };
  }

  it.each(["after-file-sync", "before-rename"])(
    "keeps the exact prior document after a crash at %s",
    async (mode) => {
      const fixture = launch(mode);
      await fixture.next("stage");
      fixture.child.kill("SIGKILL");
      await fixture.completion;
      expect(await readFile(join(root, "settings.json"), "utf8")).toBe(original);
      // An abandoned unique temp may exist; it is never mistaken for committed state.
      expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toHaveLength(1);
    },
  );

  it("can leave a committed new document after rename but before a reply", async () => {
    const fixture = launch("after-rename");
    expect(await fixture.next("stage")).toMatchObject({ stage: "renamed" });
    fixture.child.kill("SIGKILL");
    await fixture.completion;
    expect(JSON.parse(await readFile(join(root, "settings.json"), "utf8"))).toMatchObject({
      themeMode: "light",
      $poracodeSettingsVersion: 3,
      futureField: { retain: true },
    });
    // This is an unknown client outcome, not proof of an exactly-once response or power-loss durability.
  });

  it.each([
    "file-sync-failure",
    "lease-loss",
    "database-loss-after-open",
    "database-loss-after-write",
    "database-loss-after-sync",
    "database-loss-during-rename-retry",
  ])("refuses %s before rename and cleans the temporary file", async (mode) => {
    const fixture = launch(mode);
    const failure = await fixture.next("failure");
    expect(failure).toMatchObject({ type: "failure" });
    expect(failure).toMatchObject(
      mode.startsWith("database-loss")
        ? { message: "Error: Fixture prepared database lost", sequence: 0, cachedTheme: "dark" }
        : { type: "failure" },
    );
    await fixture.completion;
    expect(await readFile(join(root, "settings.json"), "utf8")).toBe(original);
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reports directory-sync failure while returning the coherent committed cache/result", async () => {
    const fixture = launch("directory-sync-failure");
    const result = await fixture.next("result");
    expect(result).toMatchObject({ result: { status: "committed" }, cachedTheme: "light" });
    expect(result.reported?.join("\n")).toContain("Fixture directory sync failed");
    await fixture.completion;
    expect(JSON.parse(await readFile(join(root, "settings.json"), "utf8"))).toMatchObject({
      themeMode: "light",
    });
  });

  it("keeps the cache unchanged until hostd confirms the committed replacement", async () => {
    const fixture = launch("during-directory-sync");
    await fixture.next("stage");
    fixture.child.send("read");
    await expect(fixture.next("read")).resolves.toMatchObject({
      theme: "dark",
      sequence: 0,
      diskTheme: "light",
    });
    fixture.child.send("continue");
    await expect(fixture.next("result")).resolves.toMatchObject({
      result: { status: "committed" },
      cachedTheme: "light",
    });
    await fixture.completion;
  });
});
