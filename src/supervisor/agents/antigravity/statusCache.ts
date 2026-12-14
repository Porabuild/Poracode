import { LEGACY_ANTIGRAVITY_ACP_KIND } from "@/shared/agents/antigravity";

// v87 refreshes Antigravity observations so built-in `agy acp` exposes the
// synthetic `never` ("Bypass Permissions") policy, defaultApprovalPolicy, and
// bypassPermissions alongside its advertised `default`/`accept-edits`/`auto` modes.
// v89 declares `auto` as the Auto posture (`autoApproval`).
export const antigravityStatusCachePolicy = {
  kind: "antigravity",
  minimumVersion: 89,
  retiredKinds: [LEGACY_ANTIGRAVITY_ACP_KIND],
} as const;
