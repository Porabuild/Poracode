import { describe, expect, it } from "vitest";
import { REMOTE_CONTRACT_REGISTRY } from "../../../src/shared/remote/contract/registry";
import { REMOTE_PROCEDURE_SPECS } from "../../../src/shared/remote/procedures";
import { ipcProcedureMap } from "../../../src/shared/ipc/procedureMap";

describe("remote v3 binding-format artifacts", () => {
  it("registry route and procedure names stay aligned with ipc and specs", () => {
    for (const procedure of REMOTE_CONTRACT_REGISTRY.procedures) {
      expect(procedure.name in REMOTE_PROCEDURE_SPECS).toBe(true);
      expect(procedure.name in ipcProcedureMap).toBe(true);
    }
  });
});
