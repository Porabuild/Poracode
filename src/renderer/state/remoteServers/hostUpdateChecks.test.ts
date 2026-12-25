import { expect, it } from "vitest";
import type { RemoteHostUpdateStatus } from "@/shared/remote";
import { withHostUpdate, type HostUpdateCheck } from "./hostUpdateChecks";

const run = (check: HostUpdateCheck | undefined, ...statuses: RemoteHostUpdateStatus[]) =>
  statuses.reduce(
    (state, status) => withHostUpdate(state, "a", { currentVersion: "1.0", status }),
    { hostUpdates: {}, hostUpdateChecks: check ? { a: check } : {} } as Parameters<
      typeof withHostUpdate
    >[0],
  ).hostUpdateChecks.a;

const failed: RemoteHostUpdateStatus = { type: "error", message: "offline" };

it("keeps waiting while the host works, then records a failed download", () => {
  const available: RemoteHostUpdateStatus = { type: "update-available", version: "1.1" };
  expect(run("pending", { type: "checking" }, available)).toBe("pending");
  expect(run("pending", { type: "checking" }, available, failed)).toEqual(failed);
});

it("does not report the host's own failures as the user's check", () => {
  expect(run(undefined, failed)).toBeUndefined();
  expect(run("pending", { type: "update-not-available" }, failed)).toEqual({
    type: "update-not-available",
  });
});
