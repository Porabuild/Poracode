import { REMOTE_PROCEDURE_SPECS, REMOTE_PROTOCOL_VERSION_HEADER_VALUE } from "@/shared/remote";
import { bindManagedHost } from "@/host/managedHost";
import { REMOTE_HTTP_ROUTES } from "@/shared/remote/contract";

/** Bind the route table once to this owner generation. Every later lookup uses
 * the same private writer pipe and cannot cross a profile restart. */
export async function bindRemoteManagedRoutes(root: string) {
  const invoke = bindManagedHost(root);
  await invoke("host.route.register", {
    generation: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    procedures: Object.fromEntries(
      Object.entries(REMOTE_PROCEDURE_SPECS).map(([name, spec]) => [name, spec.scope]),
    ),
    routes: REMOTE_HTTP_ROUTES.map((route) => ({
      id: route.id,
      writer: route.requiresCurrentProtocol === true,
      method: route.method,
      path: route.path,
      ...(route.auth === "bearer" || route.auth === "bearer-or-query"
        ? { bearer: route.scopeResolution === "procedure-defined" ? [] : route.scopes }
        : {}),
    })),
  });
  return async (
    op: "register" | "match" | "target" | "procedure",
    params: Record<string, unknown>,
  ) => invoke(`host.route.${op}`, params);
}

export type RequestAdmission = {
  allowed: boolean;
  originAllowed: boolean;
  hostAllowed: boolean;
  corsOrigin: string | null;
  directLoopbackPeer: boolean;
};
export type ManagedRequestTarget = { security: RequestAdmission } & (
  | {
      kind: "primary";
      socket?:
        | { sessionId: string; capabilities: import("./auth").SocketCapabilities }
        | { error: { code: string; message: string; status: number } };
    }
  | { kind: "match"; environmentId: string; rawChildPath: string; rawQuery: string }
  | { kind: "invalid"; reason: "shape" | "traversal" }
  | { kind: "other" }
);

export async function parseManagedRequestTarget(
  dispatch: NonNullable<
    import("./remoteAccessServerTypes").RemoteAccessServerOptions["managedRouteDispatch"]
  >,
  target: string,
  method: string,
  security: Record<string, unknown>,
  allowPrimary = false,
): Promise<ManagedRequestTarget> {
  return (await dispatch("target", {
    target,
    method,
    security,
    allowPrimary,
  })) as ManagedRequestTarget;
}
