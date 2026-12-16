import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { FramedIpcTransport } from "./framedIpcTransport";

/** The owner sends the one-use endpoint privately and closes stdin before launch completes. */
export function supervisorChannel() {
  const { address, token } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof address !== "string" || !address || typeof token !== "string" || token.length < 32)
    throw new Error("Missing native supervisor bootstrap.");
  return new FramedIpcTransport(connect(address), { role: "supervisor", token });
}
