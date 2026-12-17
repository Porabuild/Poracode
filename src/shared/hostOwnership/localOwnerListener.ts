import type { Server } from "node:http";
import { ManagedListener } from "@/shared/host/remote/managedListener";
import { NativeShellListeners } from "@/shared/host/nativeShellListeners";
import { HttpServerConnections } from "@/shared/httpServerConnections";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";

export class LocalOwnerListener {
  private readonly owner = new NativeShellListeners();
  private readonly listener = new ManagedListener(this.owner);
  private readonly channels: HttpServerConnections;
  private closing?: Promise<void>;
  constructor(
    private readonly server: Server,
    private readonly kind: "control" | "adoption",
  ) {
    this.channels = new HttpServerConnections(server);
  }
  async listen(): Promise<number> {
    if (this.closing) throw new Error("Local listener is closed.");
    const service = this;
    try {
      return await this.listener.bind({
        server: this.server,
        tls: null,
        localOwner: this.kind,
        get stopping() {
          return Boolean(service.closing);
        },
        options: { host: "127.0.0.1", port: 0, plaintextLanAcknowledged: false },
      });
    } catch (error) {
      await this.close(0);
      throw error;
    }
  }
  close(graceMs: number): Promise<void> {
    return (this.closing ??= (async () => {
      try {
        await joinRuntimeShutdown([
          () => this.channels.close(graceMs),
          () => this.listener.close(),
        ]);
      } finally {
        await this.owner.close();
      }
    })());
  }
}
