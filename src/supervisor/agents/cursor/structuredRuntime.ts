export const CURSOR_SDK_SESSION_PREFIX = "sdk:";

export function cursorSdkSessionId(providerSessionId: string): string {
  return providerSessionId.startsWith(CURSOR_SDK_SESSION_PREFIX)
    ? providerSessionId
    : `${CURSOR_SDK_SESSION_PREFIX}${providerSessionId}`;
}
