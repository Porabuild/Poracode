import { describe, expect, it } from "vitest";
import { imageTicketRequestBodySchema } from "@/shared/remote/contract/routeSchemas";
import { ManagedRemoteAuth } from "../managedAuth";
import { useNativeRemoteProfile } from "../nativeRemoteProfile.testFixtures";

describe("image tickets", () => {
  const profile = useNativeRemoteProfile();
  it("binds one shot paths to a live native session", async () => {
    const auth = await ManagedRemoteAuth.open(profile());
    const { credential } = await auth.startupInvitation();
    const { accessToken } = await auth.exchangePairingCredential({ credential });
    const { sessionId } = auth.authenticateBearerToken(accessToken);
    const path = "/host/pictures/pixel.png";
    const mint = () => auth.issueImageTicket(sessionId, path);
    const { ticket, expiresAt } = await mint();
    expect(ticket).toMatch(/^lc_img_[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    const attempts = await Promise.allSettled([
      auth.consumeImageTicket(ticket, path),
      auth.consumeImageTicket(ticket, path),
    ]);
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const fail = { code: "invalid_image_ticket", status: 401 };
    const wrong = await mint();
    await expect(auth.consumeImageTicket(wrong.ticket, "/other")).rejects.toMatchObject(fail);
    await expect(auth.consumeImageTicket(wrong.ticket, path)).rejects.toMatchObject(fail);
    const revoked = await mint();
    await auth.revokeAccessSession(sessionId);
    await expect(auth.consumeImageTicket(revoked.ticket, path)).rejects.toMatchObject(fail);
    await expect(mint()).rejects.toThrow("Invalid access token.");
  });
  it("requires a non-empty path at mint time", () => {
    expect(imageTicketRequestBodySchema.safeParse({ path: "" }).success).toBe(false);
    expect(imageTicketRequestBodySchema.safeParse({ path: "/host/a.png" }).success).toBe(true);
    expect(imageTicketRequestBodySchema.safeParse({}).success).toBe(false);
  });
});
