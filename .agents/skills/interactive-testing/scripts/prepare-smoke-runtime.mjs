import { withHeavyGate } from "../../../../scripts/heavy-run-gate.mjs";
import { prepareSmokeRuntime } from "./poracode-smoke-runtime.mjs";
import { SMOKE_RENDERER_MODES } from "./smoke-runner-cli.mjs";

const [repoRoot, root, ownerToken, rendererMode] = process.argv.slice(2);
if (!repoRoot || !root)
  throw new Error("Usage: prepare-smoke-runtime.mjs <checkout> <session-root>");

// The managed runner passes a short CLI mode; the session manifest records the
// canonical mode so reuse checks can compare it without guessing.
const RENDERER_MODES_BY_ARG = Object.freeze({
  hmr: SMOKE_RENDERER_MODES.hmr,
  prod: SMOKE_RENDERER_MODES.production,
  snapshot: SMOKE_RENDERER_MODES.development,
  development: SMOKE_RENDERER_MODES.development,
});
if (rendererMode !== undefined && !(rendererMode in RENDERER_MODES_BY_ARG)) {
  throw new Error(`Unknown renderer mode: ${rendererMode}`);
}

await withHeavyGate(
  async (gateEnv) => {
    const previous = {};
    for (const [key, value] of Object.entries(gateEnv)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      await prepareSmokeRuntime({
        repoRoot,
        root,
        ownerToken,
        rendererViteHMR: rendererMode === "hmr",
        ...(rendererMode === undefined
          ? {}
          : { rendererMode: RENDERER_MODES_BY_ARG[rendererMode] }),
      });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
  { command: "prepare-smoke-runtime.mjs", cwd: repoRoot },
);
