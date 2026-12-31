const keys = {
  discovery: "poracode-newsline-discovery",
  highlights: "poracode-newsline-highlights",
  hidden: "poracode-newsline-hidden",
  signals: "poracode-feature-signals",
};
const cacheKey = "poracode-news-feed-cache";
const feedURL = "https://poracode.com/news.json";
const limit = 1000000;

function read(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw && raw.length <= limit) return JSON.parse(raw);
  } catch {
    // One corrupt entry must not discard the other settings.
  }
  return undefined;
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The active state remains usable without durable storage.
  }
}

export function newsLine(port, redraw, readBody) {
  const memory = { version: 1 };
  for (const [field, key] of Object.entries(keys)) memory[field] = read(key);
  const bytes = new TextEncoder().encode(JSON.stringify({ memory, cache: read(cacheKey) }));
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  port.newsInput(1, seed, bytes.length > 2 * 1024 * 1024 ? new Uint8Array() : bytes);
  let region;
  let request;
  let closed = false;
  async function refresh() {
    if (request || closed) return;
    const job = new AbortController();
    request = job;
    const timer = setTimeout(() => job.abort(), 15000);
    let response = new Uint8Array();
    try {
      const result = await fetch(feedURL, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-cache",
        signal: job.signal,
      });
      if (result.ok && Number(result.headers.get("content-length")) <= limit)
        response = await readBody(result, limit);
    } catch {
      // An empty response tells the controller to preserve the cache and back off.
    } finally {
      clearTimeout(timer);
      request = undefined;
      if (!closed && port.newsInput(2, 0, response)) redraw();
    }
  }

  function publish(view) {
    if (!view.visible) {
      region?.remove();
      region = undefined;
      return;
    }
    if (!region) {
      region = document.createElement("section");
      region.setAttribute("role", "region");
      region.style.cssText =
        "position:absolute;inset:0 auto auto 0;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;pointer-events:none";
      const line = document.createElement("span");
      line.setAttribute("aria-atomic", "true");
      region.append(line);
      document.body.append(region);
    }
    region.setAttribute("aria-label", view.label);
    region.setAttribute("aria-roledescription", view.description);
    const line = region.firstElementChild;
    line.setAttribute("aria-live", view.live === "polite" ? "polite" : "off");
    if (line.textContent !== view.text) line.textContent = view.text;
    const previous = line.nextElementSibling;
    if (view.details) {
      const group = previous ?? document.createElement("div");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", view.details.label);
      if (group.textContent !== view.details.text) group.textContent = view.details.text;
      if (!previous) region.append(group);
    } else previous?.remove();
  }

  return {
    frame() {
      if (closed) return;
      if (port.newsOutput(0)) void refresh();
      const saved = port.newsOutput(1);
      if (saved)
        for (const [field, key] of Object.entries(keys))
          if (Object.hasOwn(saved, field)) {
            if (JSON.stringify(saved[field]) !== JSON.stringify(memory[field])) {
              write(key, saved[field]);
              memory[field] = saved[field];
            }
          }
      const cache = port.newsOutput(2);
      if (cache) write(cacheKey, cache);
      const view = port.newsOutput(3);
      if (view) publish(view);
    },
    close() {
      closed = true;
      request?.abort();
      region?.remove();
    },
  };
}
