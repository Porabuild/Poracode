import { DEFAULT_TOKEN_EXCHANGE_RATE_LIMIT } from "./security";
import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { recordHandlerTiming } from "@/shared/diagnostics/handlerTimingObservations";
import type { RemoteHttpRouteId } from "@/shared/remote/contract";
import { REMOTE_HTTP_ROUTES } from "@/shared/remote/contract";
import {
  RemoteHttpError,
  parseBearerAuthorizationHeader,
  type AuthenticatedRemoteSession,
} from "../auth";
import type { IngressReadClass, IngressWorkClass } from "../remoteAccessServerTypes";
import type { ForwardOriginIdentity } from "../portForward/forwardOriginIdentity";
import {
  buildLocalPairingIconSvg,
  buildLocalPairingManifestJson,
  buildLocalPairingPageHtml,
  buildLocalPairingServiceWorkerJs,
} from "../pairingPage";
import type { RemoteServerContext } from "./context";
import { writeError, writeHtml, writeText } from "./httpResponses";
import type { HttpRouteCall } from "./httpRouteHandlers";
import { auditRouteEvent, ROUTE_HANDLERS } from "./httpRouteHandlers";
import { REMOTE_PROTOCOL_VERSION_HEADER } from "@/shared/remote";
import { buildMcpAppCsp, MCP_APP_SANDBOX_HTML, MCP_APP_SANDBOX_PATH } from "@/shared/mcpAppSandbox";

export function threadIdFromPath(pathname: string, suffix: string): string | null {
  if (!pathname.startsWith("/api/threads/") || !pathname.endsWith(suffix)) {
    return null;
  }
  const raw = pathname.slice("/api/threads/".length, pathname.length - suffix.length);
  if (!raw) return null;
  if (raw.includes("/")) return null;
  try {
    const threadId = decodeURIComponent(raw);
    return threadId.includes("/") ? null : threadId;
  } catch {
    return null;
  }
}

