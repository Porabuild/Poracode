import { describe, expect, it } from "vitest";
import hostAuditRoutes from "../../../native/hostd/src/remote_audit_routes.json";
import { REMOTE_HTTP_ROUTES } from "./contract/routes";

describe("host audit route table", () => {
  it("matches the audit attribute of every route contract", () => {
    const contract = Object.fromEntries(
      REMOTE_HTTP_ROUTES.flatMap((route) =>
        route.audit.kind === false ? [] : [[route.id, route.audit.kind]],
      ),
    );
    expect(hostAuditRoutes).toEqual(contract);
  });
});
