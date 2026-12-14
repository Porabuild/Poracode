import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { z } from "zod";

const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_REPLY_BYTES = 192 * 1024;
const MAX_HINGE_MESSAGE_BYTES = 64 * 1024;
const MAX_HINGE_REPLY_BYTES = 96 * 1024;
const HELPER_ENVIRONMENT = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
]);

function helperEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && HELPER_ENVIRONMENT.has(key.toUpperCase())) environment[key] = value;
  return environment;
}

const replySchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    status: z.number().int().min(200).max(599),
    bodyBase64: z.string().max(175_000).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([
      "request-failed",
      "invalid-request",
      "response-too-large",
      "connect-failed",
      "handshake-failed",
      "timeout",
      "closed",
      "send-failed",
      "invalid-response",
    ]),
  }),
]);
const hingeReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), messageBase64: z.string().max(87_400) }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([
      "connect-failed",
      "handshake-failed",
      "timeout",
      "closed",
      "send-failed",
      "invalid-response",
    ]),
  }),
]);

export type DeviceHubHingeFailure =
  | "connect-failed"
  | "handshake-failed"
  | "timeout"
  | "closed"
  | "send-failed"
  | "invalid-response"
  | "aborted";

export class DeviceHubHingeError extends Error {
  constructor(readonly failure: DeviceHubHingeFailure) {
    super("Device hub hinge request failed.");
  }
}

export interface DeviceHubHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: Uint8Array;
}

export async function deviceHubHttpRequest(input: {
  origin: string;
  path: string;
  method: "GET" | "POST";
  token: string;
  body?: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<DeviceHubHttpResponse> {
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("Device hub helper request failed.");
  let result: { stdout: string };
  try {
    result = await runNativeCommand(binary, ["--device-hub-stdio"], {
      timeout: input.timeoutMs + 1_000,
      maxBuffer: MAX_REPLY_BYTES,
      env: helperEnvironment(),
      signal: input.signal,
      input: JSON.stringify({
        url: new URL(input.path, input.origin).toString(),
        method: input.method,
        token: input.token,
        ...(input.body !== undefined ? { body: input.body } : {}),
        timeoutMs: input.timeoutMs,
      }),
    });
  } catch {
    throw new Error("Device hub helper request failed.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    throw new Error("Device hub helper returned an invalid response.");
  }
  const parsed = replySchema.safeParse(raw);
  if (!parsed.success) throw new Error("Device hub helper returned an invalid response.");
  if (!parsed.data.ok) throw new Error("Device hub helper request failed.");

  if (input.method === "POST" && parsed.data.bodyBase64 !== undefined)
    throw new Error("Device hub helper returned an invalid response.");
  if (parsed.data.bodyBase64 === undefined)
    return {
      ok: parsed.data.status >= 200 && parsed.data.status < 300,
      status: parsed.data.status,
    };

  const bytes = Buffer.from(parsed.data.bodyBase64, "base64");
  if (
    bytes.toString("base64") !== parsed.data.bodyBase64 ||
    bytes.byteLength > MAX_CONFIG_BYTES ||
    input.method !== "GET"
  )
    throw new Error("Device hub helper returned an invalid response.");
  return {
    ok: parsed.data.status >= 200 && parsed.data.status < 300,
    status: parsed.data.status,
    body: Uint8Array.from(bytes),
  };
}

export async function deviceHubHingeRequest(input: {
  url: string;
  token: string;
  angle: number;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<Uint8Array> {
  if (!Number.isInteger(input.angle) || input.angle < 0 || input.angle > 180)
    throw new DeviceHubHingeError("invalid-response");
  const binary = tryResolveHostdBinary();
  if (!binary) throw new DeviceHubHingeError("connect-failed");
  let stdout: string;
  try {
    ({ stdout } = await runNativeCommand(binary, ["--device-hub-stdio"], {
      timeout: input.timeoutMs + 1_000,
      maxBuffer: MAX_HINGE_REPLY_BYTES,
      env: helperEnvironment(),
      signal: input.signal,
      input: JSON.stringify({
        operation: "hinge",
        url: input.url,
        token: input.token,
        angle: input.angle,
        timeoutMs: input.timeoutMs,
      }),
    }));
  } catch {
    const reason = input.signal.reason;
    throw new DeviceHubHingeError(
      input.signal.aborted
        ? reason instanceof Error && reason.name === "TimeoutError"
          ? "timeout"
          : "aborted"
        : "connect-failed",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new DeviceHubHingeError("invalid-response");
  }
  const parsed = hingeReplySchema.safeParse(raw);
  if (!parsed.success) throw new DeviceHubHingeError("invalid-response");
  if (!parsed.data.ok) throw new DeviceHubHingeError(parsed.data.error);
  const message = Buffer.from(parsed.data.messageBase64, "base64");
  if (
    message.toString("base64") !== parsed.data.messageBase64 ||
    message.byteLength === 0 ||
    message.byteLength > MAX_HINGE_MESSAGE_BYTES
  )
    throw new DeviceHubHingeError("invalid-response");
  return Uint8Array.from(message);
}
