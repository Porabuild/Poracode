import type { RemoteAccessBindMode } from "./config";

export const REMOTE_MDNS_ENV = "PORACODE_REMOTE_MDNS";

export interface MdnsAdvertisement {
  readonly desktopId: string;
  readonly label: string;
  /** The advertised endpoint host (never a wildcard bind host). */
  readonly host: string;
  readonly port: number;
  /** Leaf-certificate SHA-256 hex (no `sha256:` prefix). Omitted on a
   * plaintext listener — and a plaintext listener never advertises. */
  readonly tlsFingerprint: string;
}

export interface MdnsAdvertiser {
  start(): void;
  stop(): Promise<void>;
}

interface MdnsAdvertiserOptions {
  invoke(
    op: "host.mdns.start" | "host.mdns.stop",
    params: Record<string, unknown>,
  ): Promise<unknown>;
  onError(error: unknown): void;
}

/**
 * The single advertise decision. Default policy: advertise only when TLS
 * material is configured AND the bind is a beyond-loopback mode (`lan` or
 * `tailnet`); `loopback` never advertises — a loopback endpoint is useless to
 * other devices and advertising it would just be noise. The env override
 * (`PORACODE_REMOTE_MDNS`) wins in both directions.
 */
export function shouldAdvertiseMdns(input: {
  readonly mode: RemoteAccessBindMode;
  readonly tlsConfigured: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly advertise: boolean; readonly reason: string } {
  const raw = input.env?.[REMOTE_MDNS_ENV]?.trim().toLowerCase();
  if (raw === "0" || raw === "false") {
    return { advertise: false, reason: `${REMOTE_MDNS_ENV}=${raw} disables advertising` };
  }
  if (raw === "1" || raw === "true") {
    if (!input.tlsConfigured) {
      return {
        advertise: false,
        reason: `${REMOTE_MDNS_ENV}=${raw} but no TLS material is configured`,
      };
    }
    return { advertise: true, reason: `${REMOTE_MDNS_ENV}=${raw} forces advertising` };
  }
  if (!input.tlsConfigured) {
    return {
      advertise: false,
      reason: "the listener is plaintext; only TLS-configured hosts advertise",
    };
  }
  if (input.mode === "loopback") {
    return { advertise: false, reason: "the loopback bind is not discoverable by other devices" };
  }
  return {
    advertise: true,
    reason: `TLS-configured ${input.mode} bind advertises for native pairing discovery`,
  };
}

/** Keep start and retirement ordered on the same host generation. */
export function createMdnsAdvertiser(
  advertisement: MdnsAdvertisement,
  options: MdnsAdvertiserOptions,
): MdnsAdvertiser {
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  return {
    start() {
      if (starting || stopping) return;
      starting = (async () => {
        try {
          await options.invoke("host.mdns.start", { ...advertisement });
        } catch (error) {
          options.onError(error);
        }
      })();
    },
    stop() {
      return (stopping ??= (async () => {
        if (!starting) return;
        await starting;
        await options.invoke("host.mdns.stop", {});
      })());
    },
  };
}
