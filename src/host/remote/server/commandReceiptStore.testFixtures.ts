import { vi } from "vitest";
import type { RemoteCommandClaim } from "@/host/db/remoteCommandReceipts";

// Transport-only tests stub the command boundary, never the SQLite facade.
export const dbClaimRemoteCommand = vi.fn<() => RemoteCommandClaim>(() => ({ state: "claimed" }));
export const dbCompleteRemoteCommand = vi.fn<(id: string, response: unknown) => void>();
export const dbFailRemoteCommand = vi.fn<(id: string) => void>();

vi.mock("@/host/remote/server/commandReceiptStore", () => ({
  remoteCommandReceipts: (id: string) => ({
    claim: dbClaimRemoteCommand,
    complete: (response: unknown) => dbCompleteRemoteCommand(id, response),
    fail: () => dbFailRemoteCommand(id),
    reset: vi.fn<() => void>(),
    uncertain: vi.fn<() => void>(),
  }),
}));
