import { once } from "node:events";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { AgentAdapter } from "../agents/base";
import { SupervisorRuntime } from "../supervisorRuntime";
import type {
  ControlThreadExecutionPayload,
  ThreadExecutionReservationPayload,
} from "@/shared/contracts/threadExecution";

const [directory, marker] = process.argv.slice(2);
if (!directory || !marker || !process.send) throw new Error("Missing supervisor fixture arguments");

const program = `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(marker)}, "launch\\n"); setInterval(() => fs.appendFileSync(${JSON.stringify(join(directory, "heartbeat"))}, "."), 100);`;
const adapter = {
  kind: "strict-r3-fixture",
  label: "strict-r3-fixture",
  binary: process.execPath,
  capabilities: {
    models: [],
    efforts: [],
    modelEfforts: {},
    modes: [],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal",
    presentationMode: "terminal",
    presentationModes: ["terminal"],
    settingDefs: [],
  },
  buildLaunchArgv: () => ({ binary: process.execPath, args: ["-e", program] }),
  buildResumeArgv: () => ({ binary: process.execPath, args: ["-e", program] }),
  createInitialSessionRef: () => undefined,
} as unknown as AgentAdapter;

const runtime = new SupervisorRuntime(() => {});
(runtime as unknown as { adapters: Map<string, AgentAdapter> }).adapters.set(adapter.kind, adapter);

process.on("message", (message: { id: string; action: string; payload?: unknown }) => {
  void (async () => {
    switch (message.action) {
      case "authority":
        return runtime.executionAuthority(message.payload);
      case "reserve":
        return runtime.threadSessionManager.reserveThreadExecution(
          message.payload as ThreadExecutionReservationPayload,
        );
      case "start":
        return runtime.threadSessionManager.controlThreadExecution(
          message.payload as ControlThreadExecutionPayload,
        );
      case "snapshot":
        return runtime.threadSessionManager.readTerminalSnapshot(message.payload as string);
      case "shutdown-executor": {
        const service = (runtime as unknown as { executorService: { shutdown(): Promise<void> } })
          .executorService;
        await service.shutdown();
        return { shutdown: true };
      }
      case "kill-executor": {
        const service = (runtime as unknown as { executorService: { child: ChildProcess } })
          .executorService;
        const child = service.child;
        if (!child || child.exitCode !== null || child.signalCode !== null)
          throw new Error("Owned executor is not live");
        const exit = once(child, "exit");
        if (!child.kill("SIGKILL")) throw new Error("Could not kill owned executor");
        await exit;
        return { killed: true };
      }
      default:
        throw new Error(`Unknown fixture action: ${message.action}`);
    }
  })().then(
    (value) => process.send?.({ id: message.id, value }),
    (error: unknown) =>
      process.send?.({
        id: message.id,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }),
  );
});
