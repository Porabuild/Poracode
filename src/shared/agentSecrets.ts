import { GROK_AGENT_KIND, LEGACY_GROK_SDK_AGENT_KIND } from "./agents/grok/runtimeSelection";

const grokSdkSettingKeys = new Set(["sdkApiKey"]);
export const SENSITIVE_AGENT_SETTING_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  [GROK_AGENT_KIND]: grokSdkSettingKeys,
  [LEGACY_GROK_SDK_AGENT_KIND]: grokSdkSettingKeys,
};

export function isSensitiveAgentSetting(agentKind: string, key: string): boolean {
  return SENSITIVE_AGENT_SETTING_KEYS[agentKind]?.has(key) === true;
}

export function sensitiveAgentSettingKeys(agentKind: string): readonly string[] {
  return [...(SENSITIVE_AGENT_SETTING_KEYS[agentKind] ?? [])];
}
