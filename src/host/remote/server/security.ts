import {
  isChromeExtensionOrigin,
  resolveChromeSidebarExtensionIds,
} from "@/shared/chromeSidebarProtocol";
import { isIP } from "node:net";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { RequestAdmission } from "../managedRoutes";
import {
  REMOTE_COMMAND_ID_HEADER,
  REMOTE_PROJECT_COMMAND_RESULT_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER,
  type RemoteAccessScope,
} from "@/shared/remote";
import {
  ENVIRONMENT_AUTH_AUTHORITY_HEADER,
  ENVIRONMENT_AUTHORIZATION_HEADER,
} from "@/shared/environments";
import { remoteTrustedProxyAddresses } from "../config";
import { hasRelayLoopbackHopMarker } from "./relayHopSecret";
import { socketMatchesTrustedProxy } from "./trustedProxy";
import {
  parseBearerAuthorizationHeader,
  RemoteHttpError,
  type AuthenticatedRemoteSession,
  type RemoteAuthAuthority,
} from "../auth";
import type { RemoteAccessServerOptions } from "../RemoteAccessServer";

// Webview origins trusted for CORS. The `capacitor://` and `ionic://` schemes
// exist solely for backward compatibility with the retired Capacitor mobile
// shell, which may still be installed on a user's device. Capacitor itself is
// fully removed from this repository and must not be reintroduced.
const NATIVE_WEBVIEW_ORIGINS = new Set([
  "capacitor://localhost",
  "ionic://localhost",
  "http://localhost",
  "https://localhost",
]);

export const DEFAULT_TOKEN_EXCHANGE_RATE_LIMIT = {
  maxAttempts: 20,
  windowMs: 5 * 60 * 1000,
} as const;

export function normalizeHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export { RELAY_LOOPBACK_HOP_HEADER, hasRelayLoopbackHopMarker } from "./relayHopSecret";

/**
 * Headers a reverse proxy or tunnel stamps when dialing on someone else's
 * behalf. Presence alone is the claim — a direct local dial never carries one,
 * and a genuine local client that sends one only downgrades itself — so any of
 * these disqualifies locality regardless of the trusted-proxy configuration
 * (which only covers proxies the operator knew to declare).
 */
const PROXY_FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;

/** Whether the request carries any proxy-forwarding claim (single or array form). */
export function hasProxyForwardingHeaders(req: { readonly headers: IncomingHttpHeaders }): boolean {
  return PROXY_FORWARDING_HEADERS.some((header) => req.headers[header] !== undefined);
}

/**
 * The ONE trusted-proxy allow-list resolver: explicit server options win,
 * `PORACODE_REMOTE_TRUSTED_PROXIES` is the shared fallback (the standalone
 * server seeds it from `--trusted-proxies`; the embedded server reads the
 * environment directly). Resolved per request so every gate — rate limiting
 * and the direct-loopback locality gates alike — sees the same list.
 */
export function resolvedTrustedProxies(options: {
  readonly trustedProxies?: readonly string[] | undefined;
}): readonly string[] {
  return options.trustedProxies ?? remoteTrustedProxyAddresses();
}

/**
 * Keys the rate-limit bucket on the real visitor. Behind the relay, every
 * request arrives from loopback (`relayHost` proxies to the server's own
 * loopback port), which would collapse all remote devices into one shared
 * bucket and defeat per-client throttling.
 *
 * `X-Forwarded-For` is honored only when the request carries this process's
 * relay hop secret (the in-process adapter stamps it) or the socket matches
 * `PORACODE_REMOTE_TRUSTED_PROXIES` (exact address or CIDR). A client-set
 * hop marker is stripped at ingress and never grants a budget (V6 A.6).
 */
export function resolveRateLimitClient(
  req: { headers: IncomingHttpHeaders; socket: { remoteAddress?: string | undefined } },
  trustedProxies: readonly string[] = [],
): string {
  const remoteAddress = req.socket.remoteAddress ?? "unknown";
  const mayTrustXff =
    hasRelayLoopbackHopMarker(req) ||
    socketMatchesTrustedProxy(req.socket.remoteAddress, trustedProxies);
  if (!mayTrustXff) return remoteAddress;
  const forwarded = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? ""))
    .split(",")
    .map((hop) => unbracketForwardedHop(hop.trim()))
    .filter((hop) => hop.length > 0);
  // Walk from the nearest hop outward and stop at the first address that is
  // not itself a trusted proxy. The leftmost entry is whatever the client
  // sent before any proxy appended to it, so keying on it would let a
  // client mint a fresh bucket per request and bypass the limits.
  // When every hop is itself trusted, the nearest entry is still the one our
  // own proxy appended; the leftmost would again be client-chosen.
  const visitor = hops.findLast((hop) => !socketMatchesTrustedProxy(hop, trustedProxies));
  return visitor ?? hops.at(-1) ?? remoteAddress;
}

/** `[2001:db8::1]` or `[2001:db8::1]:443` → `2001:db8::1`, so bracketed IPv6
 * hops compare against trusted-proxy entries like socket addresses do. */
