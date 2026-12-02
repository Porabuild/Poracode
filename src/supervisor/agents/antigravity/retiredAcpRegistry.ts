import { ANTIGRAVITY_ACP_REGISTRY_ID } from "@/shared/agents/antigravity";

export const antigravityRetiredAcpRegistryEntry = {
  id: ANTIGRAVITY_ACP_REGISTRY_ID,
  reason:
    "The standalone Antigravity ACP server is retired; Antigravity Chat now uses the built-in agy acp server",
} as const;
