import type { SessionRef } from "@/shared/contracts";
import { msg } from "@/shared/messages";
import { StructuredSessionUnavailableError, type CreateStructuredSessionInput } from "../base";
import type { GrokSdkCredentials } from "./sdkCredentials";
import { CursorSdkSession } from "./sdkSession";
import { CURSOR_SDK_SESSION_PREFIX } from "./structuredRuntime";

export function shouldUseGrokSdkSession(
  config: { runtimeVariant?: string },
  sessionRef?: Pick<SessionRef, "providerSessionId">,
): boolean {
  return sessionRef
    ? sessionRef.providerSessionId.startsWith(CURSOR_SDK_SESSION_PREFIX)
    : config.runtimeVariant === "sdk";
}

export async function createGrokSdkSession(
  input: CreateStructuredSessionInput,
  credentials: GrokSdkCredentials = { kind: "base" },
): Promise<CursorSdkSession> {
  if (
    input.sessionRef &&
    !input.sessionRef.providerSessionId.startsWith(CURSOR_SDK_SESSION_PREFIX)
  ) {
    throw retiredCursorSessionError();
  }
  const apiKey = credentials.kind === "profile" ? credentials.apiKey?.trim() : undefined;
  if (credentials.kind === "profile" && !apiKey) {
    throw new Error("Grok Build SDK profiles require a CURSOR_API_KEY.");
  }
  return CursorSdkSession.create({
    ...input,
    ...(apiKey ? { agentSettings: { ...input.agentSettings, sdkApiKey: apiKey } } : {}),
  });
}

function retiredCursorSessionError(): StructuredSessionUnavailableError {
  return new StructuredSessionUnavailableError(msg("cursor.retiredSession"));
}
