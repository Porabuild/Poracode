import type { Socket } from "node:net";
import type { Server } from "node:http";
import { ManagedListener } from "@/shared/host/remote/managedListener";
import { NativeShellListeners } from "@/shared/host/nativeShellListeners";

// A profile-independent native listener owner accepts up to eight services.
// Release it after its final service drains, including after a failed bind.
interface Group {
  owner: NativeShellListeners;
  users: number;
}
const groups = new Set<Group>();
function reserve(): Group {
  let group = [...groups].find((item) => item.users < 8);
  if (!group) {
    group = { owner: new NativeShellListeners(), users: 0 };
    groups.add(group);
  }
  group.users++;
  return group;
}

export class NativeHttpListener {
  private current?: { group: Group; listener: ManagedListener } | undefined;
  private pending?: Promise<number> | undefined;
  private closing?: Promise<void>;
  private readonly channels = new Set<Socket>();
  private readonly track = (socket: Socket) => {
    this.channels.add(socket);
    socket.once("close", () => this.channels.delete(socket));
  };
  constructor(private readonly server: Server) {}

  async listen(port: number, host: "127.0.0.1" | "0.0.0.0"): Promise<number> {
    if (this.current || this.closing) throw new Error("Listener already active or closed.");
    const wsl = process.platform === "win32" && host === "0.0.0.0" && port === 0;
    if (host !== "127.0.0.1" && !wsl) throw new Error("Invalid supervisor listener address.");
    const group = reserve();
    const listener = new ManagedListener(group.owner);
    this.current = { group, listener };
    this.server.on("applicationChannel", this.track);
    const service = this;
    try {
      this.pending = listener.bind({
        server: this.server,
        tls: null,
        get stopping() {
          return Boolean(service.closing);
        },
        options: { host, port, plaintextLanAcknowledged: wsl },
      });
      const actual = await this.pending;
      if (this.closing) throw new Error("Listener closed during startup.");
      return actual;
    } catch (error) {
      if (!this.closing) await this.release();
      throw error;
    } finally {
      this.pending = undefined;
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.shutdown());
  }

  private async shutdown() {
    await this.pending?.catch(() => undefined);
    await this.release();
  }

  private async release() {
    const current = this.current;
    if (!current) return;
    this.current = undefined;
    const { listener, group } = current;
    // Leave time for final responses (e.g. OAuth redirects), then release
    // the private pipe even if an upstream handler never completes.
    const deadline = setTimeout(() => {
      for (const channel of this.channels) channel.destroy();
    }, 1_000);
    deadline.unref();
    try {
      await listener.close();
    } finally {
      clearTimeout(deadline);
      this.server.off("applicationChannel", this.track);
      if (--group.users === 0) {
        groups.delete(group);
        await group.owner.close();
      }
    }
  }
}