function unbracketForwardedHop(hop: string): string {
  if (!hop.startsWith("[")) return hop;
  const end = hop.indexOf("]");
  return end > 1 ? hop.slice(1, end) : hop;
}

function normalizeCorsOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "null") return null;
  try {
    const url = new URL(trimmed);
    if (url.origin !== "null") return url.origin;
    if (url.protocol === "capacitor:" || url.protocol === "ionic:") {
      return `${url.protocol}//${url.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

/** State + accessors the security helpers need from the orchestrator. */
export interface SecurityContext {
  /** The advertised HTTP base URL once the server has started (the CORS key). */
  getHttpBaseUrl(): string | undefined;
  /**
   * The local (this listener's) base URL once the server has started — carries
   * the actual bound port even when the advertised origin is a reverse proxy.
   */
  getLocalHttpBaseUrl(): string | undefined;
  getDirectHttpBaseUrls(): readonly string[];
  readonly options: RemoteAccessServerOptions;
  readonly auth: RemoteAuthAuthority;
}

/** Projects the trusted listener configuration and applies native decisions. */
export class RemoteServerSecurity {
  /**
   * Cached Host-header allowlist (Gate 6 item 4.7), keyed on the advertised
   * base URL — the only input that changes after startup.
   */
  private allowedHostForms: { key: string | undefined; forms: AllowedHostForms } | null = null;

  constructor(private readonly ctx: SecurityContext) {}

  /**
   * The resolved client address used by the pre-auth fairness bound (B3) and
   * the rate limiter: relay-hop / trusted-proxy aware, and never treated as
   * identity for authentication or post-auth accounting.
   */
  resolveClientAddress(req: IncomingMessage): string {
    return resolveRateLimitClient(req, resolvedTrustedProxies(this.ctx.options));
  }

  private prepareCorsHeaders(res: ServerResponse): void {
    res.setHeader(
      "Access-Control-Allow-Headers",
      // Fixed allow-list, never a reflection of `Access-Control-Request-Headers`.
      // The C1 parent proxy credential travels in its own reserved header
      // (never `Authorization`, which stays the child's bearer), so browser
      // preflights on the environment data plane must be allowed to send it.
      // The bounded project-command declaration is an ordinary request header
      // too: `window.fetch` cannot send it (directly or through the parent
      // proxy) unless a preflight names it here. The writer-generation header
      // (remote 13) is the same class: the PWA attaches it to every
      // authenticated non-GET request, and every writer route refuses without
      // it, so a preflight that cannot name it would refuse every mutation.
      `authorization, content-type, ${REMOTE_COMMAND_ID_HEADER}, ` +
        `${ENVIRONMENT_AUTHORIZATION_HEADER}, ${REMOTE_PROJECT_COMMAND_RESULT_HEADER}, ` +
        REMOTE_PROTOCOL_VERSION_HEADER,
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    // C1 R1: the parent's auth-authority marker is a response header the
    // browser client must be able to read off a failed proxied request;
    // `window.fetch` cannot see non-exposed response headers. `Vary` already
    // carries `Origin` below, and the marker is emitted by the parent only.
    res.setHeader("Access-Control-Expose-Headers", ENVIRONMENT_AUTH_AUTHORITY_HEADER);
    // An absent Origin is a distinct cache variant too (native vs browser).
    res.setHeader("Vary", "Origin");
  }

  /** Bind the native decision to the original request only. The environment
   * gateway must never authorize the child's bearer as a parent credential. */
  admittedRequest(request: IncomingMessage, decision: RequestAdmission) {
    return {
      applyCors: (req: IncomingMessage, res: ServerResponse) => {
        if (req !== request) throw new Error("Admission belongs to a different request.");
        this.prepareCorsHeaders(res);
        if (!decision.originAllowed) {
          const pending = this.advertisedEndpointPendingError();
          if (pending) throw pending;
          return false;
        }
        if (decision.corsOrigin) {
          res.setHeader("Access-Control-Allow-Origin", decision.corsOrigin);
          if (req.method === "OPTIONS") res.setHeader("Access-Control-Max-Age", "600");
        }
        return true;
      },
      enforceHostHeader: (req: IncomingMessage) => {
        if (req !== request || !decision.hostAllowed) throw this.hostHeaderRejection();
      },
    };
  }

  private originCache?: { key: string | undefined; origins: readonly string[] };

  /** Server-owned security inputs for the single native route/admission call. */
  managedSecurityPolicy(req: IncomingMessage): Record<string, unknown> {
    const rawOrigin = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    const key = this.ctx.getHttpBaseUrl();
    const forms = this.resolveAllowedHostForms();
    if (!this.originCache || this.originCache.key !== key) {
      const origins = new Set(NATIVE_WEBVIEW_ORIGINS);
      for (const value of [
        key,
        ...this.ctx.getDirectHttpBaseUrls(),
        this.ctx.options.tailscaleHttpBaseUrl,
        this.ctx.options.pairingAppUrl,
        this.ctx.options.devWebAppUrl,
        ...(this.ctx.options.trustedCorsOrigins ?? []),
      ]) {
        const normalized = value && normalizeCorsOrigin(value);
        if (normalized) origins.add(normalized);
      }
      this.originCache = { key, origins: [...origins] };
    }
    const relay = this.ctx.options.getRelayPublicOrigin?.();
    const relayOrigin = relay && normalizeCorsOrigin(relay);
    const origins = this.originCache.origins;
    return {
      origin: rawOrigin ?? "",
      canonicalOrigin: rawOrigin ? normalizeCorsOrigin(rawOrigin) : null,
      host: host ?? "",
      peer: req.socket.remoteAddress ?? "",
      peerPresent: req.socket.remoteAddress !== undefined,
      forwardingHeaders: hasProxyForwardingHeaders(req),
      relayHop: hasRelayLoopbackHopMarker(req),
      trustedProxies: resolvedTrustedProxies(this.ctx.options),
      chromeExtensionOrigin:
        !!rawOrigin &&
        isChromeExtensionOrigin(rawOrigin, resolveChromeSidebarExtensionIds(process.env)),
      allowedOrigins: relayOrigin ? [...origins, relayOrigin] : origins,
      hostnames: [...forms.hostnames],
      hostnamePorts: Object.fromEntries(forms.hostnamePorts),
      localPort: forms.localPort,
    };
  }

  private advertisedEndpointPendingError(): RemoteHttpError | null {
    return this.ctx.options.isAdvertisedEndpointPending?.()
      ? new RemoteHttpError(
          "host_starting",
          "The remote access endpoint is still starting. Retry shortly.",
          503,
          1_000,
        )
      : null;
  }

  private hostHeaderRejection(): RemoteHttpError {
    return (
      this.advertisedEndpointPendingError() ??
      new RemoteHttpError("host_not_allowed", "Request host is not allowed for this server.", 403)
    );
  }

  requireBearer(req: IncomingMessage, scopes: readonly RemoteAccessScope[]): string {
    return this.requireBearerSession(req, scopes).token;
  }

  /**
   * Bearer authentication that also hands back the authenticated session, so
   * the dispatcher can attach it to the route call (audit trail, per-session
   * decisions) without re-hashing the token. Same checks as
   * {@link requireBearer}.
   */
  requireBearerSession(req: IncomingMessage, scopes: readonly RemoteAccessScope[]) {
    const token = this.bearerToken(req);
    return { token, session: this.ctx.auth.authenticateBearerToken(token, scopes) };
  }

  private bearerToken(req: IncomingMessage) {
    const header = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    const token = parseBearerAuthorizationHeader(header);
    if (!token) {
      throw new RemoteHttpError("missing_access_token", "Missing access token.", 401);
    }
    return token;
  }

  private resolveAllowedHostForms(): AllowedHostForms {
    const key = this.ctx.getHttpBaseUrl();
    let cache = this.allowedHostForms;
    if (!cache || cache.key !== key) {
      const localPort = portOf(this.ctx.getLocalHttpBaseUrl());
      const hostnames = new Set<string>();
      const hostnamePorts = new Map<string, number[]>();
      const addHostnameForm = (rawOrigin: string | undefined, includeDefaultPort: boolean) => {
        if (!rawOrigin) return;
        try {
          const origin = new URL(rawOrigin);
          const hostname = origin.hostname.toLowerCase();
          if (!hostname || isIP(hostname) !== 0 || hostname === "localhost") return;
          if (hostnames.has(hostname)) return;
          hostnames.add(hostname);
          const ports = new Set<number>();
          if (localPort !== null) ports.add(localPort);
          if (origin.port !== "") ports.add(Number(origin.port));
          // A proxied origin advertised without an explicit port is reached
          // with the scheme's default port (https → 443); a Host header that
          // spells it out must still be admitted.
          else if (includeDefaultPort && origin.protocol === "https:") ports.add(443);
          else if (includeDefaultPort && origin.protocol === "http:") ports.add(80);
          hostnamePorts.set(hostname, [...ports]);
        } catch {
          // A malformed advertised origin contributes nothing.
        }
      };
      addHostnameForm(
        this.ctx.options.advertisedHost ? `http://${this.ctx.options.advertisedHost}` : undefined,
        false,
      );
      // The host-owned advertised endpoint may change after the listener is
      // ready (for example when Tailscale Serve finishes). This URL is derived
      // by the server itself, and the cache key above invalidates this form on
      // publication; client input never adds a trusted host.
      addHostnameForm(key, true);
      addHostnameForm(this.ctx.options.advertisedBaseUrl, true);
      addHostnameForm(this.ctx.options.tailscaleHttpBaseUrl, true);
      cache = { key, forms: { localPort, hostnames, hostnamePorts } };
      this.allowedHostForms = cache;
    }
    return cache.forms;
  }
}

/** Port the listener is actually bound to, parsed from the local base URL. */
function portOf(baseUrl: string | undefined): number | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    return parsed.port === "" ? null : Number(parsed.port);
  } catch {
    return null;
  }
}

/** The cached Host-header allowlist: bound port plus advertised hostname forms. */
interface AllowedHostForms {
  readonly localPort: number | null;
  readonly hostnames: ReadonlySet<string>;
  readonly hostnamePorts: ReadonlyMap<string, readonly number[]>;
}
