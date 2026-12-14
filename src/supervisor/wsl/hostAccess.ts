/**
 * Resolve how a process running *inside* a WSL distro can reach a service bound
 * on the Windows host (the Crossagents MCP ingress binds `0.0.0.0` on Windows for
 * exactly this reason). The answer depends on the distro's networking mode:
 *
 * - NAT (classic WSL2 default): the host is reachable at the distro's default
 *   route gateway IP (e.g. `172.x.x.1`). Loopback (`127.0.0.1`) inside the
 *   distro does NOT reach the host, so the launch URL's loopback host must be
 *   rewritten to that gateway IP.
 * - Mirrored (`networkingMode=mirrored` in `.wslconfig`): Linux processes reach
 *   host-bound services over `localhost` directly. The correct behavior is to
 *   leave the native `127.0.0.1` URL untouched — no rewrite.
 *
 * The previous approach read the `nameserver` from the distro's
 * `/etc/resolv.conf` and treated it as the gateway. That only holds on OLD WSL
 * defaults; it breaks under DNS tunneling (modern WSL ≥ 2.2 ⇒ virtual
 * `10.255.255.254`), mirrored mode (nameserver is the host's real DNS server,
 * i.e. the wrong machine), and custom DNS (`generateResolvConf=false`). We now
 * probe the live distro through the managed native host for its networking
 * mode + default route. The host also performs the bounded UNC resolv.conf
 * fallback when the distro probe cannot establish a route.
 *
 * Windows-only: returns `undefined` on macOS/Linux (no WSL) and on any failure,
 * which callers treat as "not reachable" — they then decline to hand the agent
 * an unreachable loopback URL rather than guess.
 */

/**
 * How an in-distro process reaches the host-bound service.
 * - `gateway`: rewrite the loopback URL host to `ip` (NAT mode).
 * - `loopback`: the native `127.0.0.1` URL works as-is (mirrored mode).
 */
export type WslHostAccess = { kind: "gateway"; ip: string } | { kind: "loopback" };

export interface WslHostAccessResolver {
  resolveHostAccess(distro: string): Promise<WslHostAccess | undefined>;
}

export type WslHostAccessProbe = (
  distro: string,
) => Promise<WslHostAccess | null | undefined>;

/** Short TTL so repeated launches don't repeat the host probe, but a mode/route
 *  change (e.g. editing `.wslconfig` + `wsl --shutdown`) is picked up quickly. */
const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  value: WslHostAccess | undefined;
  expiresAt: number;
}

export interface WslHostAccessDependencies {
  probe?: WslHostAccessProbe;
}

const cache = new Map<string, CacheEntry>();

/** Test hook: drop the per-distro cache. */
export function clearWslHostAccessCache(): void {
  cache.clear();
}

/**
 * Resolve host access for a distro (Windows-only). Cached per distro for a
 * short TTL. Returns `undefined` on non-Windows hosts and when nothing worked.
 */
export async function resolveWslHostAccess(
  distro: string,
  probe?: WslHostAccessProbe,
): Promise<WslHostAccess | undefined> {
  if (process.platform !== "win32") return undefined;
  const now = Date.now();
  const cached = cache.get(distro);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = await computeWslHostAccess(distro, probe ? { probe } : {});
  cache.set(distro, { value, expiresAt: now + CACHE_TTL_MS });
  return value;
}

export async function computeWslHostAccess(
  distro: string,
  dependencies: WslHostAccessDependencies = {},
): Promise<WslHostAccess | undefined> {
  try {
    return (await dependencies.probe?.(distro)) ?? undefined;
  } catch {
    return undefined;
  }
}
