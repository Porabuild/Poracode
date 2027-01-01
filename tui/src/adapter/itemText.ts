import {
  messageItemPayloadSchema,
  reasoningItemPayloadSchema,
} from "@/shared/contracts/runtimeEvent";
import type { PersistedRuntimeItem } from "@/shared/ipc/schemas";

export function authoritativeText(payload: unknown) {
  const parsed = messageItemPayloadSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.displayAuthoritative) return undefined;
  return parsed.data.content
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("");
}

export function summaryText(payload: unknown) {
  const parsed = reasoningItemPayloadSchema.safeParse(payload);
  return parsed.success ? (parsed.data.summary ?? "") : "";
}

// Preserve an explicitly empty authoritative replacement. An absent
// authoritative value falls back to the persisted stream.
export function assistantItemText(item: PersistedRuntimeItem) {
  return authoritativeText(item.payload) ?? (item.streams.assistant_text || undefined);
}

export function reasoningItemText(item: PersistedRuntimeItem) {
  return item.streams.reasoning_text || summaryText(item.payload);
}
