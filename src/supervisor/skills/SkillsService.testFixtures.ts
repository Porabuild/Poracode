import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { NativeSkillFile, NativeSkillRootPage } from "@/shared/supervisorNativeHostProtocol";
import { SkillsService, type SkillsServiceOptions } from "./SkillsService";

const MAX_SKILL_BYTES = 1024 * 1024;

/** Explicit test transport for SkillsService's private native scanner bridge. */
export function createSkillsServiceForTest(options: SkillsServiceOptions): SkillsService {
  return new SkillsService({
    scanSkillRootPage: scanSkillRootPageFixture,
    readNativeSkillFile: readNativeSkillFileFixture,
    ...options,
  });
}

async function scanSkillRootPageFixture(
  root: string,
  offset: number,
): Promise<NativeSkillRootPage> {
  const directories = (await readdir(root, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() || entry.isSymbolicLink(),
  );
  const entries = directories.slice(offset, offset + 64).map((entry) => ({
    name: entry.name,
    directory: entry.isDirectory(),
    symlink: entry.isSymbolicLink(),
  }));
  const next = offset + entries.length;
  return {
    entries,
    next_offset: next < directories.length ? next : null,
  };
}

async function readNativeSkillFileFixture(
  root: string,
  folderName: string,
): Promise<NativeSkillFile> {
  try {
    const metadata = await lstat(join(root, folderName));
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) return { state: "read-error" };
    const filePath = join(root, folderName, "SKILL.md");
    const fileMetadata = await lstat(filePath);
    if (!fileMetadata.isFile() || fileMetadata.isSymbolicLink()) return { state: "read-error" };
    if (fileMetadata.size > MAX_SKILL_BYTES) return { state: "too-large" };
    const content = await readFile(filePath);
    if (content.length > MAX_SKILL_BYTES) return { state: "too-large" };
    return { state: "ok", content: content.toString("utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "read-error" };
  }
}
