import { randomUUID } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { basename } from "node:path";
import type { ProfileDevice, ProfileIdentity } from "@/shared/contracts";
import { profileIdentitySchema } from "@/shared/contracts";
import { bumpProfileDataGeneration } from "../db";
import { profileDeviceSchema } from "@/shared/contracts/profileResults";
import { z } from "zod";
import { bindNativeStorage } from "../db/nativeStorage";
import { titleCase } from "./labels";

/**
 * Profile identity + device attribution, persisted in the app_state table.
 *
 * Both are intentionally device-local: today the identity is a cosmetic override
 * and the device id tags this install's stats. When Poracode Cloud lands, the
 * device id is what lets the server merge per-device contributions into the
 * "all devices" view while keeping each device individually inspectable.
 */

/** Deterministic accent palette so a default avatar color is stable per name. */
const AVATAR_PALETTE = [
  "oklch(0.62 0.11 245)", // blue (accent)
  "oklch(0.6 0.14 295)", // violet
  "oklch(0.58 0.15 25)", // red
  "oklch(0.6 0.13 150)", // green
  "oklch(0.66 0.13 78)", // amber
  "oklch(0.6 0.12 200)", // teal
];

function hashString(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) {
    h = (h * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function pickAvatarColor(seed: string): string {
  return AVATAR_PALETTE[hashString(seed) % AVATAR_PALETTE.length]!;
}

function slugifyHandle(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 40);
  return slug || "you";
}

function defaultDisplayName(): string {
  try {
    const username = userInfo().username?.trim();
    if (username) return titleCase(username);
  } catch {
    // userInfo can throw on locked-down systems; fall through.
  }
  const home = basename(homedir()).trim();
  return home ? titleCase(home) : "You";
}

function defaultIdentity(): ProfileIdentity {
  const name = defaultDisplayName();
  return {
    name,
    handle: slugifyHandle(name),
    avatarColor: pickAvatarColor(name),
    plan: "Local",
  };
}

export interface ProfileContext {
  device: ProfileDevice;
  devices: ProfileDevice[];
  identity: ProfileIdentity;
}

const snapshotSchema = z.object({
  device: profileDeviceSchema.pick({ id: true, label: true, platform: true }),
  devices: z.array(profileDeviceSchema.required()),
  identity: z.unknown(),
});

/** Only OS-derived labels and presentation defaults belong to this layer.
 * A losing first-use request receives the already committed device id. */
export async function readProfile(
  active = false,
  identity?: ProfileIdentity,
): Promise<ProfileContext> {
  let label = "This device";
  try {
    label = hostname() || label;
  } catch {
    /* Locked-down environments may hide the host name. */
  }
  const receipt = snapshotSchema.parse(
    await bindNativeStorage().request("profile_snapshot", {
      candidateId: randomUUID(),
      label,
      platform: process.platform,
      now: Date.now(),
      active,
      ...(identity ? { identity } : {}),
    }),
  );
  const parsed = profileIdentitySchema.safeParse(receipt.identity);
  const current = receipt.devices.find(
    (device) => device.id === receipt.device.id && device.isCurrent,
  );
  if (!current) throw new Error("Native profile omitted the registered device.");
  return {
    device: active ? current : receipt.device,
    devices: receipt.devices,
    identity: parsed.success ? parsed.data : defaultIdentity(),
  };
}

export function resolveProfileDevice(profile: ProfileContext, id: string): ProfileDevice {
  return profile.devices.find((d) => d.id === id) ?? profile.device;
}

export async function setProfileIdentity(identity: ProfileIdentity) {
  const normalized: ProfileIdentity = {
    name: identity.name.trim() || defaultDisplayName(),
    handle: slugifyHandle(identity.handle || identity.name),
    avatarColor: identity.avatarColor.trim() || pickAvatarColor(identity.name),
    ...(identity.plan ? { plan: identity.plan } : { plan: "Local" }),
  };
  const result = await readProfile(false, profileIdentitySchema.parse(normalized));
  bumpProfileDataGeneration();
  return { identity: result.identity, device: result.device };
}
