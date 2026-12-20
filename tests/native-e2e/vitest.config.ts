import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { lingui } from "@lingui/vite-plugin";
import { runtimePayloadProjectionVitePlugin } from "../../src/build/runtimePayloadProjectionVitePlugin.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  root: import.meta.dirname,
  // Foundation suites import both host projection registries and renderer
  // taxonomy helpers. Keep their build-only imports on the real transforms.
  plugins: [runtimePayloadProjectionVitePlugin(repoRoot), lingui({ macroTransform: true })],
  resolve: {
    alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) },
  },
  test: {
    name: "native-e2e",
    cache: false,
    environment: "node",
    setupFiles: [fileURLToPath(new URL("./testSetup.ts", import.meta.url))],
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    fileParallelism: true,
    // Each Windows worker can launch a host job, ConPTY and ACL checks.
    ...(process.platform === "win32" ? { maxWorkers: 4 } : {}),
  },
});
