import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SETTINGS_TRANSACTION_VERSION, settingsSubjectId } from "@/shared/settingsTransactions";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "@/host/remote/nativeRemoteProfile.testFixtures";
import { SettingsAuthority } from "./SettingsAuthority";

const root = createNativeRemoteProfile();

describe("SettingsAuthority managed-host persistence", () => {
  it("reads and atomically replaces settings through the live native profile owner", async () => {
    const generation = randomUUID();
    const authority = await SettingsAuthority.open({
      lease: {
        paths: { dataRoot: root() },
        generation,
        assertActive: (expected) => {
          if (expected !== generation) throw new Error("Fixture lease changed.");
        },
      },
      // The fixture starts a live managed profile and database writer; admission
      // itself is covered by the backend core integration suite.
      assertPreparedDatabaseForWrite: () => {},
    });
    try {
      const subject = { kind: "field", field: "themeMode" } as const;
      const snapshot = authority.snapshot([subject]);
      const result = await authority.mutate(
        {
          version: SETTINGS_TRANSACTION_VERSION,
          authorityId: snapshot.authorityId,
          edits: [
            {
              subject,
              expectedRevision: snapshot.revisions[settingsSubjectId(subject)]!,
              operation: "set",
              value: "light",
            },
          ],
        },
        () => true,
      );
      expect(result).toMatchObject({ status: "committed", sequence: 1 });
      expect(JSON.parse(await readFile(authority.settingsPath, "utf8"))).toMatchObject({
        themeMode: "light",
      });
    } finally {
      await authority.close();
    }
  });
});
