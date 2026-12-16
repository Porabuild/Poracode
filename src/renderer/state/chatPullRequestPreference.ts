import { readStoredBoolean, writeStoredBoolean } from "@/renderer/utils/localStorage";

const PREF_KEY = "poracode-chat-pull-request-open-v1";

export function shouldOpenChatPullRequests(): boolean {
  return readStoredBoolean(PREF_KEY, true);
}

export function setOpenChatPullRequests(enabled: boolean): void {
  writeStoredBoolean(PREF_KEY, enabled);
}
