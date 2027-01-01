import "../../opencode/packages/tui/test/preload";
import * as core from "@opentui/core";
import { run } from "@opencode/tui";
import { Global } from "@opencode/util/global";
import { Effect, FileSystem } from "effect";
import { tmpdir } from "../../opencode/packages/tui/test/fixture/fixture";
import {
  createEventStream,
  createFetch,
} from "../../opencode/packages/tui/test/fixture/tui-client";
import { expect, spyOn, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { registerRepaint } from "./repaint";

test("a renderer resize clears the screen, forces a full repaint, and requests a frame", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 });
  setup.renderer.start();
  try {
    const renderer = setup.renderer as unknown as {
      forceFullRepaintRequested: boolean;
      requestRender(): void;
      emit(event: string): void;
      nativeSession?: { write(bytes: Uint8Array): boolean };
    };
    // OpenTUI upgrades that rename the private members fail here loudly.
    expect("forceFullRepaintRequested" in renderer).toBe(true);
    expect("nativeSession" in renderer).toBe(true);
    expect(typeof renderer.nativeSession?.write).toBe("function");
    const writes: Uint8Array[] = [];
    renderer.nativeSession!.write = (bytes: Uint8Array) => {
      writes.push(bytes);
      return true;
    };
    let renders = 0;
    const original = renderer.requestRender.bind(setup.renderer);
    renderer.requestRender = () => {
      renders++;
      original();
    };
    const cleanup = registerRepaint({ renderer: setup.renderer } as never);
    renderer.forceFullRepaintRequested = false;
    renderer.emit("resize");
    expect(renderer.forceFullRepaintRequested).toBe(true);
    expect(renders).toBe(1);
    expect(writes).toHaveLength(1);
    expect(new TextDecoder().decode(writes[0]!)).toBe("\x1b[2J");
    cleanup();
    renderer.forceFullRepaintRequested = false;
    renderer.emit("resize");
    expect(renderer.forceFullRepaintRequested).toBe(false);
    expect(writes).toHaveLength(1);
  } finally {
    setup.renderer.destroy();
  }
});

test("app startup configures a one-frame resize debounce and a short theme probe", async () => {
  await using state = await tmpdir();
  const { renderer } = await createTestRenderer({ width: 80, height: 24 });
  const create = spyOn(core, "createCliRenderer").mockResolvedValue(renderer);
  const theme = spyOn(renderer, "waitForThemeMode").mockImplementation(async () => {
    // Exit through the real startup cancellation path before mounting the UI.
    renderer.destroy();
    return null;
  });
  try {
    await Effect.runPromise(
      run({
        app: { name: "poracode", version: "test", channel: "test" },
        args: {},
        server: {
          endpoint: { url: "http://test/" },
          fetch: createFetch(undefined, createEventStream()).fetch,
        },
        config: { get: async () => ({}), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        plugins: { local: false, server: false },
      }).pipe(
        Effect.provide(Global.layerWith({ state: state.path })),
        Effect.provide(FileSystem.layerNoop({})),
      ),
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ targetFps: 60, debounceDelay: 16 }),
    );
    expect(theme).toHaveBeenCalledWith(80);
  } finally {
    create.mockRestore();
    theme.mockRestore();
    renderer.destroy();
  }
});
