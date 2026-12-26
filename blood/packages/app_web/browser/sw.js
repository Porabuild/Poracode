// Cache only the build's immutable public shell. Never cache requests with a
// credential, arbitrary query, host response, attachment or session state.
const scope = self.registration.scope;
const prefix = `poracode-blood:${scope}:`;
const version = prefix + "__BUILD__";
const assets = new Set(__PRECACHE__.map((file) => new URL(file, scope).href));

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(version).then((cache) => cache.addAll([...assets])));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith(prefix) && key !== version) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});
self.addEventListener("fetch", (event) => {
  const r = event.request;
  if (r.method !== "GET" || r.headers.has("authorization") || r.headers.has("range")) return;
  const url = r.url === scope ? new URL("index.html", scope).href : r.url;
  if (!assets.has(url)) return;
  event.respondWith(
    caches.open(version).then(async (cache) => (await cache.match(url)) ?? fetch(r)),
  );
});
