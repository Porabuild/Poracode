import { LEGACY_ANTIGRAVITY_ACP_KIND } from "@/shared/agents/antigravity";

// v86 refreshes Antigravity observations after removing the registry artifact
// lane and hardcoded default CLI models, switching CLI probing to non-PTY
// `agy models` / `--help` dynamic discovery (auto mode, XHigh/Max efforts,
// display labels), and preserving empty effort lists on effort-less ACP models.
export const antigravityStatusCachePolicy = {
  kind: "antigravity",
  minimumVersion: 86,
  retiredKinds: [LEGACY_ANTIGRAVITY_ACP_KIND],
} as const;
