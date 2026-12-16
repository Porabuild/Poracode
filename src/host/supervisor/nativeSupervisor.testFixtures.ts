import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { childChannel, launchFramedChild } from "@/shared/ipc/transport/framedChild";
import type { FramedIpcChannel } from "@/shared/ipc/transport/framedIpcTransport";
import { stopSupervisorChild } from "./stopSupervisorChild";

export type NativeSupervisorFixtureChild = ChildProcess & {
  ipcChannel: FramedIpcChannel<unknown, unknown>;
  stop(): Promise<void>;
};

export function pipeSupervisorStreamsToParent(child: ChildProcess): void {
  const pipeTo = (stream: Readable | null | undefined, output: NodeJS.WriteStream): void => {
    stream?.on("data", (chunk: string | Buffer) => output.write(chunk));
  };
  pipeTo(child.stdout, process.stdout);
  pipeTo(child.stderr, process.stderr);
}

export function launchNativeSupervisor(
  entry: string,
  env: NodeJS.ProcessEnv,
  _root: string,
  transportFactory?: (child: ChildProcess) => FramedIpcChannel<unknown, unknown>,
): NativeSupervisorFixtureChild {
  const child = launchFramedChild(entry, env) as NativeSupervisorFixtureChild;
  const ipcChannel = transportFactory?.(child) ?? childChannel(child);
  child.ipcChannel = ipcChannel;
  child.stop = () => stopSupervisorChild(child);
  pipeSupervisorStreamsToParent(child);
  return child;
}
