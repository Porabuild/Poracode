import type { IncomingMessage } from "node:http";
import { readBoundedNodeRequestBody } from "@/shared/http";
import { RemoteHttpError } from "../auth";

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
/**
 * The settings write carries whole documents, and a valid saved-crew library
 * (500 crews of 64 roles) alone can pass 1 MiB. Only that route reads more.
 */
export const MAX_SETTINGS_JSON_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHMENT_BODY_BYTES = 20 * 1024 * 1024;

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const body = await readBoundedNodeRequestBody(
    req,
    maxBytes,
    () => new RemoteHttpError("body_too_large", "Request body is too large.", 413),
  );
  const raw = body.toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw) as unknown;
}

export function readAttachmentBody(req: IncomingMessage): Promise<Buffer> {
  return readBoundedNodeRequestBody(
    req,
    MAX_ATTACHMENT_BODY_BYTES,
    () => new RemoteHttpError("attachment_too_large", "The attachment is too large.", 413),
  );
}
