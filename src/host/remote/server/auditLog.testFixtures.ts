import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import {
  RemoteAuditLog as Queue,
  remoteAuditLogPath,
  type AuditRotation,
  type RemoteAuditLogWrite,
} from "./auditLog";
export * from "./auditLog";

// Isolated file tests use the same native writer without opening a database.
const write: RemoteAuditLogWrite = (path, chunk, rotation) =>
  new Promise((resolve, reject) => {
    const binary = tryResolveHostdBinary();
    if (!binary) throw new Error("Missing audit writer");
    const child = spawn(binary, ["--drain-audit-v1", dirname(path)], {
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let error = "";
    child.stderr.on("data", (data) => {
      error += String(data);
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(error));
    });
    child.stdin.end(JSON.stringify({ ...rotation, chunk }));
  });
export class RemoteAuditLog extends Queue {
  constructor(path: string, rotation?: AuditRotation, options?: { write?: RemoteAuditLogWrite }) {
    super(path, rotation, options?.write ?? write);
  }
}
export function createRemoteAuditLog(root: string) {
  return new RemoteAuditLog(remoteAuditLogPath(root));
}
