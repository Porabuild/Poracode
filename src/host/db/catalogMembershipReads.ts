import {
  catalogMembershipRequestSchema,
  catalogMembershipRequestUniquenessIssue,
  catalogMembershipResponseSchema,
  type CatalogMembershipResponse,
} from "@/shared/remote/catalogReadContract";
import { readDatabaseAsync } from "./asyncReads";

/** One database snapshot informs both sides of the client's deletion decision. */
export async function dbReadCatalogMembership(request: {
  readonly threadIds?: readonly string[] | undefined;
  readonly projectIds?: readonly string[] | undefined;
}): Promise<CatalogMembershipResponse> {
  const input = catalogMembershipRequestSchema.parse(request);
  if (catalogMembershipRequestUniquenessIssue(input))
    throw new Error("Catalog ids must be unique.");
  return catalogMembershipResponseSchema.parse(
    await readDatabaseAsync("catalogMembership", [input]),
  );
}
