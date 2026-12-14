import { RemoteAccessServer } from "./RemoteAccessServer";
import { ManagedListener } from "./managedListener";
import { bindRemoteManagedRoutes } from "./managedRoutes";
import { parsePairingUrlParts } from "@/shared/remote/pairingUrl";
import { MANAGED_RENDERER_ACCESS_TTL_MS } from "./auth";
import { PlaybackGrants } from "./server/playbackGrants";
import { expect, it, vi } from "vitest";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { ManagedRemoteAuth } from "./managedAuth";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "./nativeRemoteProfile.testFixtures";

const profile = createNativeRemoteProfile();

it("publishes the native session index in each mutation receipt, including replay refusal", async () => {
  const auth = await ManagedRemoteAuth.open(profile());
  const writer = getAsyncDatabaseWrites();
  if (!writer) throw new Error("Missing native writer");
  const calls = vi.spyOn(writer, "executeOp");
  try {
    const { credential } = await auth.startupInvitation();
    const first = await auth.exchangePairingCredential({ credential });
    const { sessionId } = auth.authenticateBearerToken(first.accessToken);
    await auth.markSessionConnected(sessionId);
    expect(auth.listAccessSessions()[0]?.lastConnectedAt).toBeTruthy();
    const refreshToken = first.refreshToken;
    if (!refreshToken) throw new Error("Missing refresh token");
    const next = await auth.refreshAccessToken({ refreshToken });
    if (!next.refreshToken) throw new Error("Missing successor");
    const latest = await auth.refreshAccessToken({ refreshToken: next.refreshToken });
    expect(auth.authenticateBearerToken(latest.accessToken).sessionId).toBe(sessionId);
    await expect(auth.refreshAccessToken({ refreshToken })).rejects.toMatchObject({ sessionId });
    expect(() => auth.authenticateBearerToken(latest.accessToken)).toThrow("Invalid access token.");
    expect(auth.listAccessSessions()).toEqual([]);
    expect(calls.mock.calls.map(([op]) => op)).toEqual([
      "host.auth.startupInvitation",
      "host.auth.exchangePairing",
      "host.auth.markConnected",
      "host.auth.refresh",
      "host.auth.refresh",
      "host.auth.refresh",
    ]);
  } finally {
    calls.mockRestore();
  }
});

it("admits playback only on the issuing native store and live session", async () => {
  const auth = await ManagedRemoteAuth.open(profile());
  const { credential } = await auth.startupInvitation();
  const { accessToken } = await auth.exchangePairingCredential({ credential });
  const { sessionId, expiresAtMs } = auth.authenticateBearerToken(accessToken);
  const store = new PlaybackGrants<string>(auth);
  const { ticket } = await store.issue("asset", sessionId, expiresAtMs);
  try {
    const grant = await store.read(ticket);
    expect(grant.value).toBe("asset");
    expect(ticket).toMatch(/^pc_media_[\w-]{43}$/u);
    const release = await store.hold(ticket);
    await expect(store.renew(ticket, sessionId, expiresAtMs)).resolves.toMatchObject({ ticket });
    release();
    await auth.revokeAccessSession(sessionId);
    await expect(store.read(ticket)).rejects.toMatchObject({ code: "invalid_media_ticket" });
    store.revokeSession(sessionId);
    expect(grant.signal.aborted).toBe(true);
  } finally {
    store.clear();
  }
});

it("issues native viewer, renderer and independent grants without registering JS tokens", async () => {
  const root = profile();
  const auth = await ManagedRemoteAuth.open(root);
  const writer = getAsyncDatabaseWrites();
  if (!writer) throw new Error("Missing managed owner");
  const server = new RemoteAccessServer({
    host: "127.0.0.1",
    port: 0,
    appVersion: "1.0.0",
    identity: { desktopId: "native-pairing-test", label: "Pairing" },
    authStore: auth,
    listener: new ManagedListener(root),
    managedRouteDispatch: await bindRemoteManagedRoutes(root),
    tls: null,
    truncateThreadRuntime: () => {},
    callSupervisor: async () => {
      throw new Error("Unexpected supervisor call");
    },
  });
  const calls = vi.spyOn(writer, "executeOp");
  const token = (url: string) => {
    const parsed = parsePairingUrlParts(url);
    if (!parsed) throw new Error("Missing pairing token");
    return parsed.token;
  };
  try {
    const info = await server.start();
    const [old, viewer] = await Promise.all([
      server.issuePairingUrl("Earlier QR"),
      server.issuePairingUrl("Viewer", { preset: "viewer" }),
    ]);
    expect(server.getInfo()?.pairingUrl).toBe(viewer);
    for (const url of [info.pairingUrl, old]) {
      await expect(async () =>
        auth.exchangePairingCredential({ credential: token(url) }),
      ).rejects.toMatchObject({ code: "invalid_pairing_token" });
    }
    const renderer = await server.mintLoopbackRendererCredential();
    if (!renderer) throw new Error("Missing renderer pairing");
    const rendererAccess = await auth.exchangePairingCredential({
      credential: token(renderer.pairingUrl),
    });
    const session = auth.authenticateBearerToken(rendererAccess.accessToken);
    expect(session.ephemeral).toBe(true);
    expect(session.expiresAtMs - Date.now()).toBeGreaterThan(
      MANAGED_RENDERER_ACCESS_TTL_MS - 60_000,
    );
    const independent = await server.mintIndependentPairingGrant({
      scopes: ["session:read"],
      ttlMs: 60_000,
    });
    expect(
      (await auth.exchangePairingCredential({ credential: token(independent.pairingUrl) })).scopes,
    ).toEqual(["session:read"]);
    expect(server.getInfo()?.pairingUrl).toBe(viewer);
    const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({
        grantType: "pairing-token",
        credential: token(viewer),
        client: { label: "Viewer", deviceType: "mobile" },
      }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.scopes).not.toContain("session:operate");
    expect(server.getInfo()?.pairingUrl).not.toBe(viewer);
    const ops = calls.mock.calls.map(([op]) => op);
    expect(ops.filter((op) => op === "host.auth.mintInvitation")).toHaveLength(5);
    expect(ops).not.toContain("host.auth.registerInvitation");
  } finally {
    calls.mockRestore();
    await server.dispose();
  }
});
