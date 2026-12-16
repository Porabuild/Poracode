import {
  acquire,
  gateBypassReason,
  release,
  resolveLockRoot,
  resolveSlots,
} from "../../../../scripts/heavy-run-gate.mjs";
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

let slot = null;
const dropSlot = () => {
  if (slot) release(slot);
  slot = null;
};
const abort = (code) => () => {
  dropSlot();
  process.exit(code);
};
const onInt = abort(130);
const onTerm = abort(143);

if (!gateBypassReason(process.env)) {
  const slots = resolveSlots(process.env);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("exit", dropSlot);
  slot = await acquire(resolveLockRoot(repoRoot), slots, {
    pid: process.pid,
    cwd: repoRoot,
    command: "prepare-smoke-runtime.mjs",
    startedAt: new Date().toISOString(),
  });
  process.env.PORACODE_HEAVY_GATE_HELD = String(process.pid);
  process.env.PORACODE_HEAVY_GATE_SLOTS = String(slots);
  process.env.PORACODE_HEAVY_GATE_PEERS = String(slot.peers);
}

try {
  await prepareSmokeRuntime({
    repoRoot,
    root,
    ownerToken,
    rendererViteHMR: rendererMode === "hmr",
    ...(rendererMode === undefined ? {} : { rendererMode: RENDERER_MODES_BY_ARG[rendererMode] }),
  });
} finally {
  dropSlot();
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
  process.off("exit", dropSlot);
}
