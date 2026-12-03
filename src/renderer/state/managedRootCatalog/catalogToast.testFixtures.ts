import { vi } from "vitest";

let nextId = 0;
const recordToast = () => vi.fn<(...args: unknown[]) => string>(() => `catalog-toast-${++nextId}`);

// Keep notification calls observable without mounting a toast provider.
export const toast = {
  danger: recordToast(),
  warning: recordToast(),
  success: recordToast(),
  info: recordToast(),
  close: vi.fn<(id: string) => void>(),
};
