import type { ComputerUseWindow } from "../mcp/types";

export function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export const WINDOW_SHAPE_ERROR =
  "window is the whole window object from list_windows or get_window, not an id. It needs { app, id } from the window you already hold.";

export function readWindow(value: unknown): ComputerUseWindow {
  // A number, a string, `{windowId}`, or `{id}` without `app` all fail the
  // same way. Blind evaluations burned three calls each rediscovering that
  // from "window with app and id is required".
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(WINDOW_SHAPE_ERROR);
  }
  const obj = readRecord(value);
  const id = Number(obj.id);
  const app = typeof obj.app === "string" ? obj.app : "";
  if (!Number.isFinite(id) || !app) {
    throw new Error(WINDOW_SHAPE_ERROR);
  }
  return {
    app,
    id,
    ...(typeof obj.title === "string" ? { title: obj.title } : {}),
    ...(typeof obj.x === "number" ? { x: obj.x } : {}),
    ...(typeof obj.y === "number" ? { y: obj.y } : {}),
    ...(typeof obj.width === "number" ? { width: obj.width } : {}),
    ...(typeof obj.height === "number" ? { height: obj.height } : {}),
  };
}

export function readNumber(value: unknown, name: string): number {
  // Number("")/Number(null)/Number("  ")/Number(true) all coerce to a finite
  // number, so a missing coordinate would silently become 0 (a top-left click).
  // Require a real number or a strictly-numeric string before coercing.
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${name} is required`);
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) throw new Error(`${name} is required`);
    const next = Number(trimmed);
    if (!Number.isFinite(next)) throw new Error(`${name} is required`);
    return next;
  }
  throw new Error(`${name} is required`);
}

export function readString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required`);
  return value;
}
