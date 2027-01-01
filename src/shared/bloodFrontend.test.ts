import { expect, it } from "vitest";
import { bloodFrontendCommandSchema, bloodFrontendUpdateActionSchema } from "./bloodFrontend";

it("keeps the previous v1 bootstrap and validates additive update fields", () => {
  const old = {
    type: "bootstrap",
    protocolVersion: 1,
    pairingUrl: "http://localhost:4132/#token=one",
  };
  expect(bloodFrontendCommandSchema.parse(old)).toEqual(old);
  const next = {
    ...old,
    appVersion: "2.0.0",
    channel: "stable",
    updateStatus: { type: "checking" },
  };
  expect(bloodFrontendCommandSchema.parse(next)).toEqual(next);
  expect(bloodFrontendCommandSchema.safeParse({ ...next, channel: "unsafe" }).success).toBe(false);
  expect(
    bloodFrontendCommandSchema.parse({
      type: "updateStatus",
      status: { type: "error", message: "private" },
    }),
  ).toEqual({
    type: "updateStatus",
    status: { type: "error", messageKey: "update.operationFailed" },
  });
});
it("allows only exact action messages", () => {
  for (const action of ["check", "download", "install"]) {
    const message = { type: "updateAction", action };
    expect(bloodFrontendUpdateActionSchema.parse(message)).toEqual(message);
    expect(
      bloodFrontendUpdateActionSchema.safeParse({ ...message, url: "http://localhost" }).success,
    ).toBe(false);
  }
  expect(
    bloodFrontendUpdateActionSchema.safeParse({ type: "updateAction", action: "quit" }).success,
  ).toBe(false);
});

it("rejects progress numbers which cannot be projected by the native client", () => {
  const valid = {
    type: "downloading",
    percent: 2.4,
    bytesPerSecond: 1.5,
    transferred: 1,
    total: 42,
  };
  for (const invalid of [
    { percent: NaN },
    { bytesPerSecond: Infinity },
    { bytesPerSecond: -1 },
    { transferred: -1 },
    { transferred: 1.25 },
    { total: 2.5 },
  ]) {
    expect(
      bloodFrontendCommandSchema.safeParse({
        type: "updateStatus",
        status: { ...valid, ...invalid },
      }).success,
    ).toBe(false);
  }
  expect(
    bloodFrontendCommandSchema.safeParse({ type: "updateStatus", status: valid }).success,
  ).toBe(true);
});
