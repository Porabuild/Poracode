import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HostOwnerController } from "@/backend/ownership/HostOwnerController";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import {
  closeAsyncDatabaseWrites,
  getAsyncDatabaseWrites,
  startManagedDatabase,
} from "@/host/db/asyncWrites";
import { computeDatabaseRegistryDigest, LATEST_SCHEMA_VERSION } from "@/host/db/databaseRegistry";
import { ManagedRemoteAuth } from "./managedAuth";

let fixtureDir: string | undefined;
let owner: HostOwnerController | undefined;

afterEach(async () => {
  try {
    await closeAsyncDatabaseWrites();
  } finally {
    try {
      await owner?.close();
    } finally {
      owner = undefined;
      if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = undefined;
    }
  }
});

it("persists auth across owner restart and fences prior generations", async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "managed-auth-restart-"));
  const profile = join(fixtureDir, "profile");
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("Missing native host for managed auth integration test.");

  const startOwner = async () => {
    owner = await HostOwnerController.acquireHeadless(profile);
    const initialized = await owner.initialize({ mode: "session-only" });
    const nativeProfile = initialized.lease.nativeProfile;
    if (!nativeProfile) throw new Error("Expected native profile for managed auth test.");
    await startManagedDatabase(
      join(initialized.paths.baseDir, "state.sqlite"),
      binary,
      [
        "--managed-stdio-v2",
        initialized.paths.baseDir,
        initialized.lease.generation,
        String(LATEST_SCHEMA_VERSION),
        computeDatabaseRegistryDigest(),
      ],
      false,
      nativeProfile.attach(initialized.lease.generation),
    );
    return {
      owner,
      root: initialized.paths.baseDir,
      generation: initialized.lease.generation,
    };
  };

  const firstOwner = await startOwner();
  const root = firstOwner.root;
  const firstOwnerAuth = await ManagedRemoteAuth.open(root);
  const limitedGrant = await firstOwnerAuth.mintInvitation({ scopes: ["session:read"] });
  const limited = await firstOwnerAuth.exchangePairingCredential({
    credential: limitedGrant.credential,
  });
  const limitedSession = firstOwnerAuth.authenticateBearerToken(limited.accessToken, [
    "session:read",
  ]);
  expect(limitedSession.scopes).toEqual(["session:read"]);
  expect(() =>
    firstOwnerAuth.authenticateBearerToken(limited.accessToken, ["session:operate"]),
  ).toThrowError(expect.objectContaining({ code: "missing_scope", status: 403 }) as Error);
  const writer = getAsyncDatabaseWrites();
  if (!writer) throw new Error("Missing native writer for pairing replay assertion.");
  const pairingReplay = await writer.executeOp<{
    reply: { error?: { code: string; status: number } };
    sessions: unknown;
  }>("host.auth.exchangePairing", { credential: limitedGrant.credential });
  expect(pairingReplay.reply.error).toMatchObject({ code: "invalid_pairing_token", status: 401 });

  const oldRefresh = limited.refreshToken;
  if (!oldRefresh) throw new Error("Expected refresh token from persistent invitation.");

  await closeAsyncDatabaseWrites();
  await firstOwner.owner.close();
  owner = undefined;

  const restartedOwner = await startOwner();
  expect(restartedOwner.root).toBe(root);
  expect(restartedOwner.generation).not.toBe(firstOwner.generation);
  const restartedAuth = await ManagedRemoteAuth.open(restartedOwner.root);

  // The durable session remains usable after reopen, while the old JS facade
  // is bound to a closed writer generation and cannot authorize it.
  expect(
    restartedAuth.authenticateBearerToken(limited.accessToken, ["session:read"]).sessionId,
  ).toBe(limitedSession.sessionId);
  expect(() => firstOwnerAuth.authenticateBearerToken(limited.accessToken)).toThrow(
    /generation is no longer active/u,
  );

  const rotatedOnce = await restartedAuth.refreshAccessToken({ refreshToken: oldRefresh });
  if (!rotatedOnce.refreshToken) throw new Error("Expected first successor refresh token.");
  await restartedAuth.refreshAccessToken({ refreshToken: rotatedOnce.refreshToken });
  await expect(
    restartedAuth.refreshAccessToken({ refreshToken: oldRefresh }),
  ).rejects.toMatchObject({
    code: "refresh_token_reused",
    sessionId: limitedSession.sessionId,
  });
  expect(() => restartedAuth.authenticateBearerToken(limited.accessToken)).toThrow(
    "Invalid access token.",
  );

  const revokeGrant = await restartedAuth.startupInvitation();
  const revokeSession = await restartedAuth.exchangePairingCredential({
    credential: revokeGrant.credential,
  });
  const revokeSessionId = restartedAuth.authenticateBearerToken(
    revokeSession.accessToken,
  ).sessionId;
  await expect(restartedAuth.revokeAccessSession(revokeSessionId)).resolves.toBe(true);
  expect(() => restartedAuth.authenticateBearerToken(revokeSession.accessToken)).toThrow(
    "Invalid access token.",
  );
  expect(restartedAuth.listAccessSessions()).toEqual([]);
});
