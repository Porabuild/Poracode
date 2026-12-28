// Browser port-forward URL helpers. These functions only parse and build
// strings; they never open a URL, fetch, or connect to a host.

/**
 * Parse `/s/<serverId>/<rest>` into `{ serverId, path }`.
 * Returns null when the path is not a relay visitor path.
 */
export function parseRelayVisitorPath(pathname) {
  const match = /^\/s\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) return null;
  let serverId;
  try {
    serverId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!serverId) return null;
  return {
    serverId,
    path: match[2] && match[2].length > 0 ? match[2] : "/",
  };
}

/** Raw HTTP endpoints are direct; HTTPS and relay visitor paths are not. */
export function isDirectEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || url.username || url.password) return false;
  if (parseRelayVisitorPath(url.pathname) || url.pathname.startsWith("/s/")) return false;
  return true;
}

/**
 * Explicit raw-TCP address for a forwarded port. Reachable only from the same
 * network as the desktop; never a substitute for the isolated browser entry URL.
 */
export function buildRawTcpUrl(advertisedHost, listenPort) {
  const trimmed = advertisedHost.trim();
  if (
    !trimmed ||
    /[\s/?#@\\]/u.test(trimmed) ||
    !Number.isInteger(listenPort) ||
    listenPort < 1 ||
    listenPort > 65535
  ) {
    throw new TypeError("Invalid forwarded address");
  }
  const formattedHost =
    trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
  const target = "http://" + formattedHost + ":" + listenPort + "/";
  if (!URL.canParse(target)) throw new TypeError("Invalid forwarded host");
  return target;
}

/** Build a fresh server-issued enter URL under the endpoint's base path. */
export function buildEnterUrl(endpoint, enterPath) {
  const url = new URL(endpoint);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    typeof enterPath !== "string" ||
    !/^\/forward\/[a-zA-Z0-9_-]+\/enter\?fwt=[a-zA-Z0-9_-]+$/u.test(enterPath)
  ) {
    throw new TypeError("Invalid port entry");
  }
  return url.origin + url.pathname.replace(/\/+$/u, "") + enterPath;
}
