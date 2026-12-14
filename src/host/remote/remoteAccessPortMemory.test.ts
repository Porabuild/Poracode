import { readFileSync, writeFileSync } from "node:fs";
import { useNativeRemoteProfile } from "./nativeRemoteProfile.testFixtures";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_REMOTE_ACCESS_PORT } from "./config";
import {
  REMOTE_ACCESS_PORT_MEMORY_FILE,
  REMOTE_ACCESS_PORT_MEMORY_VERSION,
  listeningPortOf,
  preferredRemoteAccessPort,
  rememberRemoteAccessPort,
} from "./remoteAccessPortMemory";

describe("remote access port memory", () => {
  let baseDir: string;
  const memoryFile = () => join(baseDir, REMOTE_ACCESS_PORT_MEMORY_FILE);

  const root = useNativeRemoteProfile();
  beforeEach(() => {
    baseDir = root();
  });

  it("prefers the default port for a host root written before the memory existed", async () => {
    // A pre-upgrade root has only the identity file; its clients were paired
    // against the default port unless it was taken.
    writeFileSync(
      join(baseDir, "remote-access-identity.json"),
      JSON.stringify({ desktopId: "host", label: "Host" }),
    );
    expect(await preferredRemoteAccessPort(baseDir, "0.0.0.0")).toBe(DEFAULT_REMOTE_ACCESS_PORT);
  });

  it("remembers each bind host's port separately", async () => {
    await rememberRemoteAccessPort(baseDir, "0.0.0.0", 49153);
    await rememberRemoteAccessPort(baseDir, "127.0.0.1", 49160);

    expect(await preferredRemoteAccessPort(baseDir, "0.0.0.0")).toBe(49153);
    expect(await preferredRemoteAccessPort(baseDir, "127.0.0.1")).toBe(49160);
    expect(JSON.parse(readFileSync(memoryFile(), "utf8"))).toEqual({
      version: REMOTE_ACCESS_PORT_MEMORY_VERSION,
      ports: { "0.0.0.0": 49153, "127.0.0.1": 49160 },
    });
  });

  it("replaces a malformed memory file", async () => {
    writeFileSync(memoryFile(), "{not json");
    expect(await preferredRemoteAccessPort(baseDir, "0.0.0.0")).toBe(DEFAULT_REMOTE_ACCESS_PORT);

    await rememberRemoteAccessPort(baseDir, "0.0.0.0", 49155);
    expect(await preferredRemoteAccessPort(baseDir, "0.0.0.0")).toBe(49155);
  });

  it("ignores and never overwrites a memory file from a newer version", async () => {
    const future = JSON.stringify({
      version: REMOTE_ACCESS_PORT_MEMORY_VERSION + 1,
      ports: { "0.0.0.0": 49170 },
    });
    writeFileSync(memoryFile(), future);

    expect(await preferredRemoteAccessPort(baseDir, "0.0.0.0")).toBe(DEFAULT_REMOTE_ACCESS_PORT);
    await rememberRemoteAccessPort(baseDir, "0.0.0.0", 49152);
    expect(readFileSync(memoryFile(), "utf8")).toBe(future);
  });

  it("reads the listening port from a server's local base URL", () => {
    expect(listeningPortOf("http://127.0.0.1:49153")).toBe(49153);
    expect(listeningPortOf("not a url")).toBeNull();
  });
});
