import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { defineConfig, type TestProjectInlineConfiguration } from "vitest/config";
import { lingui } from "@lingui/vite-plugin";
import { rendererFastTestFiles } from "./scripts/renderer-fast-test-files.mjs";
import { DurationShardSequencer } from "./src/build/durationShardSequencer.ts";
import { FlakyTestReporter } from "./src/build/flakyTestReporter.ts";
import { runtimePayloadProjectionVitePlugin } from "./src/build/runtimePayloadProjectionVitePlugin.ts";

// Core CI shards exclude compiler fixtures and suites that require a freshly
// built native binary. The owning lanes build and run those files:
// rust_helper/native-ci for compiler fixtures, git_helper for git/watcher, and
// host_services for the hostdb writer. Ordinary runs retain the complete suite.
const coreShardExcludes =
  process.env.PORACODE_TEST_LANE === "core"
    ? ["src/shared/remote/contract/native/runtime.test.ts"]
    : [];

const monacoTestFiles = [
  "src/renderer/views/FileEditorOverlay/parts/FileEditorPane/parts/localMonacoEditor.test.ts",
  "src/renderer/views/FileEditorOverlay/parts/FileEditorPane/parts/monacoCompletionLifecycle.test.ts",
];

function rendererProject(
  test: TestProjectInlineConfiguration["test"],
): TestProjectInlineConfiguration {
  return {
    extends: true,
    // Expand Lingui macros and resolve .po catalogs for renderer tests.
    // React Compiler remains a build-only optimization.
    plugins: [lingui({ macroTransform: true })],
    resolve: {
      alias: {
        "@": resolve(import.meta.dirname, "src"),
        "~file-icons": resolve(import.meta.dirname, "node_modules/material-icon-theme/icons"),
      },
    },
    test: { environment: "jsdom", setupFiles: ["./tests/rendererSetup.ts"], ...test },
  };
}

// Dedicated CI shard runners only execute Vitest, so they can use all vCPUs.
// Local runs cap workers conservatively (at most 4 total across active gate
// slots) so parallel coding agents and desktop responsiveness stay unaffected.
const explicitMaxWorkers = process.env.PORACODE_VITEST_MAX_WORKERS?.trim();
const gatePeers = Number.parseInt(process.env.PORACODE_HEAVY_GATE_PEERS ?? "", 10);
const gateSlots = Number.parseInt(process.env.PORACODE_HEAVY_GATE_SLOTS ?? "", 10);
const localConcurrency = Math.max(
  1,
  Number.isInteger(gateSlots) && gateSlots > 0 ? gateSlots : 1,
  Number.isInteger(gatePeers) && gatePeers > 0 ? gatePeers : 1,
);
const localBudget = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
const maxWorkers = explicitMaxWorkers
  ? Number.isInteger(Number(explicitMaxWorkers)) && Number(explicitMaxWorkers) > 0
    ? Number(explicitMaxWorkers)
    : explicitMaxWorkers
  : process.env.CI && !gatePeers
    ? "100%"
    : Math.max(2, Math.floor(localBudget / localConcurrency));

// PR runs can scope unit shards to the architecture layer touched ("renderer"
// or "node"); master pushes, shared edits, and local runs keep all projects.
const testProjectScope = process.env.PORACODE_TEST_PROJECTS;
const includeRendererProjects = testProjectScope !== "node";
const includeNodeProjects = testProjectScope !== "renderer";

// CI retries a failed test once so a timing flake cannot turn a landed commit
// red; FlakyTestReporter turns every pass-on-retry into a warning annotation
// and a job-summary entry. Local runs never retry.
const ci = Boolean(process.env.CI);
const ciReporters = ci
  ? {
      reporters: [
        "default",
        ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []),
        new FlakyTestReporter(),
      ],
    }
  : {};

export default defineConfig({
  plugins: [runtimePayloadProjectionVitePlugin(import.meta.dirname)],
  test: {
    globals: true,
    // Vitest 5 defaults clearMocks to true; the repo accepts the new default
    // (mock history is cleared before each test, implementations are kept).
    clearMocks: true,
    // Leave capacity for compiler subprocesses and large JSDOM module graphs.
    maxWorkers,
    // Default 5s is too tight for tests that vi.resetModules() + dynamic-import
    // under heavy parallel load. Raise to 15s so import jitter doesn't flake
    // the suite; per-test timeouts can still override.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    retry: ci && !gatePeers ? 1 : 0,
    ...ciReporters,
    // `--shard` balances files by recorded CI duration instead of by count.
    sequence: { sequencer: DurationShardSequencer },
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
    },
    // Perf suites assert absolute latency budgets, so they never run inside
    // the sharded unit suite — sibling shard workers contend for the same
    // cores and flip the budgets. They are collected by vitest.perf.config.ts
    // and run via the `test:perf:*` scripts / the dedicated CI perf job.
    exclude: ["dist", "node_modules", "tui/**", "**/*.perf.test.ts"],
    projects: [
      ...(includeRendererProjects
        ? [
            rendererProject({
              name: "renderer",
              include: ["src/renderer/**/*.test.{ts,tsx}", "website/src/**/*.test.tsx"],
              // Real-browser layout tests run through vitest.browser.config.ts.
              exclude: [
                "**/*.perf.test.ts",
                "**/*.chromium.test.tsx",
                ...monacoTestFiles,
                ...rendererFastTestFiles,
              ],
            }),
            rendererProject({
              name: "renderer-fast",
              include: rendererFastTestFiles,
              environment: "node",
              setupFiles: [],
            }),
            rendererProject({
              name: "renderer-monaco",
              include: monacoTestFiles,
              // Keep prebundling isolated from renderer tests that mock dependency identities.
              deps: {
                optimizer: {
                  client: {
                    enabled: true,
                    include: [
                      "monaco-editor",
                      "monaco-editor/languages/features/common/lspLanguageFeatures.js",
                    ],
                    extensions: [".css"],
                    rolldownOptions: { moduleTypes: { ".css": "empty" } },
                  },
                },
              },
            }),
          ]
        : []),
      ...(includeNodeProjects
        ? [
            {
              extends: true,
              resolve: {
                alias: {
                  "@": resolve(import.meta.dirname, "src"),
                },
              },
              test: {
                name: "node",
                // Protocol conformance lives under protocol/ but needs the same node
                // environment and `@` alias as src. Folded into this project so
                // `pnpm run test --shard=N/4` never shards a one-file project.
                include: [
                  "src/**/*.test.{ts,tsx}",
                  "protocol/**/*.test.ts",
                  "website/src/**/*.test.ts",
                ],
                // Project-level exclude replaces the inherited root exclude, so the
                // perf-suite pattern is restated here.
                exclude: [
                  "src/renderer/**/*.test.{ts,tsx}",
                  "**/*.perf.test.ts",
                  ...coreShardExcludes,
                ],
                environment: "node",
              },
            },
            {
              extends: true,
              test: {
                name: "packages",
                include: ["packages/*/src/**/*.test.{ts,tsx}"],
                environment: "node",
              },
            },
          ]
        : []),
    ],
  },
});