type Match = {
  rateLimited?: boolean;
  writer?: boolean;
  id: string;
  params: Record<string, string>;
  bearer?: { sessionId: string } | { error: { code: string; message: string; status: number } };
};
type ManagedMatch = {
  asset?: { relativePath: string } | null;
  redirect?: boolean;
  route: Match | null;
  security: import("../managedRoutes").RequestAdmission;
};
const routesById = new Map<string, (typeof REMOTE_HTTP_ROUTES)[number]>(
  REMOTE_HTTP_ROUTES.map((route) => [route.id, route]),
);
export async function handleHttp(
  ctx: RemoteServerContext,
  req: IncomingMessage,
  res: ServerResponse,
  forwardOrigin: ForwardOriginIdentity | null = ctx.options.forwardOrigin ?? null,
  workClass: IngressWorkClass = "bulk",
  readClass: IngressReadClass = "normal",
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", ctx.requireInfo().httpBaseUrl);
    const method = req.method ?? "";
    const authorization = req.headers.authorization;
    const accessToken = parseBearerAuthorizationHeader(
      Array.isArray(authorization) ? authorization[0] : authorization,
    );
    const admission = (await ctx.options.managedRouteDispatch!("match", {
      method,
      path: url.pathname,
      generation: req.headers[REMOTE_PROTOCOL_VERSION_HEADER],
      accept: req.headers.accept ?? "",
      accessToken,
      security: ctx.security.managedSecurityPolicy(req),
      ...(method === "POST" && url.pathname === "/oauth/token"
        ? {
            exchangeLimit: {
              ...(ctx.options.tokenExchangeRateLimit ?? DEFAULT_TOKEN_EXCHANGE_RATE_LIMIT),
              forwardedFor: req.headers["x-forwarded-for"] ?? "",
            },
          }
        : {}),
    })) as ManagedMatch;
    const checks = ctx.security.admittedRequest(req, admission.security);
    const corsAllowed = checks.applyCors(req, res);
    if (method === "OPTIONS") {
      res.writeHead(corsAllowed ? 204 : 403);
      res.end();
      return;
    }
    if (!corsAllowed)
      throw new RemoteHttpError("origin_not_allowed", "Remote origin is not allowed.", 403);
    checks.enforceHostHeader(req);
    const matched = admission.route;
    if (matched?.rateLimited)
      throw new RemoteHttpError(
        "rate_limited",
        "Too many remote access attempts. Try again shortly.",
        429,
      );
    if (req.method === "GET" && url.pathname === MCP_APP_SANDBOX_PATH) {
      let csp: unknown;
      const policy = url.searchParams.get("csp");
      if (policy && policy.length <= 8192) {
        try {
          csp = JSON.parse(policy);
        } catch {
          // Malformed policy grants no external network access.
        }
      }
      res.setHeader("content-security-policy", buildMcpAppCsp(csp));
      res.setHeader(
        "permissions-policy",
        "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()",
      );
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("cache-control", "no-store");
      writeHtml(res, 200, MCP_APP_SANDBOX_HTML);
      return;
    }
    if (admission.redirect) {
      res.writeHead(308, { location: `/${url.search}` });
      res.end();
      return;
    }
    // D2: the bundled web client is the entry whenever the install layout
    // ships it; the pairing page is the truthful API-only fallback when it does
    // not. Static reads accept HEAD too (headers-only); the pairing fallbacks
    // below stay GET-only, exactly as before.
    const entry = url.pathname === "/" || url.pathname === "/index.html";
    if (entry) {
      if (req.method === "GET" && ctx.options.devWebAppUrl) {
        const target = new URL(ctx.options.devWebAppUrl);
        target.pathname = "/";
        for (const [key, value] of url.searchParams) target.searchParams.set(key, value);
        target.searchParams.set("host", ctx.requireInfo().httpBaseUrl);
        res.writeHead(302, { location: target.toString() });
        res.end();
        return;
      }
    }
    if (admission.asset && (await ctx.options.listener!.serveAsset(req, res, admission.asset)))
      return;
    if (entry && req.method === "GET") {
      writeHtml(
        res,
        200,
        buildLocalPairingPageHtml({
          httpBaseUrl: ctx.requireInfo().httpBaseUrl,
          ...(ctx.options.tls?.fingerprint ? { certFingerprint: ctx.options.tls.fingerprint } : {}),
        }),
      );
      return;
    }
    // Bundled build first, pairing artifact only when the install has no web
    // client. A bundled build must never be shadowed by the fallback pairing
    // manifest/service worker/icon.
    if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
      writeText(res, 200, buildLocalPairingManifestJson(), "application/manifest+json");
      return;
    }
    if (req.method === "GET" && url.pathname === "/service-worker.js") {
      res.setHeader("cache-control", "no-cache, no-store, must-revalidate");
      writeText(
        res,
        200,
        buildLocalPairingServiceWorkerJs(ctx.options.appVersion),
        "application/javascript; charset=utf-8",
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/app-icon.svg") {
      writeText(res, 200, buildLocalPairingIconSvg(), "image/svg+xml; charset=utf-8");
      return;
    }

    // Native admission ran before any static or API dispatch. Every API route
    // below consumes that same route match and authenticated bearer result.
    if (matched) {
      const { params } = matched;
      const route = routesById.get(matched.id);
      if (!route || route.method !== method) throw new Error("Invalid managed route selection.");
      const handler = ROUTE_HANDLERS[route.id as RemoteHttpRouteId];
      let bearerToken: string | null = null;
      let session: AuthenticatedRemoteSession | null = null;
      // B3: the authenticated principal whose post-auth budgets cover this
      // request. Procedure-defined routes keep their handler-owned scope
      // resolution but still resolve the session for principal accounting;
      // ticket-only callers stay bounded by the transport semaphore alone.
      let principalId: string | null = null;
      if (route.auth === "bearer" || route.auth === "bearer-or-query") {
        const required = route.auth === "bearer" && route.scopeResolution !== "procedure-defined";
        if (!matched.bearer) throw new Error("Native route admission missing.");
        if ("error" in matched.bearer) {
          const { code, message, status } = matched.bearer.error;
          if (required) throw new RemoteHttpError(code, message, status);
        } else {
          // An intervening revocation or token rotation must still win over
          // the reply. Never attribute a request to a different generation.
          const authenticated = ctx.security.requireBearerSession(
            req,
            route.scopeResolution === "procedure-defined" ? [] : route.scopes,
          );
          if (authenticated.session.sessionId !== matched.bearer.sessionId)
            throw new RemoteHttpError("invalid_access_token", "Invalid access token.", 401);
          principalId = authenticated.session.sessionId;
          if (route.scopeResolution !== "procedure-defined") {
            bearerToken = authenticated.token;
            session = authenticated.session;
          }
        }
      }
      // A stale owner must never silently admit a write as an unversioned read.
      if (route.requiresCurrentProtocol === true && matched.writer !== true)
        throw new Error("Missing native writer admission.");
      const call: HttpRouteCall = {
        directLoopbackPeer: admission.security.directLoopbackPeer,
        ctx,
        req,
        res,
        url,
        forwardOrigin,
        bearerToken,
        session,
        readClass,
        params,
      };
      if (route.audit.kind !== false) {
        auditRouteEvent({ ctx, session }, route.audit.kind, {
          route: route.id,
          method: route.method,
          path: route.path,
        });
      }
      // B3: non-waiting per-principal admission after authentication. The
      // lease is released only when the handler settles, so a client that
      // disconnects mid-request cannot free its quota while the work runs.
      const lease = principalId
        ? ctx.principalAdmission.tryAdmitWork(principalId, workClass)
        : null;
      const handlerStartedAt = performance.now();
      try {
        await handler(call);
      } finally {
        // Opt-in evidence only (no-op unless perf diagnostics are recording):
        // pairs with the process sampler's event-loop-delay window so a stall
        // can be attributed to the handler(s) that ran during it.
        recordHandlerTiming(`route:${route.id}`, performance.now() - handlerStartedAt);
        lease?.release();
      }
      return;
    }
    writeError(res, new RemoteHttpError("not_found", "Remote endpoint not found.", 404));
  } catch (error) {
    writeError(res, error);
  }
}
