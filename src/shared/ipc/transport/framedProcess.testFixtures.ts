import { resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import { childChannel, launchFramedChild } from "./framedChild";
import type { FramedIpcSendCallback, FramedIpcChannel } from "./framedIpcTransport";

// Generated .cjs peers use the same frame codec and private descriptor as
// production, including the version handshake and response callbacks.
export const framedPeerPrelude = `const {FramedIpcTransport} = require(${JSON.stringify(resolve("src/shared/ipc/transport/framedIpcTransport.ts"))});
const channel = new FramedIpcTransport(new (require("node:net").Socket)({fd:3,readable:true,writable:true}),{role:"supervisor"});
`;

/** Generated managed supervisors consume their one-use endpoint from stdin. */
export const managedSupervisorPrelude = `const {supervisorChannel} = require(${JSON.stringify(resolve("src/shared/ipc/transport/supervisorChannel.ts"))});
const channel = supervisorChannel();
`;

const channels = new WeakMap<ChildProcess, FramedIpcChannel>();
export function launchFramedFixture(entry: string, env: NodeJS.ProcessEnv = process.env) {
  const child = launchFramedChild(resolve(entry), {
    ...env,
    NODE_OPTIONS: [
      env.NODE_OPTIONS,
      "--disable-warning=ExperimentalWarning",
      "--import",
      JSON.stringify(resolve("src/backend/backendChildProcessRegister.mjs")),
    ]
      .filter(Boolean)
      .join(" "),
  });
  const channel = childChannel(child);
  channels.set(child, channel);
  channel.onMessage((message) => child.emit("message", message));
  return child;
}
export function sendFramedFixture(
  child: ChildProcess,
  message: unknown,
  callback?: FramedIpcSendCallback,
) {
  const channel = channels.get(child);
  if (!channel) throw new Error("Unregistered fixture");
  return channel.send(message, callback);
}
