import { z } from "zod";
import { devicePreviewIosConfigSchema } from "@/shared/devicePreview";
import {
  DeviceHubHingeError,
  deviceHubHingeRequest,
  deviceHubHttpRequest,
} from "./deviceHubHttp";
import type { DeviceHubHandle, DeviceHubRuntime } from "./DeviceHubRuntime";
import { DeviceWorkspaceError } from "./deviceProcess";

// serve-sim hinge wire protocol (verified against the pinned hub helper):
// request is binary tag 0x0f + JSON {"angle":0..180}; the ack is tag 0x8f +
// JSON {"ok":boolean,"angle":number,"error"?:string}. Other helper packets
// (config/media) may arrive on the same socket and are ignored here.
const HINGE_REQUEST_TAG = 0x0f;
const HINGE_ACK_TAG = 0x8f;
const hingeAckSchema = z.object({
  ok: z.boolean(),
  angle: z.number().optional(),
  error: z.string().optional(),
});

// A helper that has not streamed yet reports a 0x0 config (and no hinge
// angle until a fold is sent through it); the fold channel only needs the
// hinge fields, so it accepts the pre-stream shape the preview rejects.
const foldHelperConfigSchema = devicePreviewIosConfigSchema.extend({
  width: z.int().min(0).max(16384),
  height: z.int().min(0).max(16384),
});
export type DeviceFoldHelperConfig = z.infer<typeof foldHelperConfigSchema>;

export interface DeviceFoldHelperHandle {
  readConfig(signal: AbortSignal): Promise<DeviceFoldHelperConfig>;
  setHingeAngle(angle: number, signal: AbortSignal): Promise<void>;
  release(): Promise<void>;
}

export interface DeviceFoldRuntime {
  prepare(): Promise<void>;
  qualified(): boolean;
  hasActiveHelper?(udid: string, bootId: string): boolean;
  acquireHelper(udid: string, bootId: string, signal: AbortSignal): Promise<DeviceFoldHelperHandle>;
}

function foldFailed(message: string): DeviceWorkspaceError {
  return new DeviceWorkspaceError("device_fold_failed", message, 503);
}

async function readHelperConfig(
  hub: DeviceHubHandle,
  udid: string,
  signal: AbortSignal,
): Promise<DeviceFoldHelperConfig> {
  try {
    const response = await deviceHubHttpRequest({
      origin: hub.origin,
      path: `/vendor/serve-sim/helper/${encodeURIComponent(udid)}/config`,
      method: "GET",
      token: hub.token,
      timeoutMs: 15_000,
      signal: AbortSignal.any([hub.signal, signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw foldFailed("The foldable preview helper is unavailable.");
    if (!response.body) throw foldFailed("The foldable preview helper returned no config.");
    const value: unknown = JSON.parse(
      new TextDecoder().decode(response.body),
    );
    const config = foldHelperConfigSchema.safeParse(value);
    if (!config.success) throw foldFailed("The foldable preview helper returned no config.");
    // Mid-animation configs can carry fractional angles; fold consumers
    // compare whole degrees.
    return config.data.hingeAngle === undefined
      ? config.data
      : { ...config.data, hingeAngle: Math.round(config.data.hingeAngle) };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DeviceWorkspaceError) throw error;
    throw foldFailed("The foldable preview helper is unavailable.");
  }
}

async function sendHingeAngle(
  hub: DeviceHubHandle,
  udid: string,
  angle: number,
  signal: AbortSignal,
): Promise<void> {
  const target = new URL("/vendor/serve-sim/helper/ws", hub.origin);
  target.protocol = "ws:";
  target.searchParams.set("device", udid);
  const activeSignal = AbortSignal.any([hub.signal, signal, AbortSignal.timeout(15_000)]);
  let bytes: Uint8Array;
  try {
    bytes = await deviceHubHingeRequest({
      url: target.toString(),
      token: hub.token,
      angle,
      timeoutMs: 15_000,
      signal: activeSignal,
    });
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (hub.signal.aborted) throw foldFailed("The fold was cancelled.");
    if (error instanceof DeviceHubHingeError) {
      switch (error.failure) {
        case "timeout":
          throw foldFailed("The foldable preview helper did not answer the fold request.");
        case "closed":
          throw foldFailed("The foldable preview helper closed during the fold request.");
        case "send-failed":
          throw foldFailed("The fold request could not be sent.");
        case "invalid-response":
          throw foldFailed("The foldable preview helper returned an invalid fold answer.");
        case "aborted":
          throw foldFailed("The fold was cancelled.");
        case "connect-failed":
        case "handshake-failed":
          throw foldFailed("The foldable preview helper is unavailable.");
      }
    }
    throw foldFailed("The foldable preview helper is unavailable.");
  }
  if (bytes[0] !== HINGE_ACK_TAG)
    throw foldFailed("The foldable preview helper returned an invalid fold answer.");
  let ack: z.infer<typeof hingeAckSchema>;
  try {
    ack = hingeAckSchema.parse(JSON.parse(Buffer.from(bytes.subarray(1)).toString("utf8")));
  } catch {
    throw foldFailed("The foldable preview helper returned an invalid fold answer.");
  }
  if (!ack.ok)
    throw foldFailed(
      ack.error
        ? `The device refused the fold: ${ack.error.slice(0, 256)}`
        : "The device refused the fold.",
    );
}

export function createDeviceFoldRuntime(runtime: DeviceHubRuntime): DeviceFoldRuntime {
  return {
    prepare: () => runtime.prepare(),
    qualified: () => runtime.platforms().includes("ios"),
    hasActiveHelper: (udid, bootId) =>
      runtime.hasActiveGeneration("ios", { clientDeviceId: udid, bootId }),
    acquireHelper: async (udid, bootId, signal) => {
      // The bootId must travel with the acquire: DeviceHubRuntime pools hub
      // generations by device+boot, and live preview acquires with the boot
      // identity. Omitting it spawns a second hub whose serve-sim then
      // fights the preview's helper for the simulator's single device lock.
      const hub = await runtime.acquire(signal, "ios", { clientDeviceId: udid, bootId });
      try {
        await runtime.ensureIosHelper(hub, udid, signal);
      } catch (error) {
        await hub.release();
        throw error;
      }
      return {
        readConfig: (activeSignal) => readHelperConfig(hub, udid, activeSignal),
        setHingeAngle: (angle, activeSignal) => sendHingeAngle(hub, udid, angle, activeSignal),
        release: () => hub.release(),
      };
    },
  };
}
