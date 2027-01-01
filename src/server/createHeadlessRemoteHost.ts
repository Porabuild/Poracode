import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { awaitProcessTermination } from "@/shared/awaitProcessTermination";
import { resolveBundledWebClientDir } from "@/shared/host/remote/bundledWebClient";
import {
  remoteAccessAdvertisedHost,
  remoteAccessHost,
  remoteAccessPort,
} from "@/shared/host/remote/config";
import {
  HOST_ADMIN_PAIRING_DEFAULT_TTL_MS,
  hostAdminRequest,
  type HostAdminCommand,
} from "@/shared/hostAdminProtocol";
import { callHostControl } from "@/shared/hostOwnership/hostControlClient";
import { readHostOwnerRecord } from "@/shared/hostOwnership/hostOwnerLease";
import { resolveHostRootPaths, type HostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import type { SupervisorEvent } from "@/shared/ipc";
import type { HostBuildIdentity } from "@/shared/hostControlProtocol";
import { applyBloodPlanEnv, verifiedBloodPlan, bloodRequested } from "@/shared/native/bloodPlan";
import { hostLaunchEnvironment, isBloodHelperPath } from "@/shared/native/launchEnvironment";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { resolvePoracodeBaseDir } from "@/shared/poracodePaths";
import { HeadlessCompositionShutdownError } from "./headlessCompositionShutdownError";
import { resolveLocalProxyBase } from "./headlessProxyBase";

export { HeadlessCompositionShutdownError, resolveLocalProxyBase };

export interface HeadlessServerInfo {
  readonly host: string;
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly localHttpBaseUrl: string;
  readonly loopbackHttpBaseUrl: string;
  readonly tlsEnabled: boolean;
}

export interface HeadlessRemoteHostOptions {
  readonly appVersion: string;
  readonly isDev?: boolean;
  readonly supervisorPath: string;
  readonly sessionExportWorkerPath?: string;
  readonly wslHelpersDir: string;
  readonly bundledSkillsDir?: string;
  readonly bundledPluginsDir?: string;
  readonly agentPluginsDir?: string;
  readonly computerUseHelperRoot?: string;
  readonly registerChromeNativeHost?: boolean;
  readonly environmentKey?: string;
  readonly buildIdentity?: HostBuildIdentity;
  readonly staging?: boolean;
  readonly localAdministrationOnly?: boolean;
  readonly requestShutdown?: () => void;
  readonly stagingDeadlineMs?: number;
  readonly baseDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly advertisedHost?: string;
  readonly pairingAppUrl?: string;
  readonly forwardablePorts?: readonly number[];
  readonly signal?: AbortSignal;
  readonly relayUrl?: string;
  readonly relaySecret?: string;
  onRelayRegistered?(publicUrl: string): void;
  reportError?(error: unknown): void;
  onSupervisorEvent?(event: SupervisorEvent): void;
}

export interface HeadlessServerHandle {
  issueIndependentPairingGrant(options: {
    preset?: "operator" | "viewer";
    label?: string;
    ttlMs?: number;
  }): Promise<{ id: string; pairingUrl: string }>;
  mintIndependentPairingGrant(options: {
    preset?: "operator" | "viewer";
    label?: string;
    ttlMs?: number;
  }): Promise<{ id: string; pairingUrl: string }>;
  revokePairingCredentialById(pairingId: string): Promise<void>;
  listAccessSessions(): Promise<unknown[]>;
  revokeAccessSession(sessionId: string): Promise<void>;
  listPairingCredentials(): Promise<unknown[]>;
  flushAuditSync(): void;
}

export interface HeadlessRemoteHost {
  readonly profileNamespace: string;
  readonly dataRoot: string;
  readonly ownerGeneration: string;
  readonly server: HeadlessServerHandle;
  start(): Promise<HeadlessServerInfo>;
  startLocalAdministration(): Promise<void>;
  dispose(): Promise<void>;
}

let activeHeadlessHost = false;

function buildHostdServeArgs(paths: HostRootPaths, options: HeadlessRemoteHostOptions): string[] {
  const host = options.localAdministrationOnly ? "127.0.0.1" : (options.host ?? remoteAccessHost());
  const port = options.localAdministrationOnly ? 0 : (options.port ?? remoteAccessPort());
  const args = [
    "--serve",
    "--root",
    paths.dataRoot,
    "--profile-namespace",
    paths.profileNamespace,
    "--database",
    join(paths.dataRoot, "state.sqlite"),
    "--host",
    host,
    // Paired clients store the whole endpoint. Without a configured port,
    // --server-banner makes hostd return to the one it used last.
    ...(port === undefined ? ["--server-banner"] : ["--port", String(port)]),
    "--host-control",
    "--exit-on-stdin-eof",
    "--supervisor-executable",
    process.execPath,
    "--supervisor-entry",
    options.supervisorPath,
  ];
  const webRoot = resolveBundledWebClientDir();
  if (webRoot && existsSync(webRoot)) {
    args.push("--web-root", webRoot);
  }
  if (options.staging) args.push("--staging");
  if (options.buildIdentity) {
    args.push("--build-version", options.buildIdentity.version);
    if (options.buildIdentity.sourceRevision) {
      args.push("--build-revision", options.buildIdentity.sourceRevision);
    }
    if (options.buildIdentity.entrypointSha256) {
      args.push("--build-entrypoint-sha256", options.buildIdentity.entrypointSha256);
    }
    args.push("--build-root", options.buildIdentity.root);
    args.push("--build-layout-kind", options.buildIdentity.layoutKind);
  }
  // hostd supplies the host identity and the stored secret for a relay URL.
  if (options.relayUrl) args.push("--relay-url", options.relayUrl);
  return args;
}

function buildInfo(
  host: string,
  port: number,
  tlsEnabled: boolean,
  options: HeadlessRemoteHostOptions,
): HeadlessServerInfo {
  const scheme = tlsEnabled ? "https" : "http";
  const hostPart = host.includes(":") ? `[${host}]` : host;
  const loopbackHost =
    host === "0.0.0.0" || host === "::" || host === "::0" ? "127.0.0.1" : hostPart;
  const localHttpBaseUrl = `${scheme}://${loopbackHost}:${port}`;
  const advertisedHost = options.advertisedHost ?? remoteAccessAdvertisedHost({ bindHost: host });
  const advertised = `${scheme}://${advertisedHost.includes(":") ? `[${advertisedHost}]` : advertisedHost}:${port}`;
  const wsBaseUrl = advertised.replace(/^http/u, "ws");
  return {
    host,
    port,
    httpBaseUrl: advertised,
    wsBaseUrl,
    localHttpBaseUrl,
    loopbackHttpBaseUrl: localHttpBaseUrl,
    tlsEnabled,
  };
}

async function runHostAdmin(paths: HostRootPaths, command: HostAdminCommand) {
  const owner = readHostOwnerRecord(paths);
  if (!owner) throw new Error("Headless host owner record is unavailable.");
  const reply = await callHostControl(paths, "admin", {
    expectedGeneration: owner.generation,
    payload: hostAdminRequest(command),
  });
  if (!reply.result.outcome.ok) throw new Error(`Host admin failed: ${reply.result.outcome.error}`);
  return reply.result.outcome.data as Record<string, unknown>;
}

/**
 * Boot the headless Poracode host natively via `poracode-hostd --serve`.
 */
export async function createHeadlessRemoteHost(
  options: HeadlessRemoteHostOptions,
): Promise<HeadlessRemoteHost> {
  options.signal?.throwIfAborted();
  if (
    options.localAdministrationOnly &&
    (options.staging || options.relayUrl !== undefined || options.registerChromeNativeHost)
  ) {
    throw new Error(
      "Local task ownership cannot stage an upgrade, register a browser host or use a relay.",
    );
  }
  if (activeHeadlessHost) throw new Error("This process already owns a headless host.");
  const rust = tryResolveHostdBinary();
  if (!rust) {
    throw new Error("Could not locate the poracode-hostd binary.");
  }

  const paths = resolveHostRootPaths(options.baseDir ?? resolvePoracodeBaseDir());
  activeHeadlessHost = true;
  const resources = dirname(options.wslHelpersDir);
  const plan = bloodRequested(paths.dataRoot)
    ? await verifiedBloodPlan(rust, resources)
    : undefined;
  try {
    return await startHost(options, paths, plan?.paths?.hostd ?? rust, plan);
  } catch (error) {
    if (
      !plan?.paths?.hostd ||
      error instanceof HeadlessCompositionShutdownError ||
      options.signal?.aborted
    )
      throw error;
    // startHost has joined the failed owner, including its data fence.
    activeHeadlessHost = true;
    return startHost(options, paths, rust, { failure: "initialization" });
  }
}

async function startHost(
  options: HeadlessRemoteHostOptions,
  paths: HostRootPaths,
  binary: string,
  plan?: Awaited<ReturnType<typeof verifiedBloodPlan>>,
): Promise<HeadlessRemoteHost> {
  let child: ChildProcess | null = null;
  let readyInfo: HeadlessServerInfo | null = null;
  const readyPromise = Promise.withResolvers<HeadlessServerInfo>();
  void readyPromise.promise.catch(() => undefined);

  const env: NodeJS.ProcessEnv = {
    ...hostLaunchEnvironment(process.env, {
      storageKeyProvided: options.environmentKey !== undefined,
      relaySecretProvided: !!options.relaySecret,
    }),
    ...(options.environmentKey !== undefined
      ? { PORACODE_SECRET_STORAGE_KEY: options.environmentKey }
      : {}),
    ...(options.agentPluginsDir !== undefined
      ? { PORACODE_AGENT_PLUGINS_DIR: options.agentPluginsDir }
      : {}),
    ...(options.relaySecret ? { PORACODE_REMOTE_RELAY_SECRET: options.relaySecret } : {}),
    // The host only answers to names it knows, so it needs the advertised one.
    ...(options.advertisedHost
      ? { PORACODE_REMOTE_ACCESS_ADVERTISED_HOST: options.advertisedHost }
      : {}),
  };

  applyBloodPlanEnv(env, "host", dirname(options.wslHelpersDir), plan);
  if (
    !plan?.paths &&
    options.computerUseHelperRoot &&
    !isBloodHelperPath(options.computerUseHelperRoot)
  )
    env.PORACODE_COMPUTER_USE_HELPER_ROOT = options.computerUseHelperRoot;

  // A failed post-staging readiness check can race dispose. Share one join
  // so a late dispose cannot release a subsequent owner's admission.
  let cleanup: Promise<void> | undefined;
  const cleanupChild = () => (cleanup ??= stopChild());
  async function stopChild(): Promise<void> {
    const proc = child;
    child = null;
    try {
      if (proc) {
        try {
          proc.stdin?.end();
        } catch {
          // Ignore closed stdin during shutdown.
        }
        // --exit-on-stdin-eof drains the writer and releases the owner lease.
        // On Windows tree termination uses taskkill /F, so give EOF time to finish.
        if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              proc.off("exit", done);
              resolve();
            };
            const timer = setTimeout(done, 8_000);
            proc.once("exit", done);
          });
        }
        await awaitProcessTermination(proc, { graceMs: 1_000 });
        if (readyInfo && proc.exitCode !== 0) {
          throw new Error(
            `poracode-hostd shutdown failed (code=${proc.exitCode}, signal=${proc.signalCode})`,
          );
        }
      }
    } finally {
      activeHeadlessHost = false;
    }
  }

  try {
    options.signal?.throwIfAborted();
    const args = buildHostdServeArgs(paths, options);
    if (plan?.paths?.["hostdb-writer"]) args.push("--hostdb-writer", plan.paths["hostdb-writer"]);
    const proc = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    });
    child = proc;

    const maxStartupLineChars = 65_536;
    // Never echo host output. A truncated line may be just a token fragment.
    proc.stderr?.resume();

    let stdoutBuffer = "";
    let skippingLine = false;
    const startupResult = await new Promise<{ ownerGeneration: string; staging: boolean }>(
      (resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          finishReject(new Error("Headless startup was aborted."));
        };
        const timeout = setTimeout(() => {
          finishReject(new Error(`poracode-hostd --serve startup timed out.`));
        }, 20_000);
        timeout.unref();

        const cleanupListeners = () => {
          clearTimeout(timeout);
          options.signal?.removeEventListener("abort", onAbort);
        };
        const finishResolve = (val: { ownerGeneration: string; staging: boolean }) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          resolve(val);
        };
        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          readyPromise.reject(err);
          reject(err);
        };

        options.signal?.addEventListener("abort", onAbort, { once: true });

        proc.stdout?.on("data", (chunk: Buffer | string) => {
          if (readyInfo || cleanup) return;
          const data = chunk.toString("utf8");
          let offset = 0;
          while (offset < data.length) {
            const newline = data.indexOf("\n", offset);
            const end = newline < 0 ? data.length : newline;
            if (!skippingLine) {
              if (stdoutBuffer.length + end - offset > maxStartupLineChars) {
                stdoutBuffer = "";
                skippingLine = true;
              } else {
                stdoutBuffer += data.slice(offset, end);
              }
            }
            if (newline < 0) break;
            const raw = stdoutBuffer;
            stdoutBuffer = "";
            offset = newline + 1;
            if (skippingLine) {
              skippingLine = false;
              continue;
            }
            const line = raw.trim();
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as {
                experimentalRuntime?: { activeBackend?: string };
                type?: string;
                host?: string;
                port?: number;
                ownerGeneration?: string;
                tls?: boolean;
              };
              if (msg.type === "staging") {
                finishResolve({
                  ownerGeneration: msg.ownerGeneration ?? randomUUID(),
                  staging: true,
                });
              } else if (msg.type === "ready") {
                if (
                  plan?.paths &&
                  (msg.experimentalRuntime?.activeBackend !== "blood" ||
                    !msg.ownerGeneration ||
                    typeof msg.host !== "string" ||
                    !msg.host ||
                    typeof msg.port !== "number" ||
                    !Number.isInteger(msg.port) ||
                    msg.port <= 0 ||
                    msg.port > 65535)
                ) {
                  const error = new Error("Blood host readiness failed validation.");
                  if (settled) void cleanupChild().catch(() => undefined);
                  readyPromise.reject(error);
                  finishReject(error);
                  return;
                }
                if (!msg.host || typeof msg.port !== "number") continue;
                readyInfo = buildInfo(msg.host, msg.port, msg.tls === true, options);
                readyPromise.resolve(readyInfo);
                finishResolve({
                  ownerGeneration: msg.ownerGeneration ?? randomUUID(),
                  staging: false,
                });
                return;
              }
            } catch {
              // Non-JSON log output is ignored by the ready parser.
            }
          }
        });

        proc.once("error", (err) => finishReject(err));
        proc.once("exit", (code, signal) => {
          const err = new Error(`poracode-hostd --serve exited (code=${code}, signal=${signal}).`);
          readyPromise.reject(err);
          finishReject(err);
        });
      },
    );

    const serverHandle: HeadlessServerHandle = {
      async issueIndependentPairingGrant(input) {
        const res = await runHostAdmin(paths, {
          action: "pairings-create",
          ...(input.preset ? { preset: input.preset } : {}),
          ...(input.label ? { label: input.label } : {}),
          ttlMs: input.ttlMs ?? HOST_ADMIN_PAIRING_DEFAULT_TTL_MS,
        });
        return {
          id: String(res.id ?? ""),
          pairingUrl: String(res.pairingUrl ?? ""),
        };
      },
      async mintIndependentPairingGrant(input) {
        return serverHandle.issueIndependentPairingGrant(input);
      },
      async revokePairingCredentialById(pairingId) {
        await runHostAdmin(paths, { action: "pairings-revoke", pairingId });
      },
      async listAccessSessions() {
        const res = await runHostAdmin(paths, { action: "clients-list" });
        return Array.isArray(res.clients) ? res.clients : [];
      },
      async revokeAccessSession(sessionId) {
        await runHostAdmin(paths, { action: "clients-revoke", sessionId });
      },
      async listPairingCredentials() {
        const res = await runHostAdmin(paths, { action: "pairings-list" });
        return Array.isArray(res.pairings) ? res.pairings : [];
      },
      flushAuditSync() {
        // Handled natively by poracode-hostd.
      },
    };

    let disposePromise: Promise<void> | null = null;
    const onAbortAfterStart = () => {
      void dispose().catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbortAfterStart, { once: true });

    const onHostdPostStartupExit = () => {
      if (!disposePromise && !cleanup) {
        options.requestShutdown?.();
      }
    };
    proc.once("exit", onHostdPostStartupExit);

    const dispose = (): Promise<void> => {
      if (disposePromise) return disposePromise;
      proc.off("exit", onHostdPostStartupExit);
      options.signal?.removeEventListener("abort", onAbortAfterStart);
      disposePromise = cleanupChild();
      return disposePromise;
    };

    return {
      profileNamespace: paths.profileNamespace,
      dataRoot: paths.dataRoot,
      ownerGeneration: startupResult.ownerGeneration,
      server: serverHandle,
      async start() {
        options.signal?.throwIfAborted();
        return readyInfo ?? (await readyPromise.promise);
      },
      async startLocalAdministration() {
        options.signal?.throwIfAborted();
        if (!startupResult.staging) {
          await (readyInfo ?? readyPromise.promise);
        }
      },
      dispose,
    };
  } catch (error) {
    try {
      await cleanupChild();
    } catch (shutdownError) {
      throw new HeadlessCompositionShutdownError([error, shutdownError]);
    }
    throw error;
  }
}
