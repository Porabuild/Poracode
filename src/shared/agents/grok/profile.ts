import { GROK_SDK_RUNTIME_VARIANT } from "./runtimeSelection";

export const grokProfileDriver = {
  driver: "grok",
  legacyDrivers: ["cursor"],
  credentialEnvVar: "CURSOR_API_KEY",
  credentialEnvVarAliases: ["GROK_BUILD_API_KEY"],
  modelVisibilityRuntimeVariants: ["acp", GROK_SDK_RUNTIME_VARIANT],
} as const;
