import { createServer, get } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { NativeHttpListener } from "./nativeHttpListener";

it("bounds shutdown of a stalled handler without stopping a sibling listener", async () => {
  const stalled = createServer((_req, res) => res.write("waiting"));
  const first = new NativeHttpListener(stalled);
  const second = new NativeHttpListener(createServer((_req, res) => res.end("ready")));
  try {
    const port = await first.listen(0, "127.0.0.1");
    const sibling = await second.listen(0, "127.0.0.1");
    const request = get("http://127.0.0.1:" + port);
    const [response] = await once(request, "response");
    response.resume();
    const closed = new Promise<void>((resolve) => response.once("close", resolve));
    await Promise.all([first.close(), first.close(), closed]);
    expect(stalled.listenerCount("applicationChannel")).toBe(0);
    expect(await (await fetch("http://127.0.0.1:" + sibling)).text()).toBe("ready");
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});
