import { createHash } from "node:crypto";
import { collectMuseBilling, MUSE_PROVIDER_ID } from "@poracode/agents-usage";
import type { HostPort, UsageSnapshot } from "@poracode/agents-usage";
import type { UsageProfileSource } from "../../runtime/usageProfileTypes";
import { collectMuseCliUsage, createMuseUsageDeps, type MuseUsageDeps } from "./usage";

/** CLI quota plus optional billed spend; the fingerprint retires another account's reading. */
export interface MuseUsageProfileOptions {
  /** Live WSL distros from the shared supervisor composition (never a Muse branch). */
  activeWslDistros: () => readonly string[];
  /** Injectable for tests; defaults to the real CLI runner. */
  deps?: MuseUsageDeps;
}

/** Optional billed-spend rate limit, scoped to the exact cookie/team it came from. */
interface BillingCooldown {
  key: string;
  until: number;
}

/** A bare 429 without Retry-After still backs the optional source off once. */
const DEFAULT_BILLING_COOLDOWN_MS = 15 * 60_000;

/**
 * The CLI's quota is authoritative and browser-independent. Optional billed
 * spend is enrichment for the linked dashboard team: its absence or failure
 * never downgrades healthy CLI meters, and its rate limit stays scoped to that
 * cookie/team instead of putting the CLI behind a provider-wide cooldown.
 *
 * The returned source is stateful; `UsageService` creates one per lifetime.
 */
export function createMuseUsageProfileSource(options: MuseUsageProfileOptions): UsageProfileSource {
  const deps = options.deps ?? createMuseUsageDeps({ activeWslDistros: options.activeWslDistros });
  let cooldown: BillingCooldown | undefined;
  // Last good bill for one link, so an optional-spend backoff keeps showing it
  // instead of blanking the row. Another link never reuses this value.
  let lastCost: { key: string; cost: NonNullable<UsageSnapshot["cost"]> } | undefined;
  return {
    collectors: [
      {
        providerId: MUSE_PROVIDER_ID,
        collect: async (host: HostPort, collectOptions?: { signal?: AbortSignal }) => {
          const now = host.now();
          const quota = await collectMuseCliUsage(now, deps, collectOptions?.signal);
          // Only shutdown cancels the optional read. An independently linked
          // team still has a 30-day bill when this CLI is missing or signed out,
          // so billed spend is attached to whatever quota status came back.
          if (collectOptions?.signal?.aborted) return quota;
          // Read the link once: the same cookie/team that scoped the request is
          // what cacheIdentity must still match after collection.
          const cookie = (await host.credentials.getSecret(MUSE_PROVIDER_ID, "cookie"))?.trim();
          const teamId = (await host.credentials.getSecret(MUSE_PROVIDER_ID, "teamId"))?.trim();
          if (!cookie || !teamId) return quota;
          const spend = await readOptionalSpend(host, now, cookie, teamId);
          cooldown = spend.cooldown ?? undefined;
          return spend.cost ? { ...quota, cost: spend.cost } : quota;
        },
        cacheIdentity: async (host) => {
          // CLI quota belongs to the CLI account, and the optional spend belongs
          // to the linked cookie/team. Only nonsecret metadata enters this hash.
          const cliAccount = await deps.readCliAccountIdentity();
          const cookie =
            (await host.credentials.getSecret(MUSE_PROVIDER_ID, "cookie"))?.trim() ?? "";
          const teamId =
            (await host.credentials.getSecret(MUSE_PROVIDER_ID, "teamId"))?.trim() ?? "";
          // Snapshot the live scope once and sort that same copy for both the
          // probes and the hash, so distro order can never change the identity.
          const distros = [...new Set(options.activeWslDistros())].sort();
          const wslAccounts: string[] = [];
          for (const distro of distros) {
            wslAccounts.push(`${distro}:${await deps.readWslAccountIdentity(distro)}`);
          }
          return createHash("sha256")
            .update(
              JSON.stringify({
                cliQuota: 1,
                cliAccount,
                wslScope: distros.join(","),
                wslAccounts,
                cookie,
                teamId,
              }),
            )
            .digest("hex");
        },
      },
    ],
  };

  /** Read billed spend at most once per cooldown window for the same link. */
  async function readOptionalSpend(
    host: HostPort,
    now: number,
    cookie: string,
    teamId: string,
  ): Promise<{ cost?: UsageSnapshot["cost"]; cooldown?: BillingCooldown }> {
    const key = createHash("sha256").update(JSON.stringify({ cookie, teamId })).digest("hex");
    const retained = lastCost?.key === key ? { cost: lastCost.cost } : {};
    if (cooldown?.key === key && cooldown.until > now) {
      return { ...retained, cooldown };
    }
    const billing = await collectMuseBilling(host, cookie, teamId, now);
    // Only the optional source's own Retry-After sets a cooldown, and it is
    // never written to the provider snapshot, so CLI polling stays untouched.
    // A bare 429 still backs this optional source off for the default window.
    if (billing.status === "rate-limited") {
      // Keep the last good bill for this link during the backoff window.
      return {
        ...retained,
        cooldown: {
          key,
          until: billing.rateLimitedUntil ?? now + DEFAULT_BILLING_COOLDOWN_MS,
        },
      };
    }
    if (billing.status === "ok") {
      lastCost = { key, cost: billing.cost };
      return { cost: billing.cost };
    }
    lastCost = undefined;
    return {};
  }
}
