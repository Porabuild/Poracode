import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientDraftImportUrl, readClientDraftImportToken } from "@/shared/clientDraftAssets";
import { IPC_WINDOW_CHANNELS } from "@/shared/ipc";
import { toLocalFileUrl } from "@/shared/promptContent";
import { localImageThumbUrl } from "@/shared/localImageThumb";

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (request: Request) => Promise<Response> | Response>(),
  ipcHandlers: new Map<string, () => unknown>(),
  fetch: vi.fn<(url: string) => Promise<Response>>(),
  isPackaged: false,
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return electron.isPackaged;
    },
  },
  ipcMain: {
    handle: (channel: string, handler: () => unknown) => electron.ipcHandlers.set(channel, handler),
    removeHandler: (channel: string) => electron.ipcHandlers.delete(channel),
  },
  protocol: {
    handle: (scheme: string, handler: (request: Request) => Promise<Response> | Response) =>
      electron.handlers.set(scheme, handler),
  },
  net: { fetch: electron.fetch },
}));

import { installLocalFileProtocolHandler, readClientDraftFileResponse } from "./localFiles";

let dir: string;
let shot: string;
let draftToken: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "poracode-local-protocol-"));
  shot = join(dir, "shot.png");
  writeFileSync(
    shot,
    await sharp({ create: { width: 1600, height: 1000, channels: 3, background: "teal" } })
      .png()
      .toBuffer(),
  );
  electron.isPackaged = false;
  electron.fetch.mockResolvedValue(new Response("full"));
  installLocalFileProtocolHandler();
  draftToken = electron.ipcHandlers.get(IPC_WINDOW_CHANNELS.clientDraftImportToken)!() as string;
});

afterEach(() => {
  electron.handlers.clear();
  electron.ipcHandlers.clear();
  electron.fetch.mockReset();
  rmSync(dir, { recursive: true, force: true });
});

function serve(url: string, init?: RequestInit): Promise<Response> {
  return Promise.resolve(electron.handlers.get("poracode-local")!(new Request(url, init)));
}

describe("local file protocol", () => {
  it("serves a resized PNG for a thumbnail request", async () => {
    const response = await serve(localImageThumbUrl(toLocalFileUrl(shot), 56)!);
    expect(response.headers.get("content-type")).toBe("image/png");
    const metadata = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    expect(metadata).toMatchObject({ width: 90, height: 56 });
    expect(electron.fetch).not.toHaveBeenCalled();
  });

  it("serves the original file for full-size and failed thumbnail requests", async () => {
    await serve(toLocalFileUrl(shot));
    const broken = join(dir, "broken.png");
    writeFileSync(broken, "not an image");
    await serve(localImageThumbUrl(toLocalFileUrl(broken), 56)!);

    expect(electron.fetch.mock.calls.map(([url]) => url)).toEqual([
      pathToFileURL(shot).href,
      pathToFileURL(broken).href,
    ]);
  });

  it("streams client draft imports larger than 20 MiB without falling back to net.fetch", async () => {
    const video = join(dir, "BloodHeroUI.mp4");
    const size = 21 * 1024 * 1024;
    writeFileSync(video, new Uint8Array(0));
    truncateSync(video, size);

    const response = await serve(clientDraftImportUrl(toLocalFileUrl(video), draftToken), {
      headers: { origin: "http://localhost:5173" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(electron.fetch).not.toHaveBeenCalled();

    let received = 0;
    const reader = response.body!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    expect(received).toBe(size);
  });

  it("enforces token auth, origin, size, file type, method, and abort cleanup on draft imports", async () => {
    const sample = join(dir, "sample.bin");
    writeFileSync(sample, new Uint8Array(32).fill(5));

    // Preserves token even when URL has a fragment or prior query parameter.
    const urlWithFragment = clientDraftImportUrl(
      `${toLocalFileUrl(sample)}?draftImport=stale#t=1`,
      draftToken,
    );
    expect(readClientDraftImportToken(urlWithFragment)).toBe(draftToken);

    // Rejects invalid or forged draftImport tokens before opening the file.
    const badToken = await serve(clientDraftImportUrl(toLocalFileUrl(sample), "wrong-token"));
    expect(badToken.status).toBe(403);
    expect(badToken.headers.get("access-control-allow-origin")).toBeNull();
    expect(electron.fetch).not.toHaveBeenCalled();

    // Packaged Electron loadFile() windows send literal Origin: "null".
    electron.isPackaged = true;
    const packagedNullOrigin = await serve(
      clientDraftImportUrl(toLocalFileUrl(sample), draftToken),
      { headers: { origin: "null" } },
    );
    expect(packagedNullOrigin.status).toBe(200);
    expect(packagedNullOrigin.headers.get("access-control-allow-origin")).toBe("*");
    await packagedNullOrigin.arrayBuffer();

    // Packaged builds refuse loopback HTTP origins.
    const packagedLoopback = await serve(clientDraftImportUrl(toLocalFileUrl(sample), draftToken), {
      headers: { origin: "http://localhost:5173" },
    });
    expect(packagedLoopback.status).toBe(403);
    expect(packagedLoopback.headers.get("access-control-allow-origin")).toBeNull();
    electron.isPackaged = false;

    const oversized = await readClientDraftFileResponse(sample, { maxBytes: 16 });
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get("access-control-allow-origin")).toBe("*");

    const missing = await serve(
      clientDraftImportUrl(toLocalFileUrl(join(dir, "missing.mp4")), draftToken),
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get("access-control-allow-origin")).toBe("*");

    const directory = await serve(clientDraftImportUrl(toLocalFileUrl(dir), draftToken));
    expect([400, 403]).toContain(directory.status);

    const wrongMethod = await serve(clientDraftImportUrl(toLocalFileUrl(sample), draftToken), {
      method: "POST",
    });
    expect(wrongMethod.status).toBe(405);

    const foreign = await serve(clientDraftImportUrl(toLocalFileUrl(sample), draftToken), {
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();

    // Aborting mid-stream errors the stream (never silently truncates) and closes the fd.
    const big = join(dir, "abort.bin");
    writeFileSync(big, new Uint8Array(768 * 1024).fill(9));
    const abortController = new AbortController();
    const aborted = await readClientDraftFileResponse(big, { signal: abortController.signal });
    const reader = aborted.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    abortController.abort(new DOMException("cancelled", "AbortError"));
    await expect(reader.read()).rejects.toThrow("cancelled");
    writeFileSync(big, new Uint8Array([1, 2, 3]));
  });
});
