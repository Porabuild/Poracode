import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { sessionVault } from "../packages/app_web/browser/session-vault.js";
import { sessionCustody, SessionSuperseded } from "../packages/app_web/browser/session-custody.js";

const scope = "https://local.test/root/";
const initial = { body: JSON.stringify({ grantType: "pairing-token" }) };
const rotation = { body: JSON.stringify({ grantType: "refresh_token" }) };
const active = () => true;
const signal = new AbortController().signal;
const bytes = (value) => new TextEncoder().encode(value);
const string = (data) => new TextDecoder().decode(data);
const browser = () => ({
  isSecureContext: true,
  indexedDB: new IDBFactory(),
  crypto: globalThis.crypto,
});

function channel(vault, extra = {}) {
  const calls = { resume: [], refresh: [], writes: [], requests: 0 };
  const port = {
    resumeSession(data) {
      calls.resume.push(string(data));
      return true;
    },
    adoptRotation(req, data) {
      assert.equal(req, rotation);
      calls.refresh.push(string(data));
      return true;
    },
    sessionDocument() {
      const data = bytes("updated");
      calls.writes.push(data);
      return data;
    },
  };
  const instance = sessionCustody(port, { browser: {}, vault, scope, ...extra });
  const issue = async () => {
    calls.requests++;
    return { status: 200, ok: true };
  };
  return { calls, issue, ...instance };
}

await test("receipt bytes are never retained by the vault caller after adoption and a stale writer cannot overwrite or delete", async () => {
  const platform = browser(),
    first = sessionVault(scope, platform),
    sibling = sessionVault(scope, platform);
  const old = await first.save(bytes("original"), null, true, active);
  const saved = await sibling.read();
  assert.equal(string(saved.bytes), "original");
  assert.deepEqual(saved.version, old);
  const next = await sibling.save(bytes("second"), old, false, active);
  assert.equal(old.pair, next.pair);
  assert.notEqual(old.revision, next.revision);
  assert.equal(await first.save(bytes("stale"), old, false, active), null);
  assert.equal(await first.forget(old), false);
  assert.equal(string((await first.read()).bytes), "second");
  assert.equal(await first.forget(next), true);
  assert.equal(await sibling.read(), null);
  assert.equal(await sibling.save(bytes("revival"), next, false, active), null);
});

await test("independent deployment scopes coexist and a cancelled write cannot publish a grant", async () => {
  const platform = browser();
  const a = sessionVault(scope, platform),
    b = sessionVault("https://local.test/second/", platform);
  const [aa, bb] = await Promise.all([
    a.save(bytes("1"), null, true, active),
    b.save(bytes("2"), null, true, active),
  ]);
  assert.notEqual(aa.pair, bb.pair);
  assert.equal(await a.save(bytes("3"), aa, true, () => false), null);
  assert.equal(string((await a.read()).bytes), "1");
  assert.equal(string((await b.read()).bytes), "2");
  assert.equal(await b.forget(aa), false);
});

await test("a read completing after a concurrent delete cannot restore an old credential", async () => {
  const platform = browser();
  const primary = sessionVault(scope, platform);
  const v = await primary.save(bytes("first"), null, true, active);
  const second = sessionVault(scope, {
    ...platform,
    crypto: {
      randomUUID: () => crypto.randomUUID(),
      subtle: {
        async decrypt(...args) {
          await primary.forget(v);
          return crypto.subtle.decrypt(...args);
        },
      },
    },
  });
  await assert.rejects(second.read(), /unavailable/u);
  assert.equal(await primary.read(), null);
});

await test("retirement while a restore is waiting drops the response and clears temporary bytes", async () => {
  const ready = Promise.withResolvers();
  const data = bytes("not shared");
  const staged = channel({ read: () => ready.promise });
  const read = staged.restore();
  await staged.retire();
  ready.resolve({ version: { pair: 1, revision: 1 }, bytes: data });
  assert.equal(await read, false);
  assert.equal(staged.calls.resume.length, 0);
  assert.ok(data.every((value) => value === 0));
  await assert.rejects(staged.exchange(rotation, signal, active, staged.issue), /retired/u);
  assert.equal(staged.calls.requests, 0);
});

