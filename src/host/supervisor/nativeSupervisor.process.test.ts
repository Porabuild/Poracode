import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "@/host/remote/nativeRemoteProfile.testFixtures";
import { bindManagedHost } from "@/host/managedHost";
import { SupervisorClient } from "./SupervisorClient";
import { launchNativeSupervisor } from "./nativeSupervisor";

const profile = createNativeRemoteProfile();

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
      "channel.onMessage(m => {",
      "  if (m === 'supervisor-shutdown-v1') channel.send('final', () => process.exit(0));",
      "  else if (m && typeof m === 'object' && 'id' in m && 'type' in m) {",
      "    channel.send({ type: 'git-changed', projectId: m.type });",
      "    channel.send({ replyTo: m.id, ok: true, data: { ok: true, type: m.type } });",
      "  }",
      "});",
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
    await Promise.all([handle.stop(), handle.stop()]);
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
  await expect(opening).resolves.toBeUndefined();
  const next = await launchNativeSupervisor(entry, env, root);
  expect(next.id).toBeTruthy();
  await next.stop();
}, 15000);

it("round-trips requests and restarts cleanly through the async native launch path", async () => {
  const { root, entry, env } = peer();
  const events: unknown[] = [];
  let resets = 0;
  const client = new SupervisorClient({
    baseDir: root,
    supervisorPath: entry,
    appVersion: "test",
    isDev: false,
    wslHelpersDir: root,
    secretStorageKey: "fixture",
    onEvent: (event) => events.push(event),
    onReset: () => {
      resets += 1;
    },
    resolveExtraEnv: () => env,
  });
  try {
    const startFlight = client.start();
    const firstReply = await client.call("getResourceAdmissionStatus", {});
    await startFlight;
    expect(firstReply).toEqual({ ok: true, type: "getResourceAdmissionStatus" });

    await client.restart();
    const secondReply = await client.call("getThreadSnapshots", {});
    expect(secondReply).toEqual({ ok: true, type: "getThreadSnapshots" });
    expect(resets).toBe(1);
    expect(events.length).toBeGreaterThanOrEqual(2);
  } finally {
    await client.dispose();
  }
}, 15000);
