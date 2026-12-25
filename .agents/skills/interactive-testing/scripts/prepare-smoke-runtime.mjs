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

// Each step takes its own turn: helper scripts queue only when they must compile,
// and bundling shares the quick-check lane. Copying waits for nobody.
await prepareSmokeRuntime({
  repoRoot,
  root,
  ownerToken,
  rendererViteHMR: rendererMode === "hmr",
  ...(rendererMode === undefined ? {} : { rendererMode: RENDERER_MODES_BY_ARG[rendererMode] }),
});
