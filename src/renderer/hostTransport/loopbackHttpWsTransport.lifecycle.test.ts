import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installElectronClientRuntime,
  __setDesktopLoopbackIntakeTestSeamsForTest,
} from "@/renderer/clientRuntime";
import {
  bootstrapPayloadFor,
  electronHost,
  setupManagedRootFixture,
  socketUrls,
  startFixtureServer,
  teardownManagedRootFixture,
  wsSocketFactory,
} from "@/renderer/state/managedRootCatalog/managedRootFixture";
import {
  DesktopLoopbackIntake,
  type DesktopLoopbackIntakeDeps,
} from "@/renderer/state/remoteServers/desktopLoopbackIntake";
import { readManagedLoopbackProcedureHost } from "@/renderer/remoteProcedureRouter";
import {
  installManagedRootCatalogRuntime,
  __resetManagedRootCatalogRuntimeForTest,
} from "@/renderer/state/managedRootCatalog/rootCatalogAdapter";
import {
  sendManagedRootProjectCommand,
  sendManagedRootThreadCommand,
} from "@/renderer/state/managedRootCatalog/rootCatalogCommands";
import { entityHost } from "@/renderer/state/entityHost";
import {
  isDesktopLoopbackIntakeActive,
  isManagedLoopbackOffline,
  isManagedLoopbackStarting,
  readManagedLoopbackActivation,
  resetDesktopLoopbackIntakeForTest,
  startDesktopLoopbackEventIntake,
  waitForManagedLoopbackActivation,
} from "./loopbackHttpWsTransport";

