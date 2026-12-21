import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { remoteHttpErrorSchema } from "@/shared/remote/protocol/wire";
import { REMOTE_PROCEDURE_CONTRACTS } from "@/shared/remote/contract/procedures";
import { REMOTE_PROCEDURE_RESULT_FIXTURES } from "@/shared/remote/contract/goldens/procedureFixtures";
import { isRemoteProcedure } from "@/shared/remote/procedures";
import { FIXTURE_THREAD_ID } from "./harness/labFixtures";
import { PROCEDURE_REQUEST_FIXTURES } from "./harness/procedureFixtures";
import { resolveProcedureSchemas } from "./harness/schemaValidation";
import { startProtocolHost } from "./helpers/protocolHost";

const scopes = [...new Set(REMOTE_PROCEDURE_CONTRACTS.map((contract) => contract.scope))];
describe.each(["desktop", "helper"])("real %s host procedure envelopes", (mode) => {
  describe.each(scopes)("with only %s", (scope) => {
    let fixture: Awaited<ReturnType<typeof startProtocolHost>>;
    beforeAll(async () => {
      fixture = await startProtocolHost(
        mode,
        ({ type }) => (isRemoteProcedure(type) ? REMOTE_PROCEDURE_RESULT_FIXTURES[type] : null),
        [scope],
      );
    });
    afterAll(async () => fixture?.dispose());
    it("grants exactly the requested scope", () => {
      expect(fixture.session.scopes).toEqual([scope]);
    });

    it.each(REMOTE_PROCEDURE_CONTRACTS.filter((contract) => contract.scope === scope))(
      "dispatches $name with its declared result",
      async ({ name, requestSchema, resultKind }) => {
        if (!isRemoteProcedure(name)) throw new Error("Missing procedure " + name);
        const input = PROCEDURE_REQUEST_FIXTURES[name] as Record<string, unknown>;
        const payload = { ...input };
        for (const key of ["projectLocation", "worktreeLocation", "location"]) {
          if (typeof payload[key] === "object" && payload[key]) payload[key] = fixture.location;
        }
        // A reopen needs an existing ID and must use the model and presentation saved by the host.
        if (name === "ensureThreadRunning") payload.threadId = FIXTURE_THREAD_ID;
        const requested = requestSchema.parse(payload);
        const expected =
          name === "ensureThreadRunning"
            ? requestSchema.parse({
                ...payload,
                config: { model: "sample" },
                presentationMode: "terminal",
              })
            : requested;
        const start = fixture.calls.length;
        const headers =
          scope === "session:read"
            ? { authorization: fixture.headers.authorization }
            : fixture.headers;
        const response = await fetch(fixture.host.httpBaseUrl + "/api/git/call", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ procedure: name, payload }),
        });
        const body = await response.json();
        expect(response.status).toBe(200);
        const calls = fixture.calls.slice(start);
        expect(calls.map((call) => call.type)).toEqual([name]);
        expect(requestSchema.parse(calls[0]?.payload)).toEqual(expected);
        const schema = resolveProcedureSchemas(name).responseSchema;
        if (!schema) throw new Error("Missing procedure response schema");
        schema.parse(body);
        expect(body).toEqual(
          resultKind === "omitted" ? {} : { result: REMOTE_PROCEDURE_RESULT_FIXTURES[name] },
        );
      },
    );
    it.each(
      REMOTE_PROCEDURE_CONTRACTS.filter(
        (contract) => contract.scope !== scope || scope !== "session:read",
      ),
    )("rejects $name without scope or writer version", async ({ name, scope: required }) => {
      const start = fixture.calls.length;
      const response = await fetch(fixture.host.httpBaseUrl + "/api/git/call", {
        method: "POST",
        headers: {
          authorization: fixture.headers.authorization,
          "content-type": "application/json",
        },
        body: JSON.stringify({ procedure: name, payload: {} }),
      });
      expect(response.status).toBe(scope === required ? 409 : 403);
      expect(remoteHttpErrorSchema.parse(await response.json()).error.code).toBe(
        scope === required ? "protocol_version_mismatch" : "missing_scope",
      );
      expect(fixture.calls).toHaveLength(start);
    });
  });
});
