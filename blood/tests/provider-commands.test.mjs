import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  collectProviderCommands,
  PROVIDER_COMMANDS_LIMIT,
  PROVIDER_COMMANDS_VERSION,
} from "../scripts/provider-commands.mjs";

await test("provider-commands extracts every registered GUI slash-command provider within bounds", () => {
  const payload = collectProviderCommands();
  const encoded = JSON.stringify(payload);
  assert.equal(payload.version, PROVIDER_COMMANDS_VERSION);
  assert.ok(Buffer.byteLength(encoded, "utf8") <= PROVIDER_COMMANDS_LIMIT);
  assert.ok(payload.providers.length >= 3);
  const byKind = new Map(payload.providers.map((entry) => [entry.kind, entry]));
  for (const kind of byKind.keys()) {
    const entry = byKind.get(kind);
    assert.equal(typeof entry.kind, "string");
    assert.equal(typeof entry.runtime, "string");
    assert.equal(typeof entry.session, "boolean");
    assert.ok(Array.isArray(entry.extras));
    assert.ok(Array.isArray(entry.omit));
  }
  const hasExtras = payload.providers.some((entry) => entry.extras.length > 0);
  const hasRuntimeSession = payload.providers.some((entry) => entry.runtime && entry.session);
  const hasOmit = payload.providers.some((entry) => entry.omit.length > 0);
  assert.ok(hasExtras, "expected at least one provider with extra slash commands");
  assert.ok(hasRuntimeSession, "expected at least one runtime-scoped session-command provider");
  assert.ok(hasOmit, "expected at least one provider omitting standard commands");
  assert.deepEqual(payload, collectProviderCommands(), "output must be deterministic");
});
