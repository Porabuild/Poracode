import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { bindManagedHost } from "@/host/managedHost";
import {
  FramedIpcTransport,
  type FramedIpcChannel,
} from "@/shared/ipc/transport/framedIpcTransport";

export interface SupervisorHandle {
  /** Native host generation that owns this child process. */
  id?: string;
  pid: number | undefined;
  ipcChannel: FramedIpcChannel<unknown, unknown>;
  stop(): Promise<void>;
  on(event: "close", listener: (code: number | null) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}

interface Bootstrap {
  pid: number;
  id: string;
  address: string;
  token: string;
}

export function launchNativeSupervisor(
  entry: string,
  env: NodeJS.ProcessEnv,
  root: string,
  _transportFactory?: (child: ChildProcess) => FramedIpcChannel<unknown, unknown>,
): SupervisorHandle | Promise<SupervisorHandle> {
  const invoke = bindManagedHost(root);
  return invoke<Bootstrap>("host.supervisor.launch", {
    executable: process.execPath,
    entry,
    cwd: process.cwd(),
    env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
  }).then(async ({ id, pid, address, token }) => {
    const events = new EventEmitter<{ close: [number | null]; error: [Error] }>();
    let ipcChannel: FramedIpcTransport;
    try {
      ipcChannel = new FramedIpcTransport(connect(address), { role: "host", token });
    } catch (error) {
      await invoke("host.supervisor.stop", { id });
      await invoke("host.supervisor.join", { id });
      throw error;
    }
    let joining = false;
    let stopping: Promise<void> | null = null;
    const joined = new Promise<void>((resolve, reject) => {
      ipcChannel.onClose(() => {
        if (joining) return;
        joining = true;
        void invoke<{ code: number | null }>("host.supervisor.join", { id }).then(({ code }) => {
          events.emit("close", code);
          resolve();
        }, reject);
      });
    });
    void joined.catch((error) => {
      if (events.listenerCount("error")) events.emit("error", error);
    });
    return Object.assign(events, {
      id,
      pid,
      ipcChannel,
      stop() {
        stopping ??= (async () => {
          if (!joining && process.platform === "win32" && ipcChannel.isConnected) {
            // Windows has no catchable SIGTERM. Rust bounds this grace period.
            ipcChannel.send("supervisor-shutdown-v1");
          }
          if (!joining) {
            try {
              await invoke("host.supervisor.stop", { id });
            } catch (error) {
              // `ipcChannel.onClose` may have already started `host.supervisor.join`
              // and retired the generation while `stop` was in flight, even if
              // the socket FIN has not fired `onClose` locally yet.
              const stale =
                error instanceof Error && error.message.includes("stale supervisor generation");
              if (!joining && !stale) throw error;
            }
          }
          await joined;
        })();
        return stopping;
      },
    });
  });
}
