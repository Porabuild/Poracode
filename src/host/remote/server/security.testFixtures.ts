import type { IncomingHttpHeaders } from "node:http";
import { socketMatchesTrustedProxy } from "./trustedProxy";
import { hasProxyForwardingHeaders, hasRelayLoopbackHopMarker } from "./security";
/**
 * The ONE socket-address loopback classifier for peer-gating (deep-review
 * consolidation: httpRouteHandlers, security, and desktopInternalStream each
 * kept a slightly divergent copy). `undefined` means no socket address was
 * reported (never admit); an empty address is a unix-domain socket (local by
 * construction).
 */
export function isLoopbackSocketAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const normalized = address.trim().toLowerCase();
  if (normalized === "") return true;
  if (normalized === "::1" || normalized === "[::1]") return true;
  const mapped = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  const host = mapped.startsWith("[") ? mapped.slice(1, mapped.indexOf("]")) : mapped;
  return host === "127.0.0.1" || host.startsWith("127.");
}

/** The request slice the direct-loopback peer classifier reads. */
export interface DirectLoopbackPeerRequest {
  readonly headers: IncomingHttpHeaders;
  readonly socket: { readonly remoteAddress?: string | undefined };
}

/**
 * Whether the request is a DIRECT loopback peer: socket address loopback AND
 * no proxied-dial marker. The relay adapter connects from loopback, which
 * alone would make every remote visitor 'local' to address-based gates; a
 * configured trusted proxy (or a request advertising forwarding via
 * `X-Forwarded-For` / `Forwarded` / `X-Real-IP`) hides the real visitor behind
 * that same loopback socket — all three fail closed here.
 */
export function isDirectLoopbackPeer(
  req: DirectLoopbackPeerRequest,
  trustedProxies: readonly string[] = [],
): boolean {
  return (
    isLoopbackSocketAddress(req.socket.remoteAddress) &&
    !hasRelayLoopbackHopMarker(req) &&
    !socketMatchesTrustedProxy(req.socket.remoteAddress, trustedProxies) &&
    !hasProxyForwardingHeaders(req)
  );
}
