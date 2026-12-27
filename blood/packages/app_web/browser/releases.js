const keys = {
  seen: "changelog-seen-version",
  acknowledged: "changelog-ack-version",
  hidden: "whatsnew-hidden",
  cache: "changelog-cache",
};

export function releaseStorage(store) {
  function read(key) {
    try {
      const current = "poracode-" + keys[key];
      const saved = store.getItem(current);
      if (saved !== null) return saved;
      const prior = store.getItem("lightcode-" + keys[key]);
      if (prior !== null) store.setItem(current, prior);
      return prior;
    } catch {
      return null;
    }
  }
  function save(key, value) {
    try {
      store.setItem("poracode-" + keys[key], value);
    } catch {
      /* Memory-only storage is supported. */
    }
  }
  return { read, save };
}

export function releases(port, redraw, readBody) {
  let store;
  try {
    store = globalThis.localStorage;
  } catch {
    /* Private browsing. */
  }
  const disk = releaseStorage(store);
  const marker = {
    seen: disk.read("seen") ?? "",
    acknowledged: disk.read("acknowledged") ?? "",
    hidden: disk.read("hidden") === "true",
  };
  const cached = disk.read("cache");
  const encode = new TextEncoder();
  if (cached && cached.length <= 8388608) port.releaseDocument(3, encode.encode(cached));
  port.releaseDocument(2, encode.encode(JSON.stringify(marker)));
  let pending;
  let closed = false;
  async function load() {
    if (pending || closed) return;
    const job = new AbortController();
    pending = job;
    const timer = setTimeout(() => job.abort(), 15000);
    try {
      // Public release metadata must never carry a pairing or host header.
      const res = await fetch("https://poracode.com/changelog.json", {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-cache",
        signal: job.signal,
      });
      if (!res.ok || Number(res.headers.get("content-length")) > 8388608) return;
      const body = await readBody(res, 8388608);
      if (closed || !port.releaseDocument(3, body)) return;
      disk.save("cache", new TextDecoder().decode(body));
      redraw();
    } catch {
      /* Keep the last validated document while offline. */
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  void load();
  return {
    frame() {
      if (port.reloadReleases()) void load();
      const saved = port.releaseMarker();
      if (saved)
        for (const key of ["seen", "acknowledged", "hidden"]) disk.save(key, String(saved[key]));
    },
    close() {
      closed = true;
      pending?.abort();
    },
  };
}
