const limit = 64 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function bridge(exports, handle, guard, reserve) {
  function transfer(bytes, callback) {
    return guard(() => {
      const ptr = reserve(Math.max(1, bytes.byteLength));
      const buffer = () => new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength);
      buffer().set(bytes);
      try {
        return callback(ptr, bytes.byteLength);
      } finally {
        buffer().fill(0);
      }
    });
  }
  return {
    configure(dark, seed) {
      return transfer(encoder.encode(seed), (ptr, n) =>
        exports.poracode_configure(handle, dark, ptr, n),
      );
    },
    preferred() {
      const input = encoder.encode(JSON.stringify(navigator.languages));
      return guard(() => {
        if (input.length > 4096) return "en";
        const ptr = reserve(4160);
        new Uint8Array(exports.memory.buffer, ptr, input.length).set(input);
        const length = exports.poracode_preferred(ptr, input.length, ptr + 4096, 64);
        if (!length || length > 64) throw Error("No matching language");
        return decoder.decode(new Uint8Array(exports.memory.buffer, ptr + 4096, length));
      });
    },
    catalog(bytes) {
      return transfer(bytes, (ptr, n) => exports.poracode_catalog(handle, ptr, n));
    },
    pair(link) {
      return transfer(encoder.encode(link), (ptr, n) => exports.poracode_pair(handle, ptr, n));
    },
    next() {
      return guard(() => {
        let ptr = reserve(4096);
        const size = exports.poracode_next(handle, ptr, 4096) >>> 0;
        if (!size) return null;
        if (size > limit) throw Error("Oversized network command");
        if (size > 4096) {
          ptr = reserve(size);
          if (exports.poracode_next(handle, ptr, size) >>> 0 !== size)
            throw Error("Unstable command");
        }
        const buffer = new Uint8Array(exports.memory.buffer, ptr, size);
        try {
          return JSON.parse(decoder.decode(buffer));
        } finally {
          buffer.fill(0);
        }
      });
    },
    receive(req, code, body) {
      return transfer(body, (ptr, n) =>
        exports.poracode_receive(
          handle,
          BigInt(req.epoch),
          BigInt(req.serial),
          req.method === "WS",
          code,
          ptr,
          n,
        ),
      );
    },
  };
}

async function bounded(response) {
  if (Number(response.headers.get("content-length")) > limit)
    throw Error("Oversized host response");
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw Error("Oversized host response");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function transport(port, redraw, options) {
  let socket;
  let closed = false;
  let scheduled = false;
  let epoch = 0;
  let reconnect;
  let failures = 0;
  const active = new Set();

  function send(req, code, bytes = new Uint8Array()) {
    if (closed || req.epoch !== epoch) return;
    port.receive(req, code, bytes);
    redraw();
  }
  function stopSocket() {
    clearTimeout(reconnect);
    if (!socket) return;
    socket.onclose = socket.onmessage = null;
    socket.close();
    socket = null;
  }
  function open(req) {
    stopSocket();
    const current = new WebSocket(req.endpoint.replace(/^http/u, "ws") + req.path);
    socket = current;
    current.onmessage = (event) => {
      if (current !== socket) return;
      if (typeof event.data !== "string" || event.data.length > 16 * 1024 * 1024) {
        current.close();
        return;
      }
      failures = 0;
      send(req, 101, encoder.encode(event.data));
    };
    current.onclose = () => {
      if (closed || current !== socket) return;
      const delay = Math.min(30000, 250 * 2 ** Math.min(failures++, 7));
      reconnect = setTimeout(() => send(req, 0), delay);
    };
  }
  async function execute(req) {
    if (req.epoch !== epoch) {
      stopSocket();
      for (const controller of active) controller.abort();
      epoch = req.epoch;
    }
    // Browser fetch and WebSocket do not expose the TLS leaf to script.
    // Never exchange a QR-asserted secret if its pin cannot be verified.
    if (req.pin) {
      send(req, 0);
      return;
    }
    if (req.method === "WS") {
      open(req);
      return;
    }
    if (req.method === "SEND") {
      if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 4 * 1024 * 1024) {
        socket.send(req.body);
      } else {
        socket?.close();
      }
      return;
    }
    const controller = new AbortController();
    active.add(controller);
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const headers = { "x-poracode-protocol-version": String(options.version) };
      if (req.bearer) headers.Authorization = "Bearer " + req.bearer;
      if (req.command) headers["x-poracode-command-id"] = req.command;
      if (req.body) headers["content-type"] = "application/json";
      const response = await fetch(req.endpoint + req.path, {
        method: req.method,
        headers,
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        signal: controller.signal,
        ...(req.body ? { body: req.body } : {}),
      });
      send(req, response.status, await bounded(response));
    } catch {
      send(req, 0);
    } finally {
      clearTimeout(timer);
      active.delete(controller);
    }
  }
  const seed = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  if (!port.configure(options.dark, seed)) throw Error("Could not initialize the application");
  const language = port.preferred();
  const response = await fetch(new URL("./locales/" + language + ".json", import.meta.url));
  if (!response.ok || !port.catalog(await bounded(response)))
    throw Error("Invalid message catalog");
  document.documentElement.lang = language;
  if (options.link) {
    port.pair(options.link);
    options.link = "";
  }
  return {
    frame() {
      if (closed || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (closed) return;
        for (let req = port.next(); req; req = port.next()) {
          void execute(req).catch(() => send(req, 0));
        }
      });
    },
    close() {
      closed = true;
      stopSocket();
      for (const controller of active) controller.abort();
    },
  };
}
