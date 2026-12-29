import { sessionVault } from "./session-vault.js";

// Fail closed on a different pairing, including after a tab replacement.
// Transient vault and network failures remain eligible for a new attempt.
export class SessionSuperseded extends Error {}

const localQueues = new Map();

function exclusive(locks, scope, signal, task) {
  const name = "poracode.blood.grant:" + scope;
  if (locks?.request) return locks.request(name, { signal }, task);
  // Older web views still serialize refreshes within their own document.
  // IndexedDB checks the observed version again for cross-tab races.
  const prior = localQueues.get(name) ?? Promise.resolve();
  const next = prior.then(task, task);
  localQueues.set(name, next);
  const clear = () => {
    if (localQueues.get(name) === next) localQueues.delete(name);
  };
  next.then(clear, clear);
  return next;
}

// All tabs of one deployed application share one durable grant. An
// explicit pairing starts a new lineage. A refresh may advance only the
// lineage this tab actually read, even when two tabs get a 401 together.
export function sessionCustody(port, options = {}) {
  const scope = options.scope ?? new URL("../../", import.meta.url).href;
  const browser = options.browser ?? globalThis;
  const pause = options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let observed = null;
  let generation = 0;
  let retired = false;
  let vault;
  let locks;
  try {
    if (!options.disabled) {
      locks = browser.navigator?.locks;
      vault = options.vault ?? sessionVault(scope, browser);
    }
  } catch {
    // A blocked vault never downgrades to plaintext storage.
  }
  async function restore() {
    if (!vault) return false;
    const ticket = ++generation;
    let entry;
    try {
      entry = await vault.read();
      if (generation !== ticket || retired || !entry || !port.resumeSession(entry.bytes))
        return false;
      observed = entry.version;
      return true;
    } catch {
      return false;
    } finally {
      entry?.bytes.fill(0);
    }
  }

  async function retire() {
    generation++;
    retired = true;
    const seen = observed;
    observed = null;
    if (!seen) return;
    try {
      await vault.forget(seen);
    } catch {
      /* No fallback store. */
    }
  }

  async function exchange(req, signal, current, perform) {
    const initial = JSON.parse(req.body).grantType === "pairing-token";
    if (!current() || signal.aborted) return;
    if (initial) {
      generation++;
      observed = null;
      retired = false;
    } else if (retired) {
      throw new SessionSuperseded("Session has been retired");
    }
    const ticket = generation;
    const valid = () => ticket === generation && current();
    if (!vault || (!initial && !observed)) return perform();
    let entered = false;
    const run = async () => {
      entered = true;
      if (!valid() || signal.aborted) return;
      let saved;
      try {
        try {
          saved = await vault.read();
        } catch {
          // A temporary storage outage may not break an explicit pairing
          // or cause a second exchange under an obsolete refresh token.
          if (initial && valid() && !signal.aborted) return perform();
          throw new Error("Session storage unreadable");
        }
        if (!valid() || signal.aborted) return;
        if (!initial) {
          if (!observed || !saved || saved.version.pair !== observed.pair)
            throw new SessionSuperseded("Session has been replaced");
          if (saved.version.revision !== observed.revision) {
            if (!port.adoptRotation(req, saved.bytes))
              throw new SessionSuperseded("Rotated session refused");
            observed = saved.version;
            return;
          }
        }
        const { status, ok, grantRejected } = await perform();
        if (!valid()) return;
        if (!ok || status !== 200) {
          // A proxy denial, blocked origin or expired bearer is not a
          // refusal of this grant. Only the protocol decoder can retire it.
          if (!initial && grantRejected === true) await retire();
          return;
        }
        const grant = port.sessionDocument();
        if (grant) {
          try {
            // Keep the lock until the replacement is durable or the spent
            // token has been retired. Only the local write can be retried.
            const delays = initial ? [0] : [0, 250, 1000, 3000];
            for (const delay of delays) {
              if (delay) await pause(delay);
              if (!valid()) return;
              try {
                const committed = await vault.save(grant, saved?.version ?? null, initial, valid);
                if (valid() && committed) observed = committed;
                return;
              } catch {
                // Storage can be blocked even in an authenticated document.
              }
            }
          } finally {
            grant.fill(0);
          }
        }
        // An accepted new pairing supersedes the old one even when its
        // new key can't be stored. Forget only the exact prior revision.
        // Another tab may already have published a different grant.
        if (initial) {
          if (valid() && saved) await vault.forget(saved.version).catch(() => {});
        } else if (valid()) await retire();
      } finally {
        saved?.bytes.fill(0);
      }
    };
    try {
      await exclusive(locks, scope, signal, run);
    } catch (error) {
      if (!entered && initial && valid() && !signal.aborted) return perform();
      throw error;
    }
  }
  return { restore, exchange, retire };
}
