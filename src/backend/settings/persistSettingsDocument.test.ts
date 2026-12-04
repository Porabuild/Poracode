import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { persistSettingsDocument } from "./persistSettingsDocument";

it("skips unsupported directory fsync on Windows after committing the file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "poracode-settings-fsync-win32-"));
  const path = join(directory, "settings.json");
  const syncDirectory = vi.fn<(path: string) => Promise<void>>(async () => {});
  const committed = vi.fn<() => void>();
  const reportError = vi.fn<(error: unknown) => void>();
  try {
    await persistSettingsDocument(path, '{"version":1}\n', {
      assertActive() {},
      committed,
      platform: "win32",
      reportError,
      syncDirectory,
    });
    expect(await readFile(path, "utf8")).toBe('{"version":1}\n');
    expect(committed).toHaveBeenCalledOnce();
    expect(syncDirectory).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("attempts directory fsync on other platforms and reports genuine failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "poracode-settings-fsync-posix-"));
  const path = join(directory, "settings.json");
  const failure = new Error("directory fsync failed");
  const syncDirectory = vi.fn<(path: string) => Promise<void>>(async () => {
    throw failure;
  });
  const committed = vi.fn<() => void>();
  const reportError = vi.fn<(error: unknown) => void>();
  try {
    await persistSettingsDocument(path, '{"version":1}\n', {
      assertActive() {},
      committed,
      platform: "linux",
      reportError,
      syncDirectory,
    });
    expect(await readFile(path, "utf8")).toBe('{"version":1}\n');
    expect(committed).toHaveBeenCalledOnce();
    expect(syncDirectory).toHaveBeenCalledExactlyOnceWith(dirname(path));
    expect(reportError).toHaveBeenCalledExactlyOnceWith(failure);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps the old file and leaves no temp file when deactivated after the temp write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "poracode-settings-deactivated-"));
  const path = join(directory, "settings.json");
  const failure = new Error("settings owner deactivated");
  let calls = 0;
  const committed = vi.fn<() => void>();
  const reportError = vi.fn<(error: unknown) => void>();
  try {
    await writeFile(path, '{"version":0}\n', "utf8");
    await expect(
      persistSettingsDocument(path, '{"version":1}\n', {
        assertActive() {
          calls += 1;
          if (calls === 3) throw failure;
        },
        committed,
        reportError,
      }),
    ).rejects.toBe(failure);
    expect(await readFile(path, "utf8")).toBe('{"version":0}\n');
    expect(committed).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual(["settings.json"]);
    expect(reportError).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
