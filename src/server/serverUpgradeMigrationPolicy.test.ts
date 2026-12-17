import { describe, expect, it } from "vitest";
import { describeMigrationRollbackPolicy } from "@/shared/host/db/databaseRegistry";
import {
  candidateMigrationPolicyFromEntries,
  parseCandidateMigrationPolicy,
  planServerUpgradeMigrations,
} from "./serverUpgradeMigrationPolicy";

const ROLLBACK_SAFE = candidateMigrationPolicyFromEntries(46, [
  { version: 45, name: "journal", rollback: "rollback-compatible" },
  { version: 46, name: "anchor", rollback: "rollback-compatible" },
]);
const FORWARD_ONLY = candidateMigrationPolicyFromEntries(47, [
  { version: 45, name: "journal", rollback: "rollback-compatible" },
  { version: 46, name: "anchor", rollback: "rollback-compatible" },
  { version: 47, name: "receipt principal", rollback: "forward-only" },
]);

describe("serverUpgradeMigrationPolicy", () => {
  describe("planServerUpgradeMigrations", () => {
    it("schema 44 against a candidate at schema 46 with only rollback-compatible migrations pending", () => {
      const plan = planServerUpgradeMigrations({
        currentSchemaVersion: 44,
        candidate: ROLLBACK_SAFE,
      });
      expect(plan).toEqual({
        currentSchemaVersion: 44,
        latestSchemaVersion: 46,
        migrationPending: true,
        pending: [
          { version: 45, name: "journal", rollback: "rollback-compatible" },
          { version: 46, name: "anchor", rollback: "rollback-compatible" },
        ],
        forwardOnlyPending: [],
        rollbackCompatible: true,
        backupRequired: false,
        schemaAlreadyAdvanced: false,
      });
    });

    it("schema 46 against a candidate at schema 47 with a forward-only migration pending", () => {
      const plan = planServerUpgradeMigrations({
        currentSchemaVersion: 46,
        candidate: FORWARD_ONLY,
      });
      expect(plan).toEqual({
        currentSchemaVersion: 46,
        latestSchemaVersion: 47,
        migrationPending: true,
        pending: [{ version: 47, name: "receipt principal", rollback: "forward-only" }],
        forwardOnlyPending: [{ version: 47, name: "receipt principal", rollback: "forward-only" }],
        rollbackCompatible: false,
        backupRequired: true,
        schemaAlreadyAdvanced: false,
      });
    });

    it("schema 45 against a candidate at schema 47 with compatible and forward-only migrations both pending", () => {
      const plan = planServerUpgradeMigrations({
        currentSchemaVersion: 45,
        candidate: FORWARD_ONLY,
      });
      expect(plan).toEqual({
        currentSchemaVersion: 45,
        latestSchemaVersion: 47,
        migrationPending: true,
        pending: [
          { version: 46, name: "anchor", rollback: "rollback-compatible" },
          { version: 47, name: "receipt principal", rollback: "forward-only" },
        ],
        forwardOnlyPending: [{ version: 47, name: "receipt principal", rollback: "forward-only" }],
        rollbackCompatible: false,
        backupRequired: true,
        schemaAlreadyAdvanced: false,
      });
    });

    it("schema 52 against the real schema-53 growing-head upgrade", () => {
      const candidate = candidateMigrationPolicyFromEntries(
        53,
        describeMigrationRollbackPolicy().filter(({ version }) => version <= 53),
      );
      const migration = {
        version: 53,
        name: "runtime growing head blocks",
        rollback: "forward-only",
      };
      const plan = planServerUpgradeMigrations({ currentSchemaVersion: 52, candidate });
      expect(plan).toEqual({
        currentSchemaVersion: 52,
        latestSchemaVersion: 53,
        migrationPending: true,
        pending: [migration],
        forwardOnlyPending: [migration],
        rollbackCompatible: false,
        backupRequired: true,
        schemaAlreadyAdvanced: false,
      });
    });

    it("schema 53 against the real schema-54 payload-origin custody upgrade", () => {
      const candidate = candidateMigrationPolicyFromEntries(
        54,
        describeMigrationRollbackPolicy().filter(({ version }) => version <= 54),
      );
      const migration = {
        version: 54,
        name: "runtime payload origin custody",
        rollback: "forward-only",
      };
      const plan = planServerUpgradeMigrations({ currentSchemaVersion: 53, candidate });
      expect(plan).toEqual({
        currentSchemaVersion: 53,
        latestSchemaVersion: 54,
        migrationPending: true,
        pending: [migration],
        forwardOnlyPending: [migration],
        rollbackCompatible: false,
        backupRequired: true,
        schemaAlreadyAdvanced: false,
      });
    });

    it("a fresh root with no recorded schema version", () => {
      const plan = planServerUpgradeMigrations({
        currentSchemaVersion: null,
        candidate: FORWARD_ONLY,
      });
      expect(plan).toEqual({
        currentSchemaVersion: null,
        latestSchemaVersion: 47,
        migrationPending: false,
        pending: [],
        forwardOnlyPending: [],
        rollbackCompatible: true,
        backupRequired: false,
        schemaAlreadyAdvanced: false,
      });
    });

    it("schema 46 data against a candidate also at schema 46", () => {
      const plan = planServerUpgradeMigrations({
        currentSchemaVersion: 46,
        candidate: ROLLBACK_SAFE,
      });
      expect(plan).toEqual({
        currentSchemaVersion: 46,
        latestSchemaVersion: 46,
        migrationPending: false,
        pending: [],
        forwardOnlyPending: [],
        rollbackCompatible: true,
        backupRequired: false,
        schemaAlreadyAdvanced: false,
      });
    });

    it("schema 47 data against a candidate capped at schema 46", () => {
      const plan = planServerUpgradeMigrations({
        currentSchemaVersion: 47,
        candidate: ROLLBACK_SAFE,
      });
      expect(plan).toEqual({
        currentSchemaVersion: 47,
        latestSchemaVersion: 46,
        migrationPending: false,
        pending: [],
        forwardOnlyPending: [],
        rollbackCompatible: true,
        backupRequired: false,
        schemaAlreadyAdvanced: true,
      });
    });
  });

  describe("parseCandidateMigrationPolicy", () => {
    it("the doctor report shape with additive top-level fields", () => {
      // `doctor --json` reports latestSchemaVersion/rollbackCompatibleThrough/
      // forwardOnly/registry; the upgrader must read the policy without
      // refusing the candidate over the report's own additive fields.
      const policy = parseCandidateMigrationPolicy({
        latestSchemaVersion: 47,
        rollbackCompatibleThrough: 46,
        forwardOnly: [{ version: 47, name: "x" }],
        registry: [
          { version: 46, name: "anchor", rollback: "rollback-compatible" },
          { version: 47, name: "x", rollback: "forward-only" },
        ],
      });
      expect(policy).toEqual({
        latestSchemaVersion: 47,
        registry: [
          { version: 46, name: "anchor", rollback: "rollback-compatible" },
          { version: 47, name: "x", rollback: "forward-only" },
        ],
      });
    });

    it("a minimal consistent policy", () => {
      expect(
        parseCandidateMigrationPolicy({
          latestSchemaVersion: 47,
          registry: [{ version: 47, name: "x", rollback: "forward-only" }],
        }),
      ).toEqual({
        latestSchemaVersion: 47,
        registry: [{ version: 47, name: "x", rollback: "forward-only" }],
      });
    });

    it("no report at all", () => {
      expect(parseCandidateMigrationPolicy(null)).toBeNull();
    });

    it("a latestSchemaVersion beyond the registry's last version", () => {
      expect(
        parseCandidateMigrationPolicy({
          latestSchemaVersion: 99,
          registry: [{ version: 47, name: "x", rollback: "forward-only" }],
        }),
      ).toBeNull();
    });

    it("registry versions that do not strictly increase", () => {
      expect(
        parseCandidateMigrationPolicy({
          latestSchemaVersion: 2,
          registry: [
            { version: 2, name: "b", rollback: "rollback-compatible" },
            { version: 1, name: "a", rollback: "rollback-compatible" },
          ],
        }),
      ).toBeNull();
    });

    it("a migration with an unknown rollback class", () => {
      expect(
        parseCandidateMigrationPolicy({
          latestSchemaVersion: 1,
          registry: [{ version: 1, name: "a", rollback: "sometimes" }],
        }),
      ).toBeNull();
    });
  });
});
