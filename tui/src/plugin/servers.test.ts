import { expect, test } from "bun:test";
import { epilogue } from "../../opencode/packages/tui/src/util/presentation";
import { serverChoices, serverLabel } from "./servers";

const mac = {
  id: "s-0123456789ab",
  name: "mac",
  endpoint: "https://mac.local:49152",
  addedAt: "2026-11-01T00:00:00.000Z",
};

test("the picker lists this computer, saved servers, then pairing", () => {
  const rows = serverChoices(mac.id, [
    { ...mac, signedIn: true },
    { ...mac, id: "s-ba9876543210", name: "nas", signedIn: false },
  ]);
  expect(rows.map((row) => row.title)).toEqual([
    "This computer",
    "mac (connected)",
    "nas",
    "Pair a new server…",
  ]);
  expect(rows[2]?.description.startsWith("pair again")).toBe(true);
  expect(serverChoices(undefined, [])[0]?.title).toBe("This computer (connected)");
});

test("the status line names the server once there is more than one", () => {
  expect(serverLabel(undefined, 0)).toBeNull();
  expect(serverLabel(undefined, 1)).toBe("Server · local");
  expect(serverLabel({ name: "mac" }, 1)).toBe("Server · mac");
});

test("the continuation command uses the stable remote ID only for a paired host", () => {
  const session = { title: "Demo", sessionID: "ses_1" };
  expect(epilogue({ session, server: mac.id })).toContain(
    `poracode tui --server ${mac.id} --session ses_1`,
  );
  expect(epilogue({ session })).toContain("poracode tui --session ses_1");
});
