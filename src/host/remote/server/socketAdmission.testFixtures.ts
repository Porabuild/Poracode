import type { SocketAuthority } from "./principalAdmission";

type SocketLimits = Pick<
  import("./principalAdmission").PrincipalAdmissionLimits,
  "maxSocketsPerPrincipal" | "maxTotalSockets"
>;

/** In-memory stand-in for the managed socket-admission authority. */
export function createSocketAuthority(limits: SocketLimits): SocketAuthority {
  const byLease = new Map<string, string>();
  const byPrincipal = new Map<string, number>();

  return {
    async reserveSocket(principalId, leaseId) {
      if (byLease.has(leaseId)) throw new Error("Socket lease already reserved");
      const principalCount = byPrincipal.get(principalId) ?? 0;
      if (principalCount >= limits.maxSocketsPerPrincipal) return "principal";
      if (byLease.size >= limits.maxTotalSockets) return "total";
      byLease.set(leaseId, principalId);
      byPrincipal.set(principalId, principalCount + 1);
      return "accepted";
    },
    releaseSocket(leaseId) {
      const principalId = byLease.get(leaseId);
      if (principalId === undefined) return;
      byLease.delete(leaseId);
      const remaining = (byPrincipal.get(principalId) ?? 1) - 1;
      if (remaining <= 0) byPrincipal.delete(principalId);
      else byPrincipal.set(principalId, remaining);
    },
  };
}
