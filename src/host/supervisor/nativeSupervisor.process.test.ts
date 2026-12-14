import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { useNativeRemoteProfile } from "@/host/remote/nativeRemoteProfile.testFixtures";
import { bindManagedHost } from "@/host/managedHost";
import { SupervisorClient } from "./SupervisorClient";
import { launchNativeSupervisor } from "./nativeSupervisor";

const profile = useNativeRemoteProfile();

function peer() {
  const root = profile();
  const entry = join(root, "runtime.cjs");
  const loader = resolve("src/backend/backendChildProcessRegister.mjs");
  const channel = resolve("src/shared/ipc/transport/supervisorChannel.ts");
  writeFileSync(
    entry,
    [
      "const channel = require(" + JSON.stringify(channel) + ").supervisorChannel();",
      "process.on('SIGTERM', () => channel.send('final', () => process.exit(0)));",
      "channel.onMessage(m => { if (m === 'supervisor-shutdown-v1') channel.send('final', () => process.exit(0)); });",
      "channel.send('ready');",
    ].join("\n"),
  );
  const env = {
    ...process.env,
    PORACODE_DATA_DIR: root,
    NODE_OPTIONS: "--import " + JSON.stringify(loader),
  };
  return { root, entry, env };
}

it("keeps the owner until the last supervisor frame and refuses stale stop requests", async () => {
  const { root, entry, env } = peer();
  const invoke = bindManagedHost(root);
  const handle = await launchNativeSupervisor(entry, env, root);
  const messages: unknown[] = [];
  const ready = Promise.withResolvers<void>();
  handle.ipcChannel.onMessage((message) => {
    messages.push(message);
    if (message === "ready") ready.resolve();
  });
  handle.on("close", () => messages.push("joined"));
  try {
    await ready.promise;
    await expect(invoke("host.supervisor.stop", { id: "stale" })).rejects.toThrow(
      /stale supervisor/,
    );
    await expect(launchNativeSupervisor(entry, env, root)).rejects.toThrow(/already running/);
  } finally {
    await handle.stop();
  }
  expect(messages).toEqual(["ready", "final", "joined"]);
}, 15000);

it("joins a native launch cancelled before its receipt and permits a new generation", async () => {
  const { root, entry, env } = peer();
  const client = new SupervisorClient({
    baseDir: root,
    supervisorPath: entry,
    appVersion: "test",
    isDev: false,
    wslHelpersDir: root,
    secretStorageKey: "fixture",
    onEvent() {},
    onReset() {},
    resolveExtraEnv: () => env,
  });
  const opening = client.start();
  await client.dispose();
  await opening;
  const next = await launchNativeSupervisor(entry, env, root);
  await next.stop();
}, 15000);