for (const lock of [true, false]) {
  await test(
    "two holders adopt one rotation with " + (lock ? "Web Locks" : "a serialized document queue"),
    async () => {
      const platform = browser();
      const vault = sessionVault(scope, platform);
      await vault.save(bytes("original"), null, true, active);
      const calls = [];
      let queue = Promise.resolve();
      const locks = {
        request(name, opts, fn) {
          calls.push(name);
          assert.equal(opts.signal, signal);
          const done = queue.then(fn);
          queue = done.catch(() => {});
          return done;
        },
      };
      const opts = lock ? { browser: { navigator: { locks } } } : {};
      const one = channel(vault, opts),
        two = channel(vault, opts);
      assert.ok(await one.restore());
      assert.ok(await two.restore());
      await Promise.all([
        one.exchange(rotation, signal, active, one.issue),
        two.exchange(rotation, signal, active, two.issue),
      ]);
      assert.equal(one.calls.requests, 1);
      assert.equal(two.calls.requests, 0);
      assert.deepEqual(two.calls.refresh, ["updated"]);
      assert.ok(one.calls.writes[0].every((code) => code === 0));
      if (lock)
        assert.deepEqual(calls, ["poracode.blood.grant:" + scope, "poracode.blood.grant:" + scope]);
    },
  );
}

await test("a failed refresh releases the local queue for the next operation", async () => {
  const vault = sessionVault(scope, browser());
  await vault.save(bytes("original"), null, true, active);
  const a = channel(vault);
  assert.ok(await a.restore());
  const first = a.exchange(rotation, signal, active, async () => {
    throw new Error("offline");
  });
  const next = a.exchange(rotation, signal, active, a.issue);
  await assert.rejects(first, /offline/u);
  await next;
  assert.equal(a.calls.requests, 1);
  assert.equal(string((await vault.read()).bytes), "updated");
});

await test("re-pairing never carries another owner's credentials into the old tab", async () => {
  const vault = sessionVault(scope, browser());
  const old = await vault.save(bytes("first"), null, true, active);
  const c = channel(vault);
  assert.ok(await c.restore());
  await vault.save(bytes("second"), old, true, active);
  await assert.rejects(c.exchange(rotation, signal, active, c.issue), /replaced/u);
  assert.equal(c.calls.requests, 0);
  assert.deepEqual(c.calls.refresh, []);
  await c.retire();
  assert.equal(string((await vault.read()).bytes), "second");
});

await test("storage failure never replays pairing or refresh requests and discards a spent refresh on permanent failure", async () => {
  for (const failures of [2, 4]) {
    const vault = sessionVault(scope, browser());
    await vault.save(bytes("old"), null, true, active);
    const save = vault.save;
    const delays = [];
    let writes = 0,
      locked = false;
    vault.save = (...args) => {
      assert.ok(locked);
      if (++writes <= failures) throw new Error("storage");
      return save(...args);
    };
    const locks = {
      async request(_name, _opts, fn) {
        locked = true;
        try {
          return await fn();
        } finally {
          locked = false;
        }
      },
    };
    const owner = channel(vault, {
      browser: { navigator: { locks } },
      pause: (ms) => {
        assert.ok(locked);
        delays.push(ms);
      },
    });
    const follower = channel(vault);
    assert.ok(await owner.restore());
    assert.ok(await follower.restore());
    await owner.exchange(rotation, signal, active, owner.issue);
    assert.equal(locked, false);
    assert.equal(owner.calls.requests, 1);
    assert.deepEqual(delays, failures === 2 ? [250, 1000] : [250, 1000, 3000]);
    if (failures === 2) {
      assert.equal(string((await vault.read()).bytes), "updated");
      await follower.exchange(rotation, signal, active, follower.issue);
      assert.deepEqual(follower.calls.refresh, ["updated"]);
    } else {
      assert.equal(await vault.read(), null);
      await assert.rejects(
        follower.exchange(rotation, signal, active, follower.issue),
        /replaced/u,
      );
    }
    assert.equal(follower.calls.requests, 0);
  }
  const first = channel({
    read: () => null,
    save() {
      throw new Error("storage");
    },
  });
  await first.exchange(initial, signal, active, first.issue);
  assert.equal(first.calls.requests, 1);
});

