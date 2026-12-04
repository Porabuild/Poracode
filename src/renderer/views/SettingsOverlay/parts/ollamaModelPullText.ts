import type { ProjectLocation } from "@/shared/contracts";
import { isCloudOllamaModelTag } from "@/shared/agents/ollamaModelInventory";

export const OLLAMA_PULL_HOST = "127.0.0.1:11434";

export const OLLAMA_TAG_MAX_LENGTH = 200;
const OLLAMA_COMPONENT = "[a-z0-9]+(?:[._-][a-z0-9]+)*";
const OLLAMA_TAG_PATTERN = new RegExp(
  `^${OLLAMA_COMPONENT}(?:/${OLLAMA_COMPONENT})*(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$`,
);

export function normalizeOllamaLibraryTag(value: string): string {
  return value.trim();
}

export function isValidOllamaLibraryTag(value: string): boolean {
  const tag = normalizeOllamaLibraryTag(value);
  return (
    tag.length > 0 &&
    tag.length <= OLLAMA_TAG_MAX_LENGTH &&
    OLLAMA_TAG_PATTERN.test(tag) &&
    !isCloudOllamaModelTag(tag)
  );
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function quotePowerShellArg(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildOllamaModelPullScript(
  tag: string,
  locationKind: ProjectLocation["kind"],
): string {
  const model = normalizeOllamaLibraryTag(tag);
  if (locationKind === "windows") {
    return [
      `Write-Host ('PORACODE_OLLAMA_PULL_' + 'BEGIN')`,
      `$env:OLLAMA_HOST = ${quotePowerShellArg(OLLAMA_PULL_HOST)}`,
      `ollama pull ${quotePowerShellArg(model)}`,
    ].join("\n");
  }
  return [
    `printf '%s\\n' 'PORACODE_OLLAMA_PULL_'BEGIN`,
    `OLLAMA_HOST=${quotePosixShellArg(OLLAMA_PULL_HOST)} ollama pull ${quotePosixShellArg(model)}`,
  ].join("\n");
}

export function appendOllamaPullOutput(current: string, chunk: string): string {
  const normalized = chunk.replace(/\r\n?/g, "\n");
  return `${current}${normalized}`.slice(-4096);
}

export function ollamaPullPercent(output: string): number | undefined {
  let percent: number | undefined;
  for (const match of output.matchAll(/(?:^|\s)(\d{1,3})%(?=\s|$)/g)) {
    const value = Number(match[1]);
    if (value <= 100) percent = value;
  }
  return percent;
}