describe("managed loopback intake startup ownership", () => {
  beforeEach(setupManagedRootFixture);
  afterEach(async () => {
    vi.restoreAllMocks();
    await teardownManagedRootFixture();
  });

  function install(bootstrap: Parameters<typeof electronHost>[0]): void {
    installElectronClientRuntime(electronHost(bootstrap));
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
    });
  }

  it("shares held bootstrap and establishes exactly one real socket", async () => {
    const server = await startFixtureServer();
    const bootstrap = Promise.withResolvers<ReturnType<typeof bootstrapPayloadFor>>();
    const getBootstrap = vi.fn<() => typeof bootstrap.promise>(() => bootstrap.promise);
    install(getBootstrap);
    const first = startDesktopLoopbackEventIntake();
    const second = startDesktopLoopbackEventIntake();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(getBootstrap).toHaveBeenCalledTimes(1));
    bootstrap.resolve(bootstrapPayloadFor(server));
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true));
    expect(socketUrls).toHaveLength(1);
  });

  it("ignores a retired bootstrap result after a replacement activates", async () => {
    const server = await startFixtureServer();
    const oldBootstrap = Promise.withResolvers<ReturnType<typeof bootstrapPayloadFor>>();
    const getOldBootstrap = vi.fn<() => typeof oldBootstrap.promise>(() => oldBootstrap.promise);
    install(getOldBootstrap);
    const oldStart = startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(getOldBootstrap).toHaveBeenCalledTimes(1));
    resetDesktopLoopbackIntakeForTest();
    install(() => bootstrapPayloadFor(server));
    await startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true));
    const replacement = readManagedLoopbackActivation();
    oldBootstrap.resolve(bootstrapPayloadFor(server));
    await oldStart;
    expect(readManagedLoopbackActivation()).toBe(replacement);
    expect(socketUrls).toHaveLength(1);
  });

  it("retired intake callbacks cannot clear the replacement registration", async () => {
    const server = await startFixtureServer();
    const created: DesktopLoopbackIntake[] = [];
    const activate = DesktopLoopbackIntake.prototype.activate;
    vi.spyOn(DesktopLoopbackIntake.prototype, "activate").mockImplementation(function (
      this: DesktopLoopbackIntake,
    ) {
      created.push(this);
      return activate.call(this);
    });
    install(() => bootstrapPayloadFor(server));
    await startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true));
    const retired = created[0]!;
    resetDesktopLoopbackIntakeForTest();
    install(async () => ({
      endpoint: server.getInfo().localHttpBaseUrl,
      pairingUrl: await server.issuePairingUrl("replacement"),
    }));
    await startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true));
    const activation = readManagedLoopbackActivation();
    const registration = readManagedLoopbackProcedureHost();
    const dependencies = Reflect.get(retired, "deps") as DesktopLoopbackIntakeDeps;
    dependencies.onActiveChanged?.(false);
    dependencies.onTerminalLost?.();
    dependencies.onItemInterestsApplied?.([]);
    dependencies.onResyncRequired?.();
    expect(readManagedLoopbackActivation()).toBe(activation);
    expect(readManagedLoopbackProcedureHost()).toBe(registration);
    expect(isDesktopLoopbackIntakeActive()).toBe(true);
  });

  it("can recover during activation while the retired factory is still pending", async () => {
    const server = await startFixtureServer();
    const retiredActivation = Promise.withResolvers<void>();
    vi.spyOn(DesktopLoopbackIntake.prototype, "activate").mockImplementationOnce(async function (
      this: DesktopLoopbackIntake,
    ) {
      const dependencies = Reflect.get(this, "deps") as DesktopLoopbackIntakeDeps;
      dependencies.onCredentialExhausted?.();
      await retiredActivation.promise;
      return false;
    });
    const getBootstrap = vi.fn<() => ReturnType<typeof bootstrapPayloadFor>>(() =>
      bootstrapPayloadFor(server),
    );
    install(getBootstrap);
    const oldStart = startDesktopLoopbackEventIntake();
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true));
    expect(getBootstrap).toHaveBeenCalledTimes(2);
    retiredActivation.resolve();
    await oldStart;
    expect(isDesktopLoopbackIntakeActive()).toBe(true);
    expect(socketUrls).toHaveLength(1);
  });

  it("waitForManagedLoopbackActivation waits for an in-flight startup and resolves immediately when not starting", async () => {
    expect(isManagedLoopbackStarting()).toBe(false);
    await expect(waitForManagedLoopbackActivation()).resolves.toBeNull();

    const server = await startFixtureServer();
    const bootstrap = Promise.withResolvers<ReturnType<typeof bootstrapPayloadFor>>();
    install(() => bootstrap.promise);

    const startPromise = startDesktopLoopbackEventIntake();
    expect(isManagedLoopbackStarting()).toBe(true);

    const activationPromise = waitForManagedLoopbackActivation();
    bootstrap.resolve(bootstrapPayloadFor(server));

    const activation = await activationPromise;
    expect(activation).not.toBeNull();
    expect(activation).toBe(readManagedLoopbackActivation());
    await startPromise;

    resetDesktopLoopbackIntakeForTest();
    expect(isManagedLoopbackStarting()).toBe(false);
    await expect(waitForManagedLoopbackActivation()).resolves.toBeNull();
  });

  it("waitForManagedLoopbackActivation resolves null promptly when loopback becomes offline", async () => {
    const server = await startFixtureServer();
    const bootstrap = Promise.withResolvers<ReturnType<typeof bootstrapPayloadFor>>();
    install(() => bootstrap.promise);
    vi.spyOn(DesktopLoopbackIntake.prototype, "activate").mockImplementationOnce(async function (
      this: DesktopLoopbackIntake,
    ) {
      const dependencies = Reflect.get(this, "deps") as DesktopLoopbackIntakeDeps;
      dependencies.onRecoveryExhausted?.();
      return false;
    });

    const startPromise = startDesktopLoopbackEventIntake();
    expect(isManagedLoopbackStarting()).toBe(true);

    const waiting = waitForManagedLoopbackActivation();
    bootstrap.resolve(bootstrapPayloadFor(server));

    await expect(waiting).resolves.toBeNull();
    expect(isManagedLoopbackOffline()).toBe(true);
    expect(isManagedLoopbackStarting()).toBe(false);
    await startPromise;
    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), {
      timeout: 3_000,
    });
  });

  it("waits for initial startup in managed-root commands and entityHost.withClient, then rejects immediately once offline/reset", async () => {
    const server = await startFixtureServer();
    const bootstrap = Promise.withResolvers<ReturnType<typeof bootstrapPayloadFor>>();
    const host = electronHost(() => bootstrap.promise);
    Reflect.set(window, "poracodeHost", host);
    installElectronClientRuntime(host);
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
      discoveryRetryMs: 50,
    });
    installManagedRootCatalogRuntime();

    const startPromise = startDesktopLoopbackEventIntake();
    expect(readManagedLoopbackActivation()).toBeNull();
    expect(isManagedLoopbackStarting()).toBe(true);

    const projectPromise = sendManagedRootProjectCommand({
      kind: "update",
      projectId: "p-1",
      patch: { name: "Renamed" },
    });
    const threadPromise = sendManagedRootThreadCommand({
      kind: "rename",
      threadId: "t-1",
      title: "Retitled",
    });
    const envPromise = entityHost({ id: "p-1" })!.withClient((client) => client.environment());

    bootstrap.resolve(bootstrapPayloadFor(server));

    await expect(projectPromise).resolves.toMatchObject({
      project: expect.objectContaining({ id: "p-1", name: "Renamed" }),
    });
    await expect(threadPromise).resolves.toBeUndefined();
    await expect(envPromise).resolves.toMatchObject({
      desktopId: expect.any(String),
    });
    await startPromise;

    __resetManagedRootCatalogRuntimeForTest();
    resetDesktopLoopbackIntakeForTest();
    await expect(
      sendManagedRootProjectCommand({
        kind: "update",
        projectId: "p-1",
        patch: { name: "Offline" },
      }),
    ).rejects.toThrow(/not connected/i);
    await expect(
      entityHost({ id: "p-1" })!.withClient((client) => client.environment()),
    ).rejects.toThrow(/not connected/i);
  });

  it.each(["before", "after"])(
    "re-attaches at once when the host restarts on another port, told %s the socket closes",
    async (order) => {
      const first = await startFixtureServer();
      const successor = Promise.withResolvers<typeof first>();
      let current: Promise<typeof first> | typeof first = first;
      const resets = new Set<() => void>();
      installElectronClientRuntime({
        ...electronHost(async () => bootstrapPayloadFor(await current)),
        onBackendSupervisorReset: (listener) => {
          resets.add(listener);
          return () => resets.delete(listener);
        },
      });
      // Local retries never help here, so only the restart signal can recover.
      __setDesktopLoopbackIntakeTestSeamsForTest({
        socketFactory: wsSocketFactory,
        retryDelayMs: 60_000,
      });
      await startDesktopLoopbackEventIntake();
      await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true));
      const reset = () => resets.forEach((listener) => listener());

      current = successor.promise;
      const retired = readManagedLoopbackActivation();
      if (order === "before") reset();
      expect(readManagedLoopbackActivation()).toBe(retired);
      await first.dispose();
      await vi.waitFor(() => expect(readManagedLoopbackActivation()).not.toBe(retired));
      if (order === "after") reset();
      const second = await startFixtureServer();
      successor.resolve(second);

      await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), {
        timeout: 3_000,
      });
      expect(readManagedLoopbackActivation()?.endpoint).toBe(second.getInfo().localHttpBaseUrl);
    },
  );

  it("retries an initial null bootstrap quickly with default backoff instead of stalling 30s", async () => {
    const server = await startFixtureServer();
    let asks = 0;
    const host = electronHost(() => {
      asks += 1;
      return asks === 1 ? null : bootstrapPayloadFor(server);
    });
    installElectronClientRuntime(host);
    __setDesktopLoopbackIntakeTestSeamsForTest({
      socketFactory: wsSocketFactory,
      retryDelayMs: 50,
      discoveryRetryMs: null,
    });

    const startedAt = Date.now();
    await startDesktopLoopbackEventIntake();
    expect(isDesktopLoopbackIntakeActive()).toBe(false);
    expect(isManagedLoopbackStarting()).toBe(true);

    await vi.waitFor(() => expect(isDesktopLoopbackIntakeActive()).toBe(true), {
      timeout: 3_000,
    });
    expect(asks).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});