await test("a late pending retry never rewrites credentials for a retired owner", async () => {
  const vault = sessionVault(scope, browser());
  await vault.save(bytes("old"), null, true, active);
  let live = true,
    writes = 0;
  vault.save = () => {
    writes++;
    throw new Error("storage");
  };
  const holder = channel(vault, {
    pause: (ms) => {
      assert.equal(ms, 250);
      live = false;
    },
  });
  assert.ok(await holder.restore());
  await holder.exchange(rotation, signal, () => live, holder.issue);
  assert.equal(holder.calls.requests, 1);
  assert.equal(writes, 1);
});

await test("a blocked open releases late handles and aborts a pending upgrade without publishing any credential", async () => {
  const request = {};
  let closed = 0,
    aborted = 0;
  const vault = sessionVault(scope, {
    ...browser(),
    indexedDB: {
      open() {
        return request;
      },
    },
  });
  const attempt = vault.read();
  request.onblocked();
  await assert.rejects(attempt, /unavailable/u);
  request.transaction = {
    abort() {
      aborted++;
    },
  };
  request.onupgradeneeded();
  request.result = {
    close() {
      closed++;
    },
  };
  request.onsuccess();
  assert.equal(aborted, 1);
  assert.equal(closed, 1);
});

await test("WebKit result getter failure and transaction abort both reject without returning an absent key", async () => {
  for (const fail of ["read", "abort"]) {
    const req = {},
      txn = {
        objectStore() {
          return {
            get() {
              return req;
            },
          };
        },
        abort() {},
      };
    let closed = 0;
    const db = {
      close() {
        closed++;
      },
      transaction() {
        return txn;
      },
    };
    const opened = { result: db };
    const vault = sessionVault(scope, { ...browser(), indexedDB: { open: () => opened } });
    const pending = vault.read();
    opened.onsuccess();
    await Promise.resolve();
    if (fail === "read") {
      Object.defineProperty(req, "result", {
        get() {
          throw new Error("cannot decode");
        },
      });
      assert.doesNotThrow(() => req.onsuccess());
    } else txn.onabort();
    await assert.rejects(pending, /unavailable/u);
    assert.equal(closed, 1);
  }
});

await test("timed out opens and reads are aborted before a late success and an explicit retry can proceed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const open = {};
  let closes = 0,
    aborts = 0;
  const tx = {
    abort() {
      aborts++;
    },
    objectStore() {
      return {
        get() {
          return {};
        },
      };
    },
  };
  const db = {
    close() {
      closes++;
    },
    transaction: () => tx,
  };
  const vault = sessionVault(scope, { ...browser(), indexedDB: { open: () => open } });
  const first = vault.read();
  t.mock.timers.tick(10000);
  await assert.rejects(first, /unavailable/u);
  open.result = db;
  open.onsuccess();
  assert.equal(closes, 1);
  const retry = vault.read();
  open.onsuccess();
  await Promise.resolve();
  t.mock.timers.tick(10000);
  await assert.rejects(retry, /unavailable/u);
  assert.equal(aborts, 1);
  assert.equal(closes, 2);
});

