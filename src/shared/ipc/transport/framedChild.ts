import { spawn, type ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import { Duplex } from "node:stream";
import { FramedIpcTransport } from "./framedIpcTransport";

// An inherited duplex pipe has one peer and no public name, TCP listener or
// token in the environment. Keep stdout and stderr available for diagnostics.
const CONTROL_FD = 3;

export function launchFramedChild(entry: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, [entry], {
    stdio: ["ignore", "pipe", "pipe", process.platform === "win32" ? "overlapped" : "pipe"],
    env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
    windowsHide: true,
  });
}

export function childChannel(child: ChildProcess) {
  const pipe = child.stdio[CONTROL_FD];
  if (!(pipe instanceof Duplex)) throw new Error("Missing inherited host control pipe.");
  return new FramedIpcTransport(pipe, { role: "host" });
}

export function parentChannel() {
  const pipe = new Socket({ fd: CONTROL_FD, readable: true, writable: true });
  return new FramedIpcTransport(pipe, { role: "supervisor" });
}
