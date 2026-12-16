import { z } from "zod";
import { parseCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { bindNativeStorage } from "./nativeStorage";

export async function dbGrantCrossHostThreadReads(
  receivingThreadId: string,
  references: readonly string[],
  sourceItemId: string,
  grantId: string,
) {
  const sources = references.map((reference) => {
    const source = parseCrossHostThreadReference(reference);
    if (!source) throw new Error("Invalid cross-host thread reference.");
    return { reference, sourceHostId: source.sourceHostId, sourceThreadId: source.sourceThreadId };
  });
  await bindNativeStorage().write("cross_host_grants", {
    action: "grant",
    receivingThreadId,
    grantId,
    sourceItemId,
    references: sources,
    createdAt: new Date().toISOString(),
  });
}
export function dbActivateCrossHostThreadReads(receivingThreadId: string, grantId: string) {
  return bindNativeStorage().write("cross_host_grants", {
    action: "activate",
    receivingThreadId,
    grantId,
  });
}
export function dbRevokeCrossHostThreadReads(receivingThreadId: string, grantId: string) {
  return bindNativeStorage().write("cross_host_grants", {
    action: "revoke",
    receivingThreadId,
    grantId,
  });
}
export function dbDiscardPendingCrossHostThreadReads(receivingThreadId?: string) {
  return bindNativeStorage().write("cross_host_grants", {
    action: receivingThreadId === undefined ? "reset" : "retire",
    receivingThreadId,
  });
}
export async function dbCrossHostGrantState(receivingThreadId: string, reference: string) {
  const result = await bindNativeStorage().request("cross_host_grants", {
    action: "read",
    receivingThreadId,
    reference,
  });
  return z.enum(["active", "pending", "missing"]).parse(result);
}
export async function dbHasCrossHostThreadReadGrant(receivingThreadId: string, reference: string) {
  return (await dbCrossHostGrantState(receivingThreadId, reference)) === "active";
}
