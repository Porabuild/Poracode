import { getAsyncDatabaseWrites } from "./asyncWrites";

/** A service and its late callbacks stay bound to the same host profile. */
export function bindNativeStorage() {
  const owner = getAsyncDatabaseWrites();
  function assertOwner() {
    if (!owner || owner !== getAsyncDatabaseWrites())
      throw new Error("Native host unavailable for storage.");
    return owner;
  }
  async function request(op: string, params: Record<string, unknown>) {
    const result = await assertOwner().executeOp(op, params);
    assertOwner();
    return result;
  }
  async function write(op: string, params: Record<string, unknown>) {
    if ((await request(op, params)) !== null) throw new Error("Invalid native write receipt.");
  }
  return { assertOwner, request, write };
}