await test("request success alone cannot commit or revive an aborted or timed out write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const timeout of [false, true]) {
    const ready = Promise.withResolvers();
    const req = {};
    let aborts = 0,
      closes = 0,
      puts = 0;
    const store = {
      get: () => req,
      put() {
        puts++;
      },
    };
    const tx = {
      objectStore() {
        return store;
      },
      abort() {
        aborts++;
      },
    };
    const db = {
      close() {
        closes++;
      },
      transaction() {
        return tx;
      },
    };
    const open = { result: db };
    const vault = sessionVault(scope, {
      ...browser(),
      indexedDB: {
        open() {
          ready.resolve();
          return open;
        },
      },
    });
    const pending = vault.save(bytes("local"), null, true, active);
    await ready.promise;
    open.onsuccess();
    await Promise.resolve();
    req.onsuccess();
    assert.equal(puts, 1);
    if (timeout) t.mock.timers.tick(10000);
    else tx.onabort();
    tx.oncomplete();
    await assert.rejects(pending, /unavailable/u);
    assert.equal(aborts, 1);
    assert.equal(closes, 1);
  }
});

await test("a superseded operation may not commit when IndexedDB finally becomes available", async () => {
  const ready = Promise.withResolvers();
  let current = true;
  const factory = new IDBFactory();
  const platform = browser();
  const vault = sessionVault(scope, {
    ...platform,
    indexedDB: {
      open(...args) {
        ready.resolve();
        return factory.open(...args);
      },
    },
  });
  const pending = vault.save(bytes("old"), null, true, () => current);
  await ready.promise;
  current = false;
  assert.equal(await pending, null);
  assert.equal(await vault.read(), null);
});

await test("a successful re-pair that cannot persist retires only the exact superseded grant", async () => {
  for (const concurrent of [false, true]) {
    const platform = browser();
    const vault = sessionVault(scope, platform);
    const sibling = sessionVault(scope, platform);
    const version = await vault.save(bytes("old"), null, true, active);
    const client = channel(vault);
    assert.ok(await client.restore());
    vault.save = async () => {
      if (concurrent) assert.ok(await sibling.save(bytes("newer"), version, true, active));
      throw new Error("storage full");
    };
    await client.exchange(initial, signal, active, client.issue);
    assert.equal(client.calls.requests, 1);
    assert.ok(client.calls.writes[0].every((code) => code === 0));
    const remaining = await sibling.read();
    if (concurrent) assert.equal(string(remaining.bytes), "newer");
    else assert.equal(remaining, null);
  }
});

await test("refusing a pairing preserves the previous grant and an expired refresh cannot be spent in a sibling", async () => {
  const vault = sessionVault(scope, browser());
  const version = await vault.save(bytes("kept"), null, true, active);
  const a = channel(vault);
  const b = channel(vault);
  assert.ok(await a.restore());
  assert.ok(await b.restore());
  await a.exchange(initial, signal, active, async () => ({ ok: false, status: 403 }));
  assert.deepEqual((await vault.read()).version, version);
  assert.ok(await a.restore());
  await a.exchange(rotation, signal, active, async () => ({
    ok: false,
    status: 401,
    grantRejected: true,
  }));
  assert.equal(await vault.read(), null);
  await assert.rejects(b.exchange(rotation, signal, active, b.issue), (error) => {
    assert.ok(error instanceof SessionSuperseded);
    assert.match(error.message, /replaced/u);
    return true;
  });
  assert.equal(b.calls.requests, 0);
});

await test("policy and transport failures preserve the exact stored grant across sibling tabs", async () => {
  const vault = sessionVault(scope, browser());
  const version = await vault.save(bytes("unspent"), null, true, active);
  const a = channel(vault);
  const b = channel(vault);
  assert.ok(await a.restore());
  assert.ok(await b.restore());
  for (const status of [0, 400, 401, 403, 429, 500, 503]) {
    await a.exchange(rotation, signal, active, async () => ({ ok: false, status }));
    const saved = await vault.read();
    assert.deepEqual(saved.version, version);
    assert.equal(string(saved.bytes), "unspent");
    saved.bytes.fill(0);
  }
  await b.exchange(rotation, signal, active, b.issue);
  assert.equal(b.calls.requests, 1);
  await a.exchange(rotation, signal, active, a.issue);
  assert.equal(a.calls.requests, 0);
  assert.deepEqual(a.calls.refresh, ["updated"]);
});
