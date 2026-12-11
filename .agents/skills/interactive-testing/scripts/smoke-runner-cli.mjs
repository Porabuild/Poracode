import { parseArgs } from "node:util";

/** Stable renderer mode identifiers recorded in session manifests and reports. */
export const SMOKE_RENDERER_MODES = {
  production: "frozen-production-build",
  development: "frozen-development-build",
  hmr: "vite-hmr-development",
};

export function normalizeSmokeRendererModeEnv(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const normalized = String(value).trim().toLowerCase();
  if (["prod", "production"].includes(normalized)) return "production";
  if (["dev", "development", "snapshot", "frozen"].includes(normalized)) return "development";
  throw new Error("PORACODE_SMOKE_RENDERER_MODE must be prod or development");
}

export function resolveSmokeRendererMode({
  rendererViteHMR = false,
  rendererProd = false,
  envMode = undefined,
} = {}) {
  const envRenderer = normalizeSmokeRendererModeEnv(envMode);
  if (rendererViteHMR && (rendererProd || envRenderer === "production")) {
    throw new Error("--rendererViteHMR cannot be combined with a production renderer build");
  }
  if (rendererViteHMR) return SMOKE_RENDERER_MODES.hmr;
  if (rendererProd || envRenderer === "production") return SMOKE_RENDERER_MODES.production;
  return SMOKE_RENDERER_MODES.development;
}

export function resolveSmokeOptimizedHelpers({ flag = false, envValue = undefined } = {}) {
  if (flag) return true;
  return /^(1|true|yes)$/i.test(String(envValue ?? ""));
}

export function parseSmokeRunnerArgs(args, env = process.env) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      help: { type: "boolean", short: "h" },
      scope: { type: "string", default: "changed" },
      mode: { type: "string", default: "mock" },
      root: { type: "string" },
      outDir: { type: "string" },
      port: { type: "string" },
      vitePort: { type: "string" },
      startupTimeoutSeconds: { type: "string", default: "180" },
      "launch-only": { type: "boolean" },
      "reuse-fixture": { type: "boolean" },
      new: { type: "boolean" },
      rendererViteHMR: { type: "boolean" },
      "renderer-prod": { type: "boolean" },
      "optimized-helpers": { type: "boolean" },
    },
  });
  if (values.help) return values;
  if (!["changed", "full"].includes(values.scope)) {
    throw new Error("--scope must be changed or full");
  }
  if (!["mock", "real"].includes(values.mode)) {
    throw new Error("--mode must be mock or real");
  }
  const timeout = Number(values.startupTimeoutSeconds);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("--startupTimeoutSeconds must be a positive finite number");
  }
  for (const key of ["port", "vitePort"]) {
    if (values[key] === undefined) continue;
    const port = Number(values[key]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`--${key} must be an integer between 1 and 65535`);
    }
  }
  const rendererMode = resolveSmokeRendererMode({
    rendererViteHMR: values.rendererViteHMR === true,
    rendererProd: values["renderer-prod"] === true,
    envMode: env.PORACODE_SMOKE_RENDERER_MODE,
  });
  const optimizedHelpers = resolveSmokeOptimizedHelpers({
    flag: values["optimized-helpers"] === true,
    envValue: env.PORACODE_SMOKE_OPTIMIZED_HELPERS,
  });
  return { ...values, rendererMode, optimizedHelpers };
}

export const smokeRunnerHelp = `Usage: node run-poracode-smoke.mjs [options]

  --scope changed|full          Coverage scope (default: changed)
  --mode mock|real              Runtime isolation (default: mock)
  --launch-only                 Keep one managed debug session running
  --new                         Create a separate debug session
  --root PATH                   Isolated session directory outside the repository
  --outDir PATH                 Report and screenshot directory
  --port NUMBER                 CDP port (otherwise allocated automatically)
  --vitePort NUMBER             Renderer port (otherwise allocated automatically)
  --startupTimeoutSeconds N     Startup deadline (default: 180)
  --rendererViteHMR             Use the checkout renderer with hot reload
  --renderer-prod               Build the frozen renderer in production mode
                                (or set PORACODE_SMOKE_RENDERER_MODE=prod)
  --optimized-helpers           Build Rust helpers in release mode for perf runs
                                (or set PORACODE_SMOKE_OPTIMIZED_HELPERS=1)
  --reuse-fixture               Reuse the isolated session's fixture
  -h, --help                    Print usage and exit without creating a session
`;
