import { expect, test } from "bun:test";
import { flagState } from "../../opencode/packages/tui/src/config/flag";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("PORACODE_TUI_HOME isolates the global OpenCode roots", () => {
  const home = mkdtempSync(path.join(tmpdir(), "poracode-tui-roots-"));
  const script = `
    import { Effect } from "effect"
    import { Global } from "@opencode/util/global"
    import { LayerNode } from "@opencode/util/effect/layer-node"
    const roots = await Effect.runPromise(
      Effect.gen(function* () {
        const global = yield* Global.Service
        return { data: global.data, cache: global.cache, config: global.config, state: global.state, tmp: global.tmp }
      }).pipe(Effect.provide(LayerNode.compile(Global.node))),
    )
    console.log(JSON.stringify(roots))
  `;
  try {
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env: {
        ...process.env,
        PORACODE_TUI_HOME: home,
        OPENCODE_CONFIG_DIR: path.join(home, "override"),
        XDG_DATA_HOME: path.join(home, "xdg-data"),
        XDG_CACHE_HOME: path.join(home, "xdg-cache"),
        XDG_CONFIG_HOME: path.join(home, "xdg-config"),
        XDG_STATE_HOME: path.join(home, "xdg-state"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    const roots = JSON.parse(Buffer.from(result.stdout).toString("utf8")) as Record<string, string>;
    expect(roots).toEqual({
      data: path.join(home, "data"),
      cache: path.join(home, "cache"),
      config: path.join(home, "config"),
      state: path.join(home, "state"),
      tmp: realpathSync(path.join(home, "tmp")),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an isolated TUI ignores OpenCode flag overrides and honors its own experiments", () => {
  const home = process.env.PORACODE_TUI_HOME;
  const flags = process.env.OPENCODE_FLAGS;
  try {
    process.env.PORACODE_TUI_HOME = tmpdir();
    for (const override of ["all", "rich_media"]) {
      process.env.OPENCODE_FLAGS = override;
      expect(flagState("rich_media", undefined, "stable")).toEqual({
        enabled: false,
        source: "default",
      });
    }
    process.env.OPENCODE_FLAGS = "-rich_media";
    expect(flagState("rich_media", { rich_media: true }, "stable")).toEqual({
      enabled: true,
      source: "config",
    });
    delete process.env.PORACODE_TUI_HOME;
    expect(flagState("rich_media", { rich_media: true }, "stable")).toEqual({
      enabled: false,
      source: "env",
    });
  } finally {
    if (home === undefined) delete process.env.PORACODE_TUI_HOME;
    else process.env.PORACODE_TUI_HOME = home;
    if (flags === undefined) delete process.env.OPENCODE_FLAGS;
    else process.env.OPENCODE_FLAGS = flags;
  }
});
