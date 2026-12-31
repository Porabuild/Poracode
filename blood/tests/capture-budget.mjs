import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";

// All loopback clients share one hostd grant exchange budget. Mirror
// native/hostd/src/http.rs and managed_auth::ExchangeLimits. This test
// harness issues grants sequentially and never persists a credential.
const maxAttempts = 20;
const windowMs = 300_000;

// Managed desktop sessions and captures share a loopback bucket. Leave
// one exchange for the owner's own connection, including after a renewal.
export function managedExchangeBudget(root, clock = Date.now, pause = delay) {
  return exchangeBudget(root, clock, pause, 1);
}

export function exchangeBudget(root, clock = Date.now, pause = delay, reserved = 0) {
  if (!Number.isInteger(reserved) || reserved < 0 || reserved >= maxAttempts)
    throw Error("Invalid reserved exchange count");
  const path = join(root, "visual-exchanges.json");
  return async function pair(exchange) {
    let receipts = [];
    try {
      receipts = JSON.parse(await readFile(path, "utf8"));
      if (
        !Array.isArray(receipts) ||
        receipts.length > maxAttempts ||
        receipts.some(
          (t, i) => !Number.isSafeInteger(t) || t > clock() || (i > 0 && t < receipts[i - 1]),
        )
      )
        throw Error("Invalid capture exchange budget");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    // Reserve capacity before requesting a one-shot link. A sliding bound
    // also covers slow exchanges spanning the host's fixed window boundary.
    while (receipts.length >= maxAttempts - reserved) {
      const remaining = receipts[0] + windowMs - clock();
      if (remaining > 0) await pause(remaining);
      receipts = receipts.filter((t) => t + windowMs > clock());
    }
    try {
      return await exchange();
    } finally {
      // Count failed attempts as hostd does. Receipt time is conservative.
      receipts.push(clock());
      await writeFile(path, JSON.stringify(receipts.filter((t) => t + windowMs > clock())), {
        mode: 0o600,
      });
    }
  };
}
